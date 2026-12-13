import { randomUUID } from 'node:crypto';
import { stat, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Document, isMap, isScalar, isSeq, parseDocument, YAMLSeq, type YAMLMap } from 'yaml';
import type { EngineAttemptContext, EngineAttemptOutcome, EngineModelCatalog, IEngineDriver, RunningAttemptHandle } from '../shared/contracts.js';
import { createSadockError, type SadockErrorCode } from '../shared/errors.js';
import type { EngineProbeInfo, SideEffectEvidence } from '../shared/index.js';
import type { IBinaryDiscovery, IProcessRunner, IZstdArchiveVerifier, ManagedProcessExit, ManagedProcessHandle } from './contracts.js';
import { classifyDshError, createDshStreamState, parseDshDumpConfig, parseDshJsonLine, type DshStreamState } from './dsh-protocol.js';

const ARCHIVE_NAME = 'session.v4.jsonl.zstd';
type ProbeOptions = Parameters<IEngineDriver['probe']>[0];
interface Failure { code: SadockErrorCode; message: string; engine_code?: string; overload_exhausted_reason?: string }

/** Pure argv builder. The prompt deliberately travels over stdin, so it never appears in argv. */
export function buildDshHeadlessArgs(
  ctx: Pick<EngineAttemptContext, 'permissionMode' | 'provider' | 'model' | 'reasoningEffort' | 'sessionId'>,
  patchPath?: string | undefined,
): string[] {
  const permissionModes = ['read-only', 'workspace-write', 'danger-full-access'];
  if (!permissionModes.includes(ctx.permissionMode)) {
    throw createSadockError('INVALID_ARGUMENT', 'refusing to pass an invalid --permission-mode value');
  }
  const args = ['--profile', 'headless', '--json', '--permission-mode', ctx.permissionMode, '--approval-policy', 'never'];
  const add = (flag: string, value: string | undefined): void => {
    if (value === undefined || value.length === 0) return;
    if (value.trimStart().startsWith('-')) throw createSadockError('INVALID_ARGUMENT', `refusing to pass a ${flag} value that starts with '-'`);
    args.push(flag, value);
  };
  add('--provider', ctx.provider);
  add('--model', ctx.model);
  add('--reasoning-effort', ctx.reasoningEffort);
  add('--resume', ctx.sessionId);
  add('--patch', patchPath);
  return args;
}

export class DshHeadlessDriver implements IEngineDriver {
  public readonly engine = 'dsh' as const;
  private dumpConfigYaml: string | undefined;
  private dumpConfigPromise: Promise<string | undefined> | undefined;

  public constructor(
    private readonly binaryDiscovery: IBinaryDiscovery,
    private readonly processRunner: IProcessRunner,
    private readonly zstdVerifier: IZstdArchiveVerifier,
    private readonly dshHomeDir?: string,
  ) {}

  public async probe(options?: ProbeOptions): Promise<EngineProbeInfo> {
    const info = await this.binaryDiscovery.discover('dsh', { forceRefresh: options?.forceRefresh, binOverride: options?.binOverride });
    return {
      engine: 'dsh', available: info.available, source: info.source, readonly_tier: info.readonly_tier,
      ...(info.version !== undefined ? { version: info.version } : {}),
      ...(info.resolved_bin !== undefined ? { resolved_bin: info.resolved_bin } : {}),
      ...(info.error !== undefined ? { error: info.error } : {}),
    };
  }

  public async listModels(options?: ProbeOptions): Promise<EngineModelCatalog> {
    const binary = binaryPathOf(await this.binaryDiscovery.discover('dsh', { forceRefresh: options?.forceRefresh, binOverride: options?.binOverride }));
    if (binary === undefined) throw createSadockError('ENGINE_UNAVAILABLE', 'dsh binary path was not discovered');
    const dump = await this.processRunner.runBuffered({
      command: binary, args: ['--profile', 'headless', '--dump-config'], cwd: process.cwd(), timeoutMs: 30_000, maxBytes: 1_048_576,
    });
    if (dump.exitCode !== 0) throw createSadockError('ENGINE_UNAVAILABLE', `dsh --dump-config exited with code ${dump.exitCode}: ${dump.stderrTail.trim()}`);
    const yamlText = dump.stdout.trim().length > 0 ? dump.stdout : dump.stderr;
    this.dumpConfigYaml = yamlText;
    return parseDshDumpConfig(yamlText);
  }

  public async spawnAttempt(ctx: EngineAttemptContext): Promise<RunningAttemptHandle> {
    const binary = binaryPathOf(await this.binaryDiscovery.discover('dsh', { binOverride: ctx.engineBinOverride })) ?? ctx.engineBinOverride;
    if (binary === undefined) throw createSadockError('ENGINE_UNAVAILABLE', 'dsh binary path was not discovered');
    const state = createDshStreamState();
    const patchPath = await this.writeAttemptIdlePatch(binary, ctx.streamIdleTimeoutMs, ctx.provider);
    const onLine = (stream: 'stdout' | 'stderr', line: string): void => {
      parseDshJsonLine(state, line);
      if (!ctx.onLog) return;
      try { ctx.onLog({ ts: new Date().toISOString(), stream, text: line }); } catch { /* Logging cannot change attempt results. */ }
    };
    let handle: ManagedProcessHandle;
    try {
      handle = await this.processRunner.spawn({
        command: binary, args: buildDshHeadlessArgs(ctx, patchPath), cwd: ctx.cwd, env: { ...ctx.env },
        stdinText: ctx.prompt, logPaths: ctx.logPaths, timeoutMs: ctx.timeoutMs,
        onStdoutLine: (line) => onLine('stdout', line), onStderrLine: (line) => onLine('stderr', line),
      });
    } catch (err) {
      await removeFile(patchPath);
      throw err;
    }
    // From here on settle() owns the patch file and removes it in its finally block.
    return {
      fingerprint: handle.fingerprint,
      logPaths: ctx.logPaths,
      result: handle.exit.then((exit) => this.settle(state, patchPath, exit)),
      stop: (reason) => handle.stop(reason),
    };
  }

  /** Runs strictly after the process exit settles: archive lookup and verification never happen before this point. */
  private async settle(state: DshStreamState, patchPath: string | undefined, exit: ManagedProcessExit): Promise<EngineAttemptOutcome> {
    try {
      const archivePath = await locateArchive(state, this.dshHomeDir);
      const archive = archivePath === undefined ? undefined : await this.zstdVerifier.verifyFile(archivePath).catch(() => undefined);
      const verified = archive?.verified === true;
      const answer = state.final_answer ?? archive?.final_answer ?? (state.draft_answer.trim() || undefined);
      const raw = [state.error_text, exit.stderrTail].filter(Boolean).join('\n') || exit.stdoutTail;
      const modified = [...new Set([...state.modified_files, ...(archive?.modified_files ?? [])])];
      let failure: Failure | undefined;
      if (exit.stoppedByCaller) failure = { code: 'CANCELLED', message: 'attempt stopped by caller' };
      else if (exit.timedOut || exit.exitCode !== 0) failure = { message: raw.slice(-500) || 'dsh exited unsuccessfully', ...classifyDshError(raw, exit.exitCode, exit.timedOut) };
      else if (archive !== undefined && !verified) failure = { code: 'SERVER', message: `session archive verification failed: ${archive.reason ?? 'unknown reason'}` };
      else if (!state.stream_complete && !verified && answer === undefined) failure = { code: 'EMPTY_RESPONSE', message: 'dsh exited without a final answer or a stream termination event' };
      return {
        ok: failure === undefined,
        modified_files: modified,
        progress_made: state.progress_made || modified.length > 0 || (archive?.tool_call_count ?? 0) > 0,
        side_effect_evidence: archive !== undefined && verified ? archive.side_effect_evidence : streamEvidence(state),
        session_id: state.session_id,
        final_answer: answer,
        usage: archive?.usage ?? state.usage,
        error_code: failure?.code,
        error_message: failure?.message,
        engine_code: failure?.engine_code,
        overload_exhausted_reason: failure?.overload_exhausted_reason,
      };
    } finally {
      await removeFile(patchPath);
    }
  }

  private async writeAttemptIdlePatch(
    binary: string,
    streamIdleTimeoutMs: number | undefined,
    provider: string | undefined,
  ): Promise<string | undefined> {
    if (streamIdleTimeoutMs === undefined || !Number.isFinite(streamIdleTimeoutMs) || streamIdleTimeoutMs <= 0) return undefined;
    if (this.dumpConfigYaml === undefined) {
      if (this.dumpConfigPromise === undefined) {
        this.dumpConfigPromise = this.readDumpConfigQuickly(binary).finally(() => { this.dumpConfigPromise = undefined; });
      }
      const latestDump = await this.dumpConfigPromise;
      if (this.dumpConfigYaml === undefined) this.dumpConfigYaml = latestDump;
    }
    if (this.dumpConfigYaml !== undefined) {
      try {
        const full = await writeFullIdlePatch(this.dumpConfigYaml, streamIdleTimeoutMs, provider);
        if (full.found) return full.patchPath;
      } catch {
        // Invalid or unsupported dump shapes retain the historical minimal patch behavior.
      }
    }
    // Older DSH builds and fixture scripts may not expose a Cordis plugin sequence.
    return writeIdlePatch(streamIdleTimeoutMs, provider);
  }

  private async readDumpConfigQuickly(binary: string): Promise<string | undefined> {
    try {
      const dump = await this.processRunner.runBuffered({
        command: binary, args: ['--profile', 'headless', '--dump-config'], cwd: process.cwd(),
        timeoutMs: 5_000, maxBytes: 1_048_576,
      });
      if (dump.exitCode !== 0) return undefined;
      return dump.stdout.trim().length > 0 ? dump.stdout : dump.stderr;
    } catch {
      return undefined;
    }
  }
}

/** Stream-derived evidence, used when no verified archive backs the attempt; `positive` means the stream terminated normally. */
function streamEvidence(state: DshStreamState): SideEffectEvidence {
  const kind = !state.progress_made && state.tool_call_count === 0
    ? 'rejected_before_turn'
    : state.stream_complete && state.tool_call_count === 0
      ? 'stream_terminated'
      : 'none';
  return { kind, tool_call_count: state.tool_call_count, stream_complete: state.stream_complete };
}

async function locateArchive(state: DshStreamState, homeDir: string | undefined): Promise<string | undefined> {
  const events = state.events_path;
  const sid = state.session_id;
  const candidates = [
    state.archive_path,
    ...(events === undefined ? [] : [join(dirname(events), ARCHIVE_NAME), join(events, ARCHIVE_NAME)]),
    ...(homeDir === undefined || sid === undefined ? [] : [join(homeDir, 'sessions', sid, ARCHIVE_NAME)]),
  ];
  for (const candidate of candidates) {
    if (candidate !== undefined && (await stat(candidate).then((info) => info.isFile(), () => false))) return candidate;
  }
  return undefined;
}

/** Writes a Cordis plugin-array patch under the OS temp dir (never inside the repo). */
async function writeIdlePatch(streamIdleTimeoutMs: number | undefined, provider: string | undefined): Promise<string | undefined> {
  if (streamIdleTimeoutMs === undefined || !Number.isFinite(streamIdleTimeoutMs) || streamIdleTimeoutMs <= 0) return undefined;
  const patchPath = join(tmpdir(), `sadock-dsh-patch-${randomUUID()}.yaml`);
  const providerPatch = provider === undefined
    ? `    streamIdleTimeoutMs: ${streamIdleTimeoutMs}`
    : `    providers:\n      ${JSON.stringify(provider)}:\n        streamIdleTimeoutMs: ${streamIdleTimeoutMs}`;
  const patch = [
    '# generated by sadock; removed once the attempt exits',
    '- id: llm-pi-ai',
    "  name: '@deepseek-ai/dsh-llm-pi-ai'",
    '  config:',
    providerPatch,
    '',
  ].join('\n');
  await writeFile(patchPath, patch, { flag: 'wx', mode: 0o600 });
  return patchPath;
}

function yamlTags() {
  return [{ tag: 'tag:yaml.org,2002:js', resolve: (source: string) => source }];
}

async function writeFullIdlePatch(
  yamlText: string,
  streamIdleTimeoutMs: number,
  provider: string | undefined,
): Promise<{ found: boolean; patchPath?: string | undefined }> {
  const doc = parseDocument(yamlText, { version: '1.2', keepSourceTokens: true, customTags: yamlTags() });
  if (doc.errors.length !== 0 || !isSeq(doc.contents)) return { found: false };
  let targetPlugin: YAMLMap | undefined;
  for (const item of doc.contents.items) {
    if (!isMap(item)) continue;
    const id = item.get('id', true);
    if (!isScalar(id) || (id.value as unknown) !== 'llm-pi-ai') continue;
    const config = item.get('config', true);
    if (isMap(config)) { targetPlugin = item; break; }
  }
  if (targetPlugin === undefined) return { found: false };

  const originalConfig = targetPlugin.get('config', true);
  if (!isMap(originalConfig)) return { found: false };
  const sourceConfig = originalConfig.clone();
  if (!isMap(sourceConfig)) return { found: false };
  let current: unknown;
  if (provider === undefined) {
    current = sourceConfig.get('streamIdleTimeoutMs');
    if (current === streamIdleTimeoutMs) return { found: true };
    sourceConfig.set('streamIdleTimeoutMs', streamIdleTimeoutMs);
  } else {
    const providersNode = sourceConfig.get('providers', true);
    if (providersNode !== undefined && !isMap(providersNode)) return { found: false };
    let providersMap: YAMLMap;
    if (providersNode === undefined) {
      const created = doc.createNode({ [provider]: { streamIdleTimeoutMs } });
      if (!isMap(created)) return { found: false };
      providersMap = created;
      sourceConfig.set('providers', providersMap);
    } else {
      providersMap = providersNode;
      const providerConfig = providersMap.get(provider, true);
      if (providerConfig !== undefined && !isMap(providerConfig)) return { found: false };
      let providerMap: YAMLMap;
      if (providerConfig === undefined) {
        const created = doc.createNode({ streamIdleTimeoutMs });
        if (!isMap(created)) return { found: false };
        providerMap = created;
        providersMap.set(provider, providerMap);
      } else {
        providerMap = providerConfig;
      }
      current = providerMap.get('streamIdleTimeoutMs');
      if (current === streamIdleTimeoutMs) return { found: true };
      providerMap.set('streamIdleTimeoutMs', streamIdleTimeoutMs);
    }
  }

  const pluginCopy = targetPlugin.clone();
  if (!isMap(pluginCopy)) return { found: false };
  pluginCopy.set('config', sourceConfig);
  const patchSequence = new YAMLSeq(doc.schema);
  patchSequence.add(pluginCopy);
  doc.contents = patchSequence as NonNullable<typeof doc.contents>;
  const patchText = doc.toString({ lineWidth: 0 });
  const patchPath = join(tmpdir(), `sadock-dsh-patch-${randomUUID()}.yaml`);
  await writeFile(patchPath, patchText, { flag: 'wx', mode: 0o600 });
  return { found: true, patchPath };
}

async function removeFile(path: string | undefined): Promise<void> {
  if (path !== undefined) await unlink(path).catch(() => undefined);
}

/** Probe contracts use one canonical binary field, strictly validated by EngineProbeInfoSchema. */
function binaryPathOf(info: EngineProbeInfo): string | undefined {
  return info.available ? info.resolved_bin : undefined;
}
