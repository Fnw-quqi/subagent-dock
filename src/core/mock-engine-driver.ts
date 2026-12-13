import { appendFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { pid } from 'node:process';
import { clearTimeout, setTimeout } from 'node:timers';
import type {
  DiscoveredModelDescriptor,
  EngineAttemptContext,
  EngineAttemptOutcome,
  EngineModelCatalog,
  EngineProbeInfo,
  IEngineDriver,
  InternalEngineKind,
  ProcessFingerprint,
  RunningAttemptHandle,
} from '../shared/index.js';

export type MockLog = string | { readonly stream?: 'stdout' | 'stderr' | 'event'; readonly text: string };
export type MockModelDefinition = string | (Partial<DiscoveredModelDescriptor> & Pick<DiscoveredModelDescriptor, 'model'>);
export type MockResultFactory = (ctx: EngineAttemptContext) =>
  Partial<EngineAttemptOutcome> | Promise<Partial<EngineAttemptOutcome>>;

export interface MockScriptSelector {
  readonly jobId?: string;
  readonly job_id?: string;
  readonly model?: string;
  readonly attempt?: number;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface MockAttemptScript extends MockScriptSelector {
  readonly id?: string;
  readonly match?: MockScriptSelector;
  readonly when?: MockScriptSelector;
  readonly delayMs?: number;
  readonly delay_ms?: number;
  readonly result?: Partial<EngineAttemptOutcome> | MockResultFactory;
  readonly outcome?: Partial<EngineAttemptOutcome> | MockResultFactory;
  readonly logs?: string | readonly MockLog[];
  readonly onStop?: (ctx: EngineAttemptContext, reason?: string) => void | Promise<void>;
  readonly stopHook?: (ctx: EngineAttemptContext, reason?: string) => void | Promise<void>;
}

export interface MockEngineDriverOptions {
  readonly engine?: InternalEngineKind;
  readonly publicEngine?: 'dsh' | 'codex';
  readonly scripts?: readonly MockAttemptScript[];
  readonly defaultScript?: MockAttemptScript;
  readonly modelDirectory?: readonly MockModelDefinition[] | EngineModelCatalog;
}

/**
 * Programmable in-process engine driver for deterministic orchestration tests and demos.
 * Scripts may match a job/model/attempt tuple, metadata fields, or both.
 */
export class MockEngineDriver implements IEngineDriver {
  readonly engine: InternalEngineKind;
  private readonly publicEngine: 'dsh' | 'codex';
  private readonly scripts: MockAttemptScript[];
  private defaultScript: MockAttemptScript | undefined;
  private modelDirectory: MockModelDefinition[];
  private attemptSequence = 0;

  constructor(options: MockEngineDriverOptions = {}) {
    this.engine = options.engine ?? 'mock';
    this.publicEngine = options.publicEngine ?? (this.engine === 'codex' ? 'codex' : 'dsh');
    this.scripts = [...(options.scripts ?? [])];
    this.defaultScript = options.defaultScript;
    this.modelDirectory = options.modelDirectory === undefined
      ? []
      : Array.isArray(options.modelDirectory)
        ? [...options.modelDirectory] as MockModelDefinition[]
        : [...(options.modelDirectory as EngineModelCatalog).models];
  }

  async probe(_options?: { forceRefresh?: boolean; binOverride?: string | undefined }): Promise<EngineProbeInfo> {
    return {
      engine: this.publicEngine,
      available: true,
      source: 'builtin',
      readonly_tier: 1,
      version: 'mock',
    };
  }

  async listModels(_options?: { forceRefresh?: boolean; binOverride?: string | undefined }): Promise<EngineModelCatalog> {
    const models = this.modelDirectory.map((definition): DiscoveredModelDescriptor => {
      if (typeof definition === 'string') {
        return {
          engine: this.publicEngine,
          model: definition,
          display_name: definition,
          channel: 'mock',
          max_effort: 'medium',
          readonly_tier: 1,
        };
      }
      return {
        engine: definition.engine ?? this.publicEngine,
        model: definition.model,
        display_name: definition.display_name ?? definition.model,
        channel: definition.channel ?? 'mock',
        max_effort: definition.max_effort ?? 'medium',
        readonly_tier: definition.readonly_tier ?? 1,
        ...(definition.provider !== undefined ? { provider: definition.provider } : {}),
        ...(definition.quota !== undefined ? { quota: definition.quota } : {}),
      };
    });
    return { models, non_allowlisted_summary: [] };
  }

  configureModelDirectory(models: readonly MockModelDefinition[]): void {
    this.modelDirectory = [...models];
  }

  addScript(script: MockAttemptScript): void {
    this.scripts.push(script);
  }

  registerScript(script: MockAttemptScript): void {
    this.addScript(script);
  }

  setScript(jobId: string, model: string, attempt: number, script: MockAttemptScript): void {
    this.addScript({ ...script, jobId, model, attempt });
  }

  setDefaultScript(script: MockAttemptScript | undefined): void {
    this.defaultScript = script;
  }

  async spawnAttempt(ctx: EngineAttemptContext): Promise<RunningAttemptHandle> {
    const sequence = ++this.attemptSequence;
    const script = this.resolveScript(ctx);
    const delayMs = Math.max(0, script.delayMs ?? script.delay_ms ?? 0);
    const fingerprint: ProcessFingerprint = {
      pid: Math.max(1, pid),
      process_start_time: `mock-${Date.now()}-${sequence}`,
    };

    let settled = false;
    let stopRequested = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let finishResult: ((outcome: EngineAttemptOutcome) => void) | undefined;
    let rejectResult: ((error: unknown) => void) | undefined;
    const result = new Promise<EngineAttemptOutcome>((resolve, reject) => {
      finishResult = resolve;
      rejectResult = reject;
    });

    const finish = (outcome: EngineAttemptOutcome) => {
      if (settled) return;
      settled = true;
      finishResult?.(outcome);
    };
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      rejectResult?.(error);
    };

    const execute = async () => {
      if (settled || stopRequested) return;
      try {
        for (const entry of normalizeLogs(script.logs)) {
          if (stopRequested) return;
          await this.emitLog(ctx, entry.stream, entry.text);
        }
        if (stopRequested) return;
        const rawResult = script.result ?? script.outcome;
        const partial = typeof rawResult === 'function' ? await rawResult(ctx) : rawResult;
        finish(this.completeOutcome(partial ?? {}));
      } catch (error) {
        fail(error);
      }
    };

    timer = setTimeout(() => { void execute(); }, delayMs);
    const stop = async (reason?: string): Promise<void> => {
      if (settled || stopRequested) return;
      stopRequested = true;
      if (timer !== undefined) clearTimeout(timer);
      const hook = script.onStop ?? script.stopHook;
      try {
        await hook?.(ctx, reason);
      } finally {
        finish(this.completeOutcome({
          ok: false,
          error_code: 'CANCELLED',
          error_message: reason ?? 'Mock attempt stopped.',
          side_effect_evidence: { kind: 'none', tool_call_count: 0, stream_complete: false },
        }));
      }
    };

    return { fingerprint, logPaths: ctx.logPaths, result, stop };
  }

  private resolveScript(ctx: EngineAttemptContext): MockAttemptScript {
    const metadata = ctx.metadata;
    const direct = metadata === undefined ? undefined : metadataScript(metadata);
    if (direct !== undefined) return { ...this.defaultScript, ...direct };

    let best: MockAttemptScript | undefined;
    let bestScore = -1;
    for (const script of this.scripts) {
      const selector = script.match ?? script.when ?? script;
      if (!matches(ctx, selector)) continue;
      const score = selectorScore(selector);
      if (score > bestScore) {
        best = script;
        bestScore = score;
      }
    }
    return { ...this.defaultScript, ...best };
  }

  private completeOutcome(partial: Partial<EngineAttemptOutcome>): EngineAttemptOutcome {
    return {
      ok: partial.ok ?? true,
      modified_files: partial.modified_files ?? [],
      progress_made: partial.progress_made ?? false,
      side_effect_evidence: partial.side_effect_evidence ?? {
        kind: 'none',
        tool_call_count: 0,
        stream_complete: true,
      },
      ...(partial.error_code !== undefined ? { error_code: partial.error_code } : {}),
      ...(partial.error_message !== undefined ? { error_message: partial.error_message } : {}),
      ...(partial.engine_code !== undefined ? { engine_code: partial.engine_code } : {}),
      ...(partial.overload_exhausted_reason !== undefined
        ? { overload_exhausted_reason: partial.overload_exhausted_reason }
        : {}),
      ...(partial.session_id !== undefined ? { session_id: partial.session_id } : {}),
      ...(partial.final_answer !== undefined ? { final_answer: partial.final_answer } : {}),
      ...(partial.usage !== undefined ? { usage: partial.usage } : {}),
    };
  }

  private async emitLog(ctx: EngineAttemptContext, stream: 'stdout' | 'stderr' | 'event', text: string): Promise<void> {
    const line = text.endsWith('\n') ? text : `${text}\n`;
    const path = stream === 'stderr' ? ctx.logPaths.stderr : ctx.logPaths.stdout;
    await mkdir(dirname(path), { recursive: true });
    await appendFile(path, line, 'utf8');
    try {
      ctx.onLog?.({ ts: new Date().toISOString(), stream, text });
    } catch {
      // A consumer's observer must not change the engine result.
    }
  }
}

function normalizeLogs(logs: MockAttemptScript['logs']): { stream: 'stdout' | 'stderr' | 'event'; text: string }[] {
  if (logs === undefined) return [];
  const entries: readonly MockLog[] = typeof logs === 'string' ? [logs] : logs;
  return entries.map((entry) => typeof entry === 'string'
    ? { stream: 'stdout', text: entry }
    : { stream: entry.stream ?? 'stdout', text: entry.text });
}

function metadataScript(metadata: Readonly<Record<string, unknown>>): MockAttemptScript | undefined {
  const direct = metadata.mock_script ?? metadata.mockScript ?? metadata.mock_engine_script ?? metadata.mockEngine;
  if (typeof direct === 'object' && direct !== null && !Array.isArray(direct)) {
    return direct as MockAttemptScript;
  }
  const result = metadata.mock_result ?? metadata.mockResult;
  const delay = metadata.mock_delay_ms ?? metadata.mockDelayMs;
  const logs = metadata.mock_logs ?? metadata.mockLogs;
  if (result === undefined && delay === undefined && logs === undefined) return undefined;
  return {
    ...(isPartialOutcome(result) ? { result } : {}),
    ...(typeof delay === 'number' && Number.isFinite(delay) ? { delayMs: delay } : {}),
    ...(typeof logs === 'string' || Array.isArray(logs)
      ? { logs: logs as string | readonly MockLog[] }
      : {}),
  };
}

function isPartialOutcome(value: unknown): value is Partial<EngineAttemptOutcome> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function matches(ctx: EngineAttemptContext, selector: MockScriptSelector): boolean {
  const jobId = selector.jobId ?? selector.job_id;
  if (jobId !== undefined && ctx.jobId !== jobId) return false;
  if (selector.model !== undefined && ctx.model !== selector.model) return false;
  if (selector.attempt !== undefined && ctx.attempt !== selector.attempt) return false;
  if (selector.metadata !== undefined) {
    for (const [key, expected] of Object.entries(selector.metadata)) {
      if (!metadataValueMatches(ctx.metadata?.[key], expected)) return false;
    }
  }
  return true;
}

function metadataValueMatches(actual: unknown, expected: unknown): boolean {
  if (Object.is(actual, expected)) return true;
  try {
    return JSON.stringify(actual) === JSON.stringify(expected);
  } catch {
    return false;
  }
}

function selectorScore(selector: MockScriptSelector): number {
  return Number(selector.jobId !== undefined || selector.job_id !== undefined) +
    Number(selector.model !== undefined) +
    Number(selector.attempt !== undefined) +
    Object.keys(selector.metadata ?? {}).length;
}
