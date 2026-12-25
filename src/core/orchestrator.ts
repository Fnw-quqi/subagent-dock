import { randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { lstat, open, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { SystemClock, matchChannelRuleEntry } from './slot-scheduler.js';
import { extractTranscriptSteps } from './transcript-parser.js';
import {
  AppJobActionInputSchema, AppJobLogsInputSchema, AppProbeEnginesInputSchema,
  AppSaveConfigInputSchema, AppSnapshotInputSchema, AppThreadDetailInputSchema, DashboardInputSchema,
  DetailInputSchema, DispatchInputSchema, InternalDispatchRequestSchema,
  InternalWaitRequestSchema, ListModelsInputSchema, PublicDispatchTaskInputSchema,
  ValidateInputSchema, WaitInputSchema, parseUiSafeConfigPatch,
  DASHBOARD_RESOURCE_URI, DEFAULT_BREAKER_COOLDOWN_MS, DEFAULT_CONTENTION_RETRY_DELAY_MS,
  DEFAULT_DAEMON_HOST, DEFAULT_JOB_TIMEOUT_SEC, DEFAULT_LAUNCH_STAGGER_MAX_MS,
  DEFAULT_LAUNCH_STAGGER_MIN_MS, DEFAULT_MAX_BATCH_ITEMS, DEFAULT_STREAM_IDLE_TIMEOUT_SEC,
  ERROR_TAXONOMY, HOST_WAIT_CEILINGS_SEC,
  MAX_BACKOFF_R_BUDGET_MS, MAX_DASHBOARD_PAYLOAD_BYTES, MAX_STRUCTURED_CONTENT_BYTES,
  SadockError, arePathsOverlapping, canEnterBackoffR, createSadockError, isTerminalStatus,
  type AppConfigView, type AppJobActionRequest, type AppJobActionResponse,
  type AppJobLogsRequest, type AppJobLogsResponse, type AppProbeEnginesRequest,
  type AppProbeEnginesResponse, type AppSaveConfigRequest, type AppSaveConfigResponse,
  type AppSnapshot, type AppSnapshotRequest, type AppThreadDetailRequest, type AppThreadDetailResponse,
  type AttemptLogPaths, type DaemonInfo,
  type DashboardRequest, type DashboardResponse, type DetailRequest, type DetailResponse,
  type DispatchRequest, type DispatchResponse, type EngineAttemptContext,
  type EngineAttemptOutcome, type EngineKind, type EngineModelCatalog, type EngineProbeInfo,
  type FallbackPolicy, type HostKind, type IAntiRecursionGuard, type IChannelCircuitBreaker,
  type IClock, type IConfigStore, type IDaemonClient, type IEngineDriver, type ILedgerStore,
  type IManifestVerifier, type ISlotScheduler, type InternalDispatchRequest,
  type InternalDispatchTaskInput, type InternalEngineKind, type InternalWaitRequest,
  type JobAttemptRecord, type JobCasPatch, type JobLogEntry, type JobRecord, type JobStatus,
  type JobSummaryView, type ListModelsRequest, type ListModelsResponse,
  type ManifestVerificationResult, type ModelInfo, type OrchestratorChangeEvent,
   type ProcessFingerprint, type ProcessLivenessProbe, type ReadonlyTier, type ResolvedDispatchTaskInput,
  type ReconciliationResult, type RequestFingerprintFn, type RetryClass,
  type RunningAttemptHandle, type SadockConfig, type SadockErrorCode, type SideEffectEvidence,
  type ThreadTurnView, type TimerHandle, type TokenUsageSummary, type TransitionTrigger, type ValidateRequest,
  type ValidateResponse, type ValidateTaskVerdict, type WaitRequest, type WaitResponse,
} from '../shared/index.js';

export interface SadockOrchestratorOptions {
  configStore: IConfigStore;
  ledgerStore: ILedgerStore;
  scheduler: ISlotScheduler;
  breaker: IChannelCircuitBreaker;
  antiRecursion: IAntiRecursionGuard;
  manifestVerifier: IManifestVerifier;
  drivers: Partial<Record<InternalEngineKind, IEngineDriver>> | ReadonlyMap<string, IEngineDriver> | readonly IEngineDriver[];
  computeRequestFingerprint: RequestFingerprintFn;
  isProcessAlive: ProcessLivenessProbe;
  daemonInfo: DaemonInfo | (() => DaemonInfo);
  clock?: IClock;
  allowMockEngine?: boolean;
  /** FIFO stagger range (ms) between consecutive subprocess launches; defaults to 150-250ms on wall clock. */
  launchStaggerMs?: { readonly min: number; readonly max: number } | false;
  /** Optional PRNG in [0, 1) used for deterministic launch-stagger jitter in tests. */
  random?: () => number;
}

type Task = InternalDispatchTaskInput;
type ResolvedTask = ResolvedDispatchTaskInput;
type Model = {
  engine: InternalEngineKind;
  provider?: string;
  model: string;
  channel: string;
  readonly_tier: ReadonlyTier;
  fallback_from_model?: string;
};
type Route = { to: JobStatus; retry?: RetryClass; delay?: number };
type Discovery = { probe: EngineProbeInfo; catalog: EngineModelCatalog };
type Execution = {
  handle?: RunningAttemptHandle;
  result?: Promise<EngineAttemptOutcome>;
  stopping?: Promise<void>;
  offsets?: Record<keyof AttemptLogPaths, number>;
};
type MutablePatch = { [K in keyof JobCasPatch]?: JobCasPatch[K] | undefined };

const systemClock: IClock = {
  nowMs: () => Date.now(),
  nowIso: () => new Date().toISOString(),
  setTimer(ms, callback) {
    const timer = setTimeout(callback, ms);
    return { cancel: () => clearTimeout(timer) };
  },
};
const noEvidence: SideEffectEvidence = { kind: 'none', tool_call_count: 0, stream_complete: false };
const localTrust = { host: 'legacy', env_depth: 0 } as const;
const backoffMs = [5_000, 15_000, 30_000, 60_000];
const MAX_PROMPT_FILE_BYTES = 1_048_576;
const STREAM_IDLE_TIMEOUT_METADATA_KEY = '__sadock_stream_idle_timeout_sec';
const byteSize = (value: unknown): number => Buffer.byteLength(JSON.stringify(value) ?? '');
const THREAD_DETAIL_BUDGET = MAX_STRUCTURED_CONTENT_BYTES - 12 * 1024;
type DefinedFields<T> = { [K in keyof T as undefined extends T[K] ? never : K]: Exclude<T[K], undefined> };
function omitUndefined<T extends Record<string, unknown>>(value: T): DefinedFields<T> {
  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) if (item !== undefined) result[key] = item;
  return result as unknown as DefinedFields<T>;
}
const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error);

function parse<T>(schema: { parse(value: unknown): T }, input: unknown): T {
  try {
    return schema.parse(input);
  } catch (error) {
    if (error instanceof SadockError) throw error;
    const message = messageOf(error);
    throw new SadockError(message.includes('Writable tasks') && message.includes('overlap:')
      ? 'WRITE_SET_CONFLICT' : 'INVALID_ARGUMENT', message);
  }
}

function failure(code: SadockErrorCode, message: string, base?: Partial<EngineAttemptOutcome>): EngineAttemptOutcome {
  return {
    modified_files: [], progress_made: false, side_effect_evidence: noEvidence,
    ...base, ok: false, error_code: code, error_message: message,
  };
}

function fromException(error: unknown, fallback: SadockErrorCode): EngineAttemptOutcome {
  const code = error instanceof SadockError && error.errorClass !== 'admission' ? error.code : fallback;
  return failure(code, messageOf(error));
}

function addUsage(a?: TokenUsageSummary, b?: TokenUsageSummary): TokenUsageSummary {
  const total: TokenUsageSummary = {};
  for (const k of ['input_tokens', 'output_tokens', 'total_tokens'] as const) {
    if (a?.[k] !== undefined || b?.[k] !== undefined) total[k] = (a?.[k] ?? 0) + (b?.[k] ?? 0);
  }
  return total;
}

// Truncate the serialized string, not its UTF-16 length: emoji and JSON escapes both count.
function compact(value: string, bytes: number): string {
  if (byteSize(value) <= bytes) return value;
  let lo = 0, hi = Math.min(value.length, bytes);
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (byteSize(value.slice(0, mid) + '…') <= bytes) lo = mid;
    else hi = mid - 1;
  }
  if (lo && /[\uD800-\uDBFF]/.test(value.charAt(lo - 1))) lo--;
  return value.slice(0, lo).trimEnd() + '…';
}

function compactThreadField(turn: ThreadTurnView, field: 'prompt' | 'final_answer', bytes: number): void {
  const value = turn[field];
  if (value === undefined) return;
  const compacted = compact(value, bytes);
  if (compacted === value) return;
  turn[field] = compacted;
  turn[field === 'prompt' ? 'prompt_truncated' : 'final_answer_truncated'] = true;
}

function fitThreadDetailPayload(payload: AppThreadDetailResponse): AppThreadDetailResponse {
  if (byteSize(payload) < THREAD_DETAIL_BUDGET) return payload;
  for (const turn of payload.turns) {
    compactThreadField(turn, 'prompt', 16 * 1024);
    compactThreadField(turn, 'final_answer', 16 * 1024);
  }

  // Only remove a suffix, so callers can continue at turn_offset + turns.length.
  let bytes = byteSize(payload);
  while (bytes >= THREAD_DETAIL_BUDGET && payload.turns.length > 1) {
    bytes -= byteSize(payload.turns.pop()) + 1; // Removed JSON object and comma.
    payload.has_more_turns = true;
  }
  if (bytes < THREAD_DETAIL_BUDGET) return payload;

  const turn = payload.turns[0];
  if (turn) {
    for (const step of turn.steps) {
      for (const field of ['summary', 'tool_input', 'tool_output'] as const) {
        const value = step[field];
        if (value === undefined || byteSize(value) <= 384) continue;
        step[field] = compact(value, 384);
        step.truncated = true;
        turn.steps_truncated = true;
      }
    }
    if (byteSize(payload) < THREAD_DETAIL_BUDGET) return payload;
    // A single job may also contain very long tool titles, diagnostics or path lists.
    if (turn.error_message !== undefined) turn.error_message = compact(turn.error_message, 4 * 1024);
    for (const field of ['steps', 'modified_files', 'write_paths'] as const) {
      const items = turn[field];
      while (items.length && byteSize(payload) >= THREAD_DETAIL_BUDGET) {
        items.length = Math.floor(items.length / 2);
        if (field === 'steps') turn.steps_truncated = true;
      }
    }
  }
  if (byteSize(payload) >= MAX_STRUCTURED_CONTENT_BYTES) {
    throw new SadockError('INVALID_ARGUMENT', 'Thread identifiers or metadata exceed the output limit.');
  }
  return payload;
}

function fitSummaries<T extends WaitResponse>(payload: T): T {
  for (const limit of [8192, 2048, 512, 128, 32]) {
    if (byteSize(payload) < MAX_STRUCTURED_CONTENT_BYTES) return payload;
    for (const job of payload.jobs) {
      const row = job as unknown as Record<string, unknown>;
      if (limit <= 512) delete row['preview_lines'];
      for (const k of ['final_answer', 'error_message', 'name', 'model', 'provider', 'channel', 'session_id']) {
        const text = row[k];
        if (typeof text === 'string') row[k] = compact(text, limit);
      }
    }
  }
  if (byteSize(payload) >= MAX_STRUCTURED_CONTENT_BYTES) {
    throw new SadockError('INVALID_ARGUMENT', 'Too many or oversized identifiers; request fewer jobs.');
  }
  return payload;
}

/** One mailbox owns admissions, scheduler state and every ledger mutation. Process waits,
 * post-exit hashing, long polls and user-triggered engine probes never hold the mailbox. */
export class SadockOrchestrator implements IDaemonClient {
  private readonly clock: IClock;
  private readonly ledger: ILedgerStore;
  private readonly scheduler: ISlotScheduler;
  private readonly breaker: IChannelCircuitBreaker;
  private readonly drivers = new Map<InternalEngineKind, IEngineDriver>();
  private readonly discovery = new Map<InternalEngineKind, Discovery>();
  private config!: SadockConfig;
  private mailbox: Promise<void> = Promise.resolve();
  private initialization?: Promise<void>;
  private closing = false;
  private shutdownPromise?: Promise<void>;
  private readonly jobs = new Map<string, JobRecord>();
  // Set insertion order survives freezing; a retry joins the tail, not its original position.
  private readonly pending = new Set<string>();
  private readonly active = new Map<string, Execution>();
  private readonly timers = new Map<string, Set<TimerHandle>>();
  private readonly adoptedPolls = new Map<string, TimerHandle>();
  private readonly cancellations = new Map<string, Promise<void>>();
  private readonly waiters = new Set<() => void>();
  private readonly listeners = new Set<(event: OrchestratorChangeEvent) => void>();
  private readonly previews = new Map<string, string[]>();
  private readonly changedAt = new Map<string, number>();
  private readonly staggerRange: { readonly min: number; readonly max: number } | undefined;
  private readonly rng: () => number;
  private nextLaunchAllowedAtMs = 0;
  private staggerTimer: TimerHandle | undefined;
  private version = 0;

  constructor(private readonly options: SadockOrchestratorOptions) {
    this.clock = options.clock ?? systemClock;
    this.rng = options.random ?? Math.random;
    const isWallClock = options.clock === undefined || options.clock instanceof SystemClock;
    const rawStagger = options.launchStaggerMs ?? (
      isWallClock
        ? { min: DEFAULT_LAUNCH_STAGGER_MIN_MS, max: DEFAULT_LAUNCH_STAGGER_MAX_MS }
        : false
    );
    this.staggerRange = rawStagger && rawStagger.max > 0
      ? { min: Math.max(0, Math.min(rawStagger.min, rawStagger.max)), max: Math.max(0, rawStagger.max) }
      : undefined;
    this.ledger = options.ledgerStore;
    this.scheduler = options.scheduler;
    this.breaker = options.breaker;
    const { drivers } = options;
    let list: IEngineDriver[];
    if (Array.isArray(drivers)) list = [...drivers];
    else if (drivers instanceof Map) list = [...drivers.values()];
    else list = Object.values(drivers as Partial<Record<InternalEngineKind, IEngineDriver>>)
      .filter((driver): driver is IEngineDriver => driver !== undefined);
    for (const driver of list) {
      if (driver && (driver.engine !== 'mock' || options.allowMockEngine === true)) this.drivers.set(driver.engine, driver);
    }
  }

  private serial<T>(work: () => T | Promise<T>): Promise<T> {
    const next = this.mailbox.then(work);
    this.mailbox = next.then(() => undefined, () => undefined);
    return next;
  }

  private async request<T>(work: () => T | Promise<T>): Promise<T> {
    await this.init();
    return this.serial(() => {
      if (this.closing) throw new SadockError('DAEMON_UNAVAILABLE', 'Daemon is shutting down.');
      return work();
    });
  }

  private post(work: () => Promise<void>): void {
    void this.serial(async () => { if (!this.closing) await work(); }).catch((error: unknown) => {
      // A failed storage or stop operation must not silently free a possibly live writer.
      process.emitWarning(`sadock actor: ${messageOf(error)}`);
    });
  }

  onStateChange(listener: (event: OrchestratorChangeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getSnapshotVersion(): number {
    return this.version;
  }

  hasActiveWork(): boolean {
    if (this.active.size > 0 || this.cancellations.size > 0 || this.adoptedPolls.size > 0) {
      return true;
    }
    for (const job of this.jobs.values()) {
      if (!isTerminalStatus(job.status)) return true;
    }
    return false;
  }

  private notify(id?: string, reason = 'state_change'): void {
    this.version++;
    if (id !== undefined) this.changedAt.set(id, this.version);
    for (const wake of this.waiters) wake();
    if (this.listeners.size > 0) {
      const event: OrchestratorChangeEvent = {
        snapshot_version: this.version,
        reason,
        ...(id === undefined ? {} : { job_id: id }),
        changed_at: this.clock.nowIso(),
      };
      for (const listener of this.listeners) {
        try {
          listener(event);
        } catch {
          // Never allow an external subscriber error to disrupt the single-actor mailbox.
        }
      }
    }
  }

  private recordLogPreview(id: string, rawText: string): void {
    const incoming = rawText
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .map((line) => compact(line, 160));
    if (incoming.length === 0) return;
    const prev = this.previews.get(id) ?? [];
    const next = [...prev, ...incoming].slice(-3);
    this.previews.set(id, next);
    this.notify(id, 'job_log');
  }

  private remember(job: JobRecord): void {
    this.jobs.set(job.job_id, job);
    if (!job.cancel_tombstone && (job.status === 'queued' || job.status === 'frozen_by_breaker')) {
      this.pending.add(job.job_id);
    } else {
      this.pending.delete(job.job_id);
    }
    this.notify(job.job_id);
  }

  private required(id: string): JobRecord {
    const job = this.jobs.get(id);
    if (!job) throw new SadockError('NOT_FOUND', `Unknown job: ${id}`);
    return job;
  }

  private async cas(job: JobRecord, to: JobStatus, patch: MutablePatch = {}, trigger: TransitionTrigger = 'system') {
    const next = await this.ledger.casJob(job.job_id, job.state_version, {
      to, trigger, patch: { ...patch, updated_at: this.clock.nowIso() } as JobCasPatch,
    });
    if (next) {
      this.disarm(job.job_id);
      this.remember(next);
    }
    return next;
  }

  private disarm(id: string): void {
    const set = this.timers.get(id);
    this.timers.delete(id);
    if (set) for (const timer of set) timer.cancel();
  }

  private track(id: string, timer: TimerHandle): void {
    const set = this.timers.get(id) ?? new Set<TimerHandle>();
    set.add(timer);
    this.timers.set(id, set);
  }

  // Capture scalar values, never a mutable ledger object. Check inside the actor, not
  // when the callback is posted (a cancellation may already be ahead in the mailbox).
  private guarded(job: JobRecord, work: (current: JobRecord) => Promise<void>): () => void {
    const { job_id: id, state_version: armedStateVersion } = job;
    return () => this.post(async () => {
      const current = await this.ledger.getJob(id);
      if (!current || current.cancel_tombstone || current.state_version !== armedStateVersion) return;
      await work(current);
    });
  }

  private arm(job: JobRecord, ms: number, work: (current: JobRecord) => Promise<void>): void {
    // Node otherwise turns delays exceeding signed int32 into one-millisecond timeouts.
    const delay = Math.min(2_147_483_647, Math.max(0, ms));
    let timer!: TimerHandle;
    const fire = this.guarded(job, async current => {
      this.timers.get(current.job_id)?.delete(timer);
      if (ms > delay) this.arm(current, ms - delay, work);
      else await work(current);
    });
    timer = this.clock.setTimer(delay, fire);
    this.track(job.job_id, timer);
  }

  private configure(config: SadockConfig): void {
    this.config = config;
    this.scheduler.configure(config.global_max_concurrent, config.channels);
    this.breaker.configure(config.channels);
    this.notify();
  }

  init(): Promise<void> {
    return this.initialization ??= this.serial(async () => {
      await this.ledger.init();
      this.configure(await this.options.configStore.load());
      for (const [kind, info] of await this.discover(false, true)) this.discovery.set(kind, info);
      await this.replay();
    });
  }

  /** Initialization replays the ledger exactly once; expose recovery as an explicit lifecycle hook. */
  async recover(): Promise<void> {
    await this.init();
  }

  private info(): DaemonInfo {
    const source = this.options.daemonInfo;
    const { pid, port, started_at, version } = typeof source === 'function' ? source() : source;
    return { pid, port, started_at, version, host: DEFAULT_DAEMON_HOST, base_url: `http://${DEFAULT_DAEMON_HOST}:${port}/` };
  }

  async getDaemonInfo(): Promise<DaemonInfo> { return this.info(); }

  private async discover(forceRefresh: boolean, includeModels: boolean, request?: AppProbeEnginesRequest) {
    const result = new Map<InternalEngineKind, Discovery>();
    await Promise.all(Array.from(this.drivers, async ([kind, driver]) => {
      const options = { forceRefresh, binOverride: kind === 'mock' ? undefined : this.config.engines_bin[kind] };
      let probe: EngineProbeInfo;
      try {
        probe = await driver.probe(kind === 'codex' ? {
          ...options,
          verifySandbox: request?.verify_sandbox === true,
          codexModel: request?.codex_model ?? this.config.codex.probe_model,
        } : options);
      } catch (error) {
        probe = { engine: kind === 'mock' ? 'dsh' : kind, available: false, source: 'missing', readonly_tier: 3, error: messageOf(error) };
      }
      let catalog: EngineModelCatalog = this.discovery.get(kind)?.catalog ?? { models: [], non_allowlisted_summary: [] };
      if (includeModels && probe.available) {
        try { catalog = await driver.listModels(options); } catch { /* retain last known descriptors */ }
      }
      result.set(kind, { probe, catalog });
    }));
    return result;
  }

  private probes(): EngineProbeInfo[] {
    return Array.from(this.discovery.values(), info => info.probe);
  }

  private model(task: Pick<Task, 'engine' | 'model' | 'provider' | 'metadata' | 'allow_non_whitelisted'>): Model & { enabled: boolean; available: boolean } {
    const { engine, model, metadata } = task;
    const discovery = this.discovery.get(engine);
    const matches = (m: { model: string; provider?: string | undefined }) => m.model === model &&
      (!task.provider || !m.provider || m.provider === task.provider);
    const entry = this.config.allowlist.find(m => (engine === 'mock' || m.engine === engine) && matches(m));
    const descriptor = discovery?.catalog.models.find(matches);
    const nonAllowlistedDescriptor = task.allow_non_whitelisted === true
      ? discovery?.catalog.non_allowlisted_models?.find(matches)
      : undefined;
    const catalogDescriptor = descriptor ?? nonAllowlistedDescriptor;
    const provider = task.provider ?? entry?.provider ?? catalogDescriptor?.provider;
    const mockTier = engine === 'mock' ? metadata?.readonly_tier : undefined;
    const mockChannel = engine === 'mock' ? metadata?.channel : undefined;
    const readonly_tier: ReadonlyTier = mockTier === 1 || mockTier === 2 || mockTier === 3 ? mockTier
      : engine === 'codex' && discovery?.probe.sandbox_verified !== undefined
        ? discovery.probe.readonly_tier
        : catalogDescriptor?.readonly_tier ?? discovery?.probe.readonly_tier ?? 3;
    const channel = typeof mockChannel === 'string' && mockChannel.trim() ? mockChannel
      : entry?.channel ?? catalogDescriptor?.channel ?? provider ?? (Object.hasOwn(this.config.channels, model) ? model : engine);
    const engineHasAllowlist = this.config.allowlist.some(item => item.engine === engine);
    return { engine, model, ...(provider === undefined ? {} : { provider }), channel, readonly_tier,
      enabled: entry?.enabled ?? (engine === 'mock' || (!engineHasAllowlist && descriptor !== undefined) || nonAllowlistedDescriptor !== undefined),
      available: discovery?.probe.available === true };
  }

  async listModels(raw: ListModelsRequest = {}): Promise<ListModelsResponse> {
    const req = parse(ListModelsInputSchema, raw);
    await this.init();
    const results = await this.discover(req.force_refresh ?? false, true);
    return this.request(() => {
      for (const [kind, info] of results) this.discovery.set(kind, info);
      const models: ModelInfo[] = [];
      const other = new Set<string>();
      for (const { catalog } of results.values()) {
        for (const text of catalog.non_allowlisted_summary) other.add(text);
        for (const item of catalog.models) {
          const engineHasAllowlist = this.config.allowlist.some(entry => entry.engine === item.engine);
          const configured = this.config.allowlist.some(m => m.engine === item.engine && m.model === item.model && (!m.provider || item.provider === m.provider));
          if (!engineHasAllowlist) {
            const { provider, channel, readonly_tier } = this.model(item);
            models.push(omitUndefined({
              engine: item.engine,
              model: item.model,
              provider,
              channel,
              readonly_tier,
              enabled: true,
              display_name: item.display_name ?? item.model,
              max_effort: item.max_effort ?? 'default',
              quota: item.quota,
              breaker_state: this.breaker.getState(channel),
            }) as ModelInfo);
          } else if (!configured) {
            other.add(`${item.engine}:${item.model}`);
          }
        }
      }
      for (const entry of this.config.allowlist) {
        const { engine, model, enabled } = entry;
        if (!req.include_disabled && !enabled) continue;
        const { provider, channel, readonly_tier } = this.model(entry);
        const d = this.discovery.get(engine)?.catalog.models.find(m => m.model === model && (!provider || !m.provider || provider === m.provider));
        models.push(omitUndefined({ engine, model, provider, channel, readonly_tier, enabled,
          display_name: entry.display_name ?? d?.display_name ?? model, max_effort: entry.max_effort ?? d?.max_effort ?? 'default',
          quota: d?.quota, breaker_state: this.breaker.getState(channel) }) as ModelInfo);
      }
      return { models, non_allowlisted_summary: [...other], engines: this.probes(), server_version: this.info().version,
        max_batch_items: DEFAULT_MAX_BATCH_ITEMS, global_max_concurrent: this.config.global_max_concurrent };
    });
  }

  private assertSandbox(task: Pick<Task, 'permission_mode'>, tier: ReadonlyTier): void {
    if (task.permission_mode === 'read-only' && tier !== 1 && this.config.strict_hard_sandbox) {
      throw new SadockError('INVALID_REQUEST', 'Strict read-only execution requires a Tier 1 hard sandbox.');
    }
  }

  private findConfiguredFallbackModel(
    engine: InternalEngineKind,
    currentChannel: string,
    currentModel: string,
    permissionMode: Task['permission_mode'],
    policy?: FallbackPolicy,
  ): Model | undefined {
    if (policy?.enabled === false) return undefined;
    const ruleFallback = matchChannelRuleEntry(currentChannel, this.config.channels)?.rule.fallback_models;
    const candidates = policy?.enabled
      ? (policy.allowed_models ?? ruleFallback ?? [])
      : (ruleFallback ?? []);
    if (candidates.length === 0) return undefined;

    const candidateTasks: Array<Pick<Task, 'engine' | 'model' | 'provider'>> = [];
    for (const entry of this.config.allowlist) {
      if (!entry.enabled) continue;
      candidateTasks.push({
        engine: engine === 'mock' ? 'mock' : entry.engine,
        model: entry.model,
        ...(entry.provider !== undefined ? { provider: entry.provider } : {}),
      });
    }
    for (const [discKind, disc] of this.discovery) {
      if (discKind !== 'mock' && this.config.allowlist.some((item) => item.engine === discKind)) continue;
      for (const item of disc.catalog.models) {
        candidateTasks.push({
          engine: engine === 'mock' ? 'mock' : discKind,
          model: item.model,
          ...(item.provider !== undefined ? { provider: item.provider } : {}),
        });
      }
    }
    // Prefer same-engine fallbacks before cross-engine fallbacks.
    candidateTasks.sort((a, b) => Number(b.engine === engine) - Number(a.engine === engine));

    for (const rawName of candidates) {
      const target = rawName.trim();
      if (!target) continue;
      for (const item of candidateTasks) {
        const alternative = this.model(item);
        const matchesName =
          alternative.model === target ||
          alternative.channel === target ||
          `${alternative.engine}/${alternative.model}` === target;
        if (!matchesName || alternative.model === currentModel) continue;
        if (!alternative.available || !alternative.enabled) continue;
        if (this.breaker.getState(alternative.channel) !== 'closed') continue;
        if (this.config.strict_hard_sandbox && permissionMode === 'read-only' && alternative.readonly_tier !== 1) continue;
        return {
          engine: alternative.engine,
          ...(alternative.provider === undefined ? {} : { provider: alternative.provider }),
          model: alternative.model,
          channel: alternative.channel,
          readonly_tier: alternative.readonly_tier,
        };
      }
    }
    return undefined;
  }

  private resolveModel(task: Task, policy?: FallbackPolicy): Model {
    const primary = this.model(task);
    if (!primary.enabled) throw new SadockError('INVALID_REQUEST', `Model not enabled: ${task.model}`);
    let chosen: Model & { available?: boolean } = primary;
    if (!this.breaker.canAdmitNewDispatch(primary.channel)) {
      const fallback = this.findConfiguredFallbackModel(
        primary.engine,
        primary.channel,
        primary.model,
        task.permission_mode,
        policy,
      );
      if (!fallback) throw new SadockError('CHANNEL_BREAKER_OPEN', `Channel ${primary.channel} is open.`);
      chosen = { ...fallback, available: true };
    }
    if (chosen.available === false) throw new SadockError('ENGINE_UNAVAILABLE', `Engine unavailable: ${chosen.engine}`);
    this.assertSandbox(task, chosen.readonly_tier);
    const { engine, provider, model, channel, readonly_tier } = chosen;
    return { engine, ...(provider === undefined ? {} : { provider }), model, channel, readonly_tier,
      ...(chosen !== primary ? { fallback_from_model: primary.model } : {}) };
  }

  private async resolvePrompt(task: Task): Promise<ResolvedTask> {
    const { prompt, prompt_file: promptFile, ...rest } = task;
    if ((prompt === undefined) === (promptFile === undefined)) {
      throw new SadockError('INVALID_ARGUMENT', 'Provide exactly one of prompt or prompt_file.');
    }
    if (prompt !== undefined) return { ...rest, prompt };

    try {
      const pathInfo = await lstat(promptFile!);
      if (pathInfo.isSymbolicLink() || !pathInfo.isFile()) throw new Error('not a regular non-symlink file');
      const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
      const file = await open(promptFile!, flags);
      try {
        const openedInfo = await file.stat();
        if (!openedInfo.isFile() || openedInfo.size > MAX_PROMPT_FILE_BYTES ||
          (process.platform !== 'win32' && (openedInfo.dev !== pathInfo.dev || openedInfo.ino !== pathInfo.ino))) {
          throw new Error(openedInfo.size > MAX_PROMPT_FILE_BYTES ? 'file exceeds 1 MiB' : 'file changed or is not regular');
        }
        const buffer = Buffer.alloc(MAX_PROMPT_FILE_BYTES + 1);
        let bytesRead = 0;
        while (bytesRead < buffer.length) {
          const read = await file.read(buffer, bytesRead, buffer.length - bytesRead, bytesRead);
          if (read.bytesRead === 0) break;
          bytesRead += read.bytesRead;
        }
        if (bytesRead > MAX_PROMPT_FILE_BYTES) throw new Error('file exceeds 1 MiB');
        const body = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, bytesRead));
        if (!/\S/.test(body)) throw new Error('file contains an empty prompt');
        return { ...rest, prompt: body };
      } finally {
        await file.close();
      }
    } catch (error) {
      throw new SadockError('INVALID_ARGUMENT', `Invalid prompt_file ${promptFile}: ${messageOf(error)}`, { cause: error });
    }
  }

  private channelBucket(channel: string): string {
    return matchChannelRuleEntry(channel, this.config.channels)?.key ?? channel;
  }

  private assertWriteSet(task: Pick<Task, 'permission_mode' | 'write_paths' | 'cwd'>, excludeJobId?: string): void {
    if (task.permission_mode === 'read-only') return;
    const paths = task.write_paths?.length ? task.write_paths : [task.cwd];
    // Non-terminal records ARE the locks. In particular a stopping/tombstoned child
    // still owns its paths, as do queued, frozen and sleeping attempts.
    for (const job of this.jobs.values()) {
      if (job.job_id === excludeJobId || isTerminalStatus(job.status) || job.permission_mode === 'read-only') continue;
      const locked = job.write_paths.length ? job.write_paths : [job.cwd];
      for (const path of paths) {
        if (locked.some(other => arePathsOverlapping(other, path))) {
          throw createSadockError('WRITE_SET_CONFLICT', `Write path ${path} overlaps job ${job.job_id}.`,
            { details: { job_id: job.job_id, path } });
        }
      }
    }
  }

  async validate(raw: ValidateRequest): Promise<ValidateResponse> {
    const parsed = ValidateInputSchema.safeParse(raw);
    const batch_errors = parsed.success ? [] : parsed.error.issues.map(issue => issue.message);
    const tasks = parsed.success ? parsed.data.tasks : Array.isArray(raw?.tasks) ? raw.tasks.slice(0, DEFAULT_MAX_BATCH_ITEMS) : [];
    return this.request(async () => {
      const verdicts: ValidateTaskVerdict[] = [];
      for (const [index, input] of tasks.entries()) {
        const item = PublicDispatchTaskInputSchema.safeParse(input);
        if (!item.success) continue;
        const errors = parsed.success ? [] : parsed.error.issues.filter(i => i.path[1] === index).map(i => i.message);
        const warnings: string[] = [];
        let task: ResolvedTask | undefined;
        let lookup: Awaited<ReturnType<ILedgerStore['lookupIdempotency']>> = { state: 'new' };
        try {
          task = await this.resolvePrompt(item.data);
          lookup = await this.ledger.lookupIdempotency(task.idempotency_key, this.options.computeRequestFingerprint(task));
        } catch (error) {
          errors.push(error instanceof SadockError ? `${error.code}: ${error.message}` : messageOf(error));
        }
        const model = lookup.existingJob ?? this.model(task ?? item.data);
        if (lookup.state === 'existing_conflict') errors.push('IDEMPOTENCY_CONFLICT');
        if (lookup.state === 'new' && task !== undefined) {
          try { this.assertWriteSet(task); this.resolveModel(task); }
          catch (error) { errors.push(error instanceof SadockError ? `${error.code}: ${error.message}` : messageOf(error)); }
        }
        const parsedTask = item.data;
        if (parsedTask.permission_mode === 'read-only' && model.readonly_tier === 3) warnings.push('Tier 3: prompt-only read-only protection.');
        verdicts.push(omitUndefined({ index, name: parsedTask.name, idempotency_key: parsedTask.idempotency_key, valid: !errors.length,
          idempotency_state: lookup.state, existing_job_id: lookup.existingJob?.job_id, resolved_channel: model.channel,
          readonly_tier: model.readonly_tier, errors, warnings }) as ValidateTaskVerdict);
      }
      return { valid: !batch_errors.length && verdicts.every(v => v.valid), verdicts, batch_errors,
        warnings: [...new Set(verdicts.flatMap(v => v.warnings))] };
    });
  }

  async dispatch(raw: DispatchRequest, signal?: AbortSignal): Promise<DispatchResponse> {
    return this.dispatchInternal({ ...parse(DispatchInputSchema, raw), trust: localTrust }, signal);
  }

  async dispatchInternal(raw: InternalDispatchRequest, signal?: AbortSignal): Promise<DispatchResponse> {
    const req = parse(InternalDispatchRequestSchema, raw);
    const admitted = await this.request(async () => {
      // Resolve and validate every prompt file before recursion, idempotency, or ledger admission.
      const tasks = await Promise.all(req.tasks.map(task => this.resolvePrompt(task)));
      const context = this.options.antiRecursion.assertDispatchAllowed(req.trust, this.config.max_nesting_depth,
        id => this.jobs.get(id)?.nesting_depth);
      const batch_id = `batch_${randomUUID()}`;
      const created_at = this.clock.nowIso();
      const records: JobRecord[] = [];
      for (const task of tasks) {
        if ((task.engine === 'mock' || task.metadata !== undefined) && this.options.allowMockEngine !== true) {
          throw new SadockError('INVALID_REQUEST', 'Mock engines and test controls are disabled.');
        }
        const request_fingerprint = this.options.computeRequestFingerprint(task);
        const lookup = await this.ledger.lookupIdempotency(task.idempotency_key, request_fingerprint);
        if (lookup.state === 'existing_conflict') throw new SadockError('IDEMPOTENCY_CONFLICT', `Key already used: ${task.idempotency_key}`);
        if (lookup.state === 'existing_match') {
          records.push(lookup.existingJob ?? this.missingReplay());
          continue;
        }
        this.assertWriteSet(task);
        const model = this.resolveModel(task, req.fallback_policy);
        const { stream_idle_timeout_sec: taskStreamTimeout, allow_non_whitelisted: _allowNonWhitelisted,
          metadata: taskMetadata, ...jobTask } = task;
        const ruleStreamTimeout = matchChannelRuleEntry(model.channel, this.config.channels)?.rule.stream_idle_timeout_sec;
        const { [STREAM_IDLE_TIMEOUT_METADATA_KEY]: _callerTimeout, ...safeMetadata } = taskMetadata ?? {};
        const streamIdleTimeout = taskStreamTimeout ?? ruleStreamTimeout;
        const metadata = { ...safeMetadata, ...(streamIdleTimeout === undefined ? {} : { [STREAM_IDLE_TIMEOUT_METADATA_KEY]: streamIdleTimeout }) };
        records.push(omitUndefined({ ...jobTask, ...model, job_id: `job_${randomUUID()}`, batch_id, created_at, updated_at: created_at,
          request_fingerprint, status: 'queued' as const, state_version: 0, cancel_tombstone: false, attempts: [], modified_files: [],
          write_paths: task.write_paths ?? [], parent_job_id: context.parent_job_id, nesting_depth: context.effective_depth,
          auto_resume: task.auto_resume ?? req.auto_resume ?? this.config.auto_resume.enabled,
          metadata: Object.keys(metadata).length ? metadata : undefined, fallback_policy: req.fallback_policy }) as JobRecord);
      }
      const { jobs, replayed_job_ids } = await this.ledger.admitBatch({ batch_id, host: context.host, created_at,
        job_ids: records.map(job => job.job_id) }, records);
      const replayed = new Set(replayed_job_ids);
      for (const job of jobs) if (!replayed.has(job.job_id) || !this.jobs.has(job.job_id)) this.remember(job);
      await this.pump();
      const original = jobs[0]?.batch_id;
      return { batch: original && jobs.every(job => job.batch_id === original) ? original : batch_id,
        ids: jobs.map(job => job.job_id), host: context.host, replayed };
    });
    const state = await this.waitFor(admitted.ids, req.wait_timeout_sec, admitted.host, signal, admitted.replayed);
    return fitSummaries({ ...state, batch_id: admitted.batch, dashboard_url: this.info().base_url });
  }

  private missingReplay(): never {
    throw new SadockError('INTERNAL_ERROR', 'Idempotency lookup returned no matching job.');
  }

  private async safeIsProcessAlive(fingerprint: ProcessFingerprint): Promise<boolean> {
    try {
      return await this.options.isProcessAlive(fingerprint);
    } catch {
      return false;
    }
  }

  private async replay(): Promise<void> {
    const records = await this.ledger.listJobs();
    this.jobs.clear(); this.pending.clear();
    for (const job of records) this.jobs.set(job.job_id, job);
    const reconciliation = await this.ledger.reconcileNonTerminalJobs(fp => this.safeIsProcessAlive(fp));
    const adopted = new Set(reconciliation.adopted_job_ids);
    const orphaned = new Set(reconciliation.orphaned_job_ids);
    for (const id of adopted) {
      const job = this.jobs.get(id);
      if (!job || isTerminalStatus(job.status)) continue;
      // Even when cancel_tombstone is true, a live process still occupies its slot and write lock until confirmed dead.
      this.scheduler.adoptActive(id, job.channel);
      const attempt = job.attempts.at(-1);
      const fingerprint = job.active_fingerprint ?? attempt?.process_fingerprint ?? { pid: 1, process_start_time: 'unknown' };
      let exited = false;
      const exitWaiters: Array<() => void> = [];
      const notifyExited = () => {
        if (exited) return;
        exited = true;
        for (const wake of exitWaiters.splice(0)) wake();
      };
      const handle: RunningAttemptHandle = {
        fingerprint,
        logPaths: attempt?.log_paths ?? {
          stdout: resolve(this.ledger.ledgerDir, id, 'stdout.log'),
          stderr: resolve(this.ledger.ledgerDir, id, 'stderr.log'),
        },
        result: new Promise<EngineAttemptOutcome>(() => undefined),
        stop: async (reason?: string) => {
          if (reason === 'daemon shutdown' || this.closing) {
            throw new SadockError('NOT_ADOPTABLE', `No reattach adapter for process ${id}.`);
          }
          if (exited) return;
          await new Promise<void>(resolveWait => { exitWaiters.push(resolveWait); });
        },
      };
      const execution = omitUndefined({ handle, offsets: { stdout: 0, stderr: 0 } }) as Execution;
      this.active.set(id, execution);
      this.armAdoptedPoll(id, handle, notifyExited);
      if (!job.cancel_tombstone && job.completion_manifest && job.status === 'running') {
        const timer = this.options.manifestVerifier.watchForCompletion(job.completion_manifest,
          this.guarded(job, async current => { await this.beginManifestVerification(current); }));
        this.track(id, timer);
      }
    }
    for (const id of orphaned) {
      let job = this.jobs.get(id);
      if (!job || isTerminalStatus(job.status)) continue;
      this.scheduler.releaseActive(id);
      this.active.delete(id);
      if (job.cancel_tombstone) {
        this.scheduler.removeQueued(id);
        await this.cas(job, 'cancelled', {
          active_fingerprint: undefined,
          ended_at: this.clock.nowIso(),
          error_code: 'CANCELLED',
          error_message: 'Cancelled by user.',
        }, 'cancel');
        continue;
      }
      if (job.status === 'verifying_manifest' && job.completion_manifest) {
        const result = await this.runManifestVerify(job);
        await this.settleManifestInActor(job.job_id, job.state_version, result);
        continue;
      }
      const last = job.attempts.at(-1);
      const attempt = omitUndefined({
        attempt: last?.attempt ?? Math.max(1, job.attempts.length),
        status: 'failed' as const,
        started_at: last?.started_at ?? job.started_at ?? job.updated_at,
        ended_at: this.clock.nowIso(),
        reason: 'Recovered child process is no longer alive.',
        error_code: 'ORPHAN_LOST' as const,
        error_message: 'Process fingerprint is not alive; blind writable replay is forbidden.',
        progress_made: last?.progress_made ?? false,
        side_effect_evidence: last?.side_effect_evidence ?? noEvidence,
        process_fingerprint: job.active_fingerprint ?? last?.process_fingerprint,
        log_paths: last?.log_paths,
        session_id: last?.session_id ?? job.session_id,
      }) as JobAttemptRecord;
      const outcome = failure('ORPHAN_LOST', attempt.error_message ?? 'Orphan lost.', omitUndefined({
        progress_made: attempt.progress_made,
        session_id: last?.session_id ?? job.session_id,
        side_effect_evidence: attempt.side_effect_evidence,
        modified_files: job.modified_files,
      }));
      const recoveryUnsafe = !this.canRetryWithoutSession(job, outcome.side_effect_evidence);
      const route = recoveryUnsafe ? { to: 'failed' as const } : this.route(job, outcome, job.status === 'verifying_manifest');
      const finalAttempt: JobAttemptRecord = route.retry ? { ...attempt, retry_class: route.retry } : attempt;
      const attempts = job.attempts.length ? [...job.attempts.slice(0, -1), finalAttempt] : [finalAttempt];
      if (job.status === 'running' || job.status === 'verifying_manifest') {
        const terminal = route.to === 'failed';
        const next = await this.cas(job, route.to, {
          attempts,
          active_fingerprint: undefined,
          ended_at: terminal ? this.clock.nowIso() : undefined,
          error_code: terminal ? 'ORPHAN_LOST' : undefined,
          error_message: terminal ? 'Orphan lost; writable job lacks safe retry evidence.' : undefined,
        });
        job = next ?? job;
        if (!terminal && route.delay !== undefined && next) {
          this.arm(next, route.delay, async current => {
            const queued = await this.cas(current, 'queued', { error_code: undefined, error_message: undefined });
            if (queued) { this.pending.add(queued.job_id); await this.pump(); }
          });
        }
      } else if (job.status === 'backoff_r' || job.status === 'auto_resume_a' || job.status === 'retry_b' ||
        (job.status === 'frozen_by_breaker' && this.breaker.getState(job.channel) !== 'open')) {
        job = await this.cas(job, 'queued', { active_fingerprint: undefined, error_code: undefined, error_message: undefined }) ?? job;
      }
      if (job.status === 'queued' || job.status === 'frozen_by_breaker') this.pending.add(job.job_id);
    }
    for (const job0 of records) {
      let job = this.jobs.get(job0.job_id) ?? job0;
      if (isTerminalStatus(job.status)) continue;
      if (job.cancel_tombstone) {
        this.scheduler.removeQueued(job.job_id);
        if (adopted.has(job.job_id)) continue;
        this.scheduler.releaseActive(job.job_id);
        await this.cas(job, 'cancelled', {
          active_fingerprint: undefined,
          ended_at: this.clock.nowIso(),
          error_code: 'CANCELLED',
          error_message: 'Cancelled by user.',
        }, 'cancel');
        continue;
      }
      if (adopted.has(job.job_id) || orphaned.has(job.job_id)) continue;
      if (job.status === 'verifying_manifest') {
        if (job.completion_manifest) {
          const result = await this.runManifestVerify(job);
          await this.settleManifestInActor(job.job_id, job.state_version, result);
        } else {
          await this.cas(job, 'failed', {
            active_fingerprint: undefined,
            ended_at: this.clock.nowIso(),
            error_code: 'EMPTY_RESPONSE',
            error_message: 'Completion manifest missing during recovery.',
          });
        }
      } else if (job.status === 'backoff_r' || job.status === 'auto_resume_a' || job.status === 'retry_b' ||
        (job.status === 'frozen_by_breaker' && this.breaker.getState(job.channel) !== 'open')) {
        const next = await this.cas(job, 'queued', { error_code: undefined, error_message: undefined });
        if (next) this.pending.add(next.job_id);
      } else if (job.status === 'queued' || job.status === 'frozen_by_breaker') {
        this.pending.add(job.job_id);
      } else if (job.status === 'running') {
        // Reconciliation implementations may omit an inconsistent record; fail closed.
        const attempt = job.attempts.at(-1);
        const outcome = failure('ORPHAN_LOST', 'Missing live process during recovery.', omitUndefined({
          progress_made: attempt?.progress_made ?? false,
          session_id: job.session_id ?? attempt?.session_id,
          side_effect_evidence: attempt?.side_effect_evidence ?? noEvidence,
          modified_files: job.modified_files,
        }));
        const recoveryUnsafe = !this.canRetryWithoutSession(job, outcome.side_effect_evidence);
        const route = recoveryUnsafe ? { to: 'failed' as const } : this.route(job, outcome, false);
        const terminal = route.to === 'failed';
        const next = await this.cas(job, route.to, {
          active_fingerprint: undefined,
          ended_at: terminal ? this.clock.nowIso() : undefined,
          error_code: terminal ? 'ORPHAN_LOST' : undefined,
          error_message: terminal ? 'Missing live process during recovery.' : undefined,
        });
        if (!terminal && route.delay !== undefined && next) {
          this.arm(next, route.delay, async current => {
            const queued = await this.cas(current, 'queued', { error_code: undefined, error_message: undefined });
            if (queued) { this.pending.add(queued.job_id); await this.pump(); }
          });
        }
      }
    }
    this.notify();
    this.wakeCooldowns();
    await this.pump();
  }

  private armAdoptedPoll(id: string, handle: RunningAttemptHandle, onExited: () => void): void {
    const schedule = (delayMs: number) => {
      if (this.closing) return;
      const timer = this.clock.setTimer(delayMs, () => { void poll(); });
      this.adoptedPolls.set(id, timer);
    };
    const poll = async (): Promise<void> => {
      this.adoptedPolls.delete(id);
      if (this.closing) return;
      const alive = await this.safeIsProcessAlive(handle.fingerprint);
      if (!alive) {
        onExited();
        const cached = this.jobs.get(id);
        const preverified = cached && !cached.cancel_tombstone && cached.status === 'verifying_manifest'
          ? await this.runManifestVerify(cached)
          : undefined;
        this.post(async () => {
          const latest = await this.ledger.getJob(id);
          if (!latest || isTerminalStatus(latest.status)) {
            this.release(id);
            return;
          }
          if (latest.cancel_tombstone) {
            const cancelled = await this.cas(latest, 'cancelled', {
              active_fingerprint: undefined,
              ended_at: this.clock.nowIso(),
              error_code: 'CANCELLED',
              error_message: 'Cancelled by user.',
            }, 'cancel');
            if (cancelled) {
              this.breaker.releaseProbeOnNonBreakerExit(latest.channel, latest.job_id);
              this.release(id);
            }
            await this.pump();
            return;
          }
          if (latest.status === 'verifying_manifest') {
            const result = preverified ?? await this.runManifestVerify(latest);
            await this.settleManifestInActor(id, latest.state_version, result);
            return;
          }
          if (latest.status === 'running') {
            const attempt = latest.attempts.at(-1);
            await this.finishAttempt(latest, failure('ORPHAN_LOST', 'Adopted child process exited without a recoverable result.', omitUndefined({
              progress_made: attempt?.progress_made ?? false,
              session_id: attempt?.session_id ?? latest.session_id,
              side_effect_evidence: attempt?.side_effect_evidence ?? noEvidence,
              modified_files: latest.modified_files,
            })), false, true);
            return;
          }
          if (latest.status === 'backoff_r' || latest.status === 'auto_resume_a' || latest.status === 'retry_b') {
            const queued = await this.cas(latest, 'queued', { active_fingerprint: undefined, error_code: undefined, error_message: undefined });
            this.release(id);
            if (queued) { this.pending.add(queued.job_id); await this.pump(); }
          } else {
            this.release(id);
          }
        });
        return;
      }
      const tracked = this.jobs.get(id);
      if (tracked && !tracked.cancel_tombstone) {
        for (const stream of ['stdout', 'stderr'] as const) {
          const path = handle.logPaths[stream];
          try {
            const info = await stat(path);
            const activeExec = this.active.get(id);
            const offset = activeExec?.offsets?.[stream] ?? 0;
            if (activeExec?.offsets && info.size > offset) {
              const file = await open(path, 'r');
              try {
                const length = Math.min(info.size - offset, 64 * 1024);
                const buffer = Buffer.alloc(length);
                await file.read(buffer, 0, length, offset);
                activeExec.offsets[stream] = offset + length;
                const text = buffer.toString('utf8');
                this.post(async () => {
                  if (this.jobs.has(id)) {
                    await this.ledger.appendLog(id, { ts: this.clock.nowIso(), stream, text });
                    this.recordLogPreview(id, text);
                  }
                });
              } finally { await file.close(); }
            }
          } catch { /* A newly created log may not exist yet. */ }
        }
      }
      const fastPoll = tracked?.cancel_tombstone === true || tracked?.status === 'verifying_manifest';
      schedule(fastPoll ? 200 : 1_000);
    };
    schedule(100);
  }

  private clearStaggerTimer(): void {
    if (this.staggerTimer) {
      this.staggerTimer.cancel();
      this.staggerTimer = undefined;
    }
  }

  private sampleStaggerDelayMs(): number {
    if (!this.staggerRange) return 0;
    const { min, max } = this.staggerRange;
    if (max <= min) return min;
    const r = Math.max(0, Math.min(0.999999, this.rng()));
    return min + Math.floor(r * (max - min + 1));
  }

  private armStaggerWakeup(delayMs: number): void {
    if (this.closing) return;
    this.clearStaggerTimer();
    const waitMs = Math.max(1, Math.trunc(delayMs));
    this.staggerTimer = this.clock.setTimer(waitMs, () => {
      this.staggerTimer = undefined;
      this.post(async () => {
        await this.pump();
      });
    });
  }

  private hasEligibleWaitingSlot(): boolean {
    const summary = this.scheduler.getSlotSummary();
    if (summary.queued <= 0 || summary.active >= summary.max) return false;
    for (const id of this.pending) {
      const job = this.jobs.get(id);
      if (!job || job.status !== 'queued' || job.cancel_tombstone) continue;
      if (this.breaker.getState(job.channel) === 'open') continue;
      const counts = this.scheduler.getChannelCounts(job.channel);
      if (counts.active < counts.max_concurrent) return true;
    }
    return false;
  }

  private async pump(): Promise<void> {
    if (this.closing) return;
    const queuedChannels = new Set([...this.pending].map(id => this.jobs.get(id))
      .filter((job): job is JobRecord => job?.status === 'queued').map(job => job.channel));
    for (const channel of queuedChannels) if (this.breaker.getState(channel) === 'open') await this.freezeChannel(channel);
    for (const id of this.pending) {
      const job = this.jobs.get(id);
      if (job?.status === 'queued' && !this.scheduler.isQueued(id)) this.scheduler.enqueue(id, job.channel);
    }

    if (this.staggerRange !== undefined) {
      const now = this.clock.nowMs();
      if (now < this.nextLaunchAllowedAtMs) {
        if (this.hasEligibleWaitingSlot()) {
          this.armStaggerWakeup(this.nextLaunchAllowedAtMs - now);
        }
        return;
      }
      for (;;) {
        let pickedOne = false;
        const slots = this.scheduler.drainEligible((id, channel) => {
          if (pickedOne) return false;
          const state = this.breaker.getState(channel);
          if (state === 'open') return false;
          const job = this.jobs.get(id);
          if (job?.status === 'queued' && !job.cancel_tombstone) {
            pickedOne = true;
            return true;
          }
          return false;
        });
        if (slots.length === 0) break;
        const slot = slots[0]!;
        const job = this.jobs.get(slot.jobId);
        if (!job || job.status !== 'queued' || job.cancel_tombstone) {
          this.scheduler.releaseActive(slot.jobId);
          continue;
        }
        if (!this.breaker.tryAcquireExecution(job.channel, job.job_id)) {
          this.scheduler.releaseActive(job.job_id);
          if (this.breaker.getState(job.channel) === 'open') await this.freezeChannel(job.channel);
          continue;
        }
        await this.start(job);
        const jitter = this.sampleStaggerDelayMs();
        if (jitter > 0) {
          this.nextLaunchAllowedAtMs = this.clock.nowMs() + jitter;
          if (this.hasEligibleWaitingSlot()) {
            this.armStaggerWakeup(jitter);
          }
        }
        return;
      }
      return;
    }

    const slots = this.scheduler.drainEligible((id, channel) => {
      const state = this.breaker.getState(channel);
      if (state === 'open') return false;
      const job = this.jobs.get(id);
      return job?.status === 'queued' && !job.cancel_tombstone;
    });
    for (const slot of slots) {
      const job = this.jobs.get(slot.jobId);
      if (!job || job.status !== 'queued' || job.cancel_tombstone) {
        this.scheduler.releaseActive(slot.jobId);
        continue;
      }
      if (!this.breaker.tryAcquireExecution(job.channel, job.job_id)) {
        this.scheduler.releaseActive(job.job_id);
        if (this.breaker.getState(job.channel) === 'open') await this.freezeChannel(job.channel);
        continue;
      }
      await this.start(job);
    }
  }

  private async start(job: JobRecord): Promise<void> {
    const attemptNumber = Math.max(1, job.attempts.length + 1);
    const driver = this.drivers.get(job.engine);
    const override = job.engine === 'mock' ? undefined : this.config.engines_bin[job.engine];
    let handle: RunningAttemptHandle | undefined;
    let error: unknown;
    if (!driver) error = new SadockError('ENGINE_UNAVAILABLE', `No driver for ${job.engine}.`);
    else {
      try {
        let prompt = job.prompt;
        const previous = job.attempts.at(-1);
        if (previous?.retry_class === 'track_a') {
          prompt = job.permission_mode === 'read-only'
            ? `${prompt}\n\n[Continue the same read-only investigation from session ${job.session_id ?? 'the prior turn'}. Preserve all prior findings; narrow remaining uncertainty and report the consolidated result. Do not make changes.]`
            : `${prompt}\n\n[Continue the existing task in session ${job.session_id ?? 'the prior turn'}. Preserve completed work, inspect current workspace state, and finish only the remaining steps.]`;
        } else if (previous?.retry_class === 'track_b' || previous?.retry_class === 'contention') {
          prompt = `${prompt}\n\n[Retry safely after the previous attempt ended without confirmed progress. Inspect the current state before acting; avoid duplicating any completed side effects.]`;
        } else if (previous?.retry_class === 'backoff_r') {
          prompt = `${prompt}\n\n[Retry after transient throttling. Continue the existing task and avoid duplicating side effects.]`;
        }
        if (job.permission_mode === 'read-only' && job.readonly_tier === 3) {
          prompt = `[READ-ONLY SAFETY GUARD — Tier 3 prompt-only; do not create, edit, delete, or execute files. Read and report only.]\n\n${prompt}`;
        }
        const child = this.options.antiRecursion.issueChildEnv(job.job_id, job.nesting_depth);
        const env = { ...child.env, ...(job.engine === 'mock' ? {} : override ? { [job.engine === 'dsh' ? 'DSH_BIN' : 'CODEX_BIN']: override } : {}) };
        const { [STREAM_IDLE_TIMEOUT_METADATA_KEY]: savedStreamIdleTimeout, ...engineMetadata } = job.metadata ?? {};
        const ruleStreamTimeout = matchChannelRuleEntry(job.channel, this.config.channels)?.rule.stream_idle_timeout_sec;
        const effectiveTimeoutSec =
          job.timeout_sec ?? this.config.default_timeout_sec ?? DEFAULT_JOB_TIMEOUT_SEC;
        const effectiveStreamIdleSec =
          (typeof savedStreamIdleTimeout === 'number' ? savedStreamIdleTimeout : undefined) ??
          ruleStreamTimeout ??
          this.config.default_stream_idle_timeout_sec ??
          DEFAULT_STREAM_IDLE_TIMEOUT_SEC;
        const context = omitUndefined({
          jobId: job.job_id, batchId: job.batch_id, attempt: attemptNumber, engine: job.engine, model: job.model,
          provider: job.provider, channel: job.channel, prompt, cwd: job.cwd, permissionMode: job.permission_mode,
          readonlyTier: job.readonly_tier, sessionId: job.session_id, reasoningEffort: job.reasoning_effort,
          timeoutMs: effectiveTimeoutSec * 1000,
          streamIdleTimeoutMs: effectiveStreamIdleSec * 1000,
          writePaths: job.write_paths, logPaths: { stdout: resolve(this.ledger.ledgerDir, job.job_id, `attempt-${attemptNumber}.stdout.log`),
            stderr: resolve(this.ledger.ledgerDir, job.job_id, `attempt-${attemptNumber}.stderr.log`) }, env,
          engineBinOverride: override, strictHardSandbox: this.config.strict_hard_sandbox,
          metadata: Object.keys(engineMetadata).length ? engineMetadata : undefined,
          onLog: (entry: Omit<JobLogEntry, 'seq'>) => this.post(async () => {
            await this.ledger.appendLog(job.job_id, entry);
            this.recordLogPreview(job.job_id, entry.text);
          }),
        }) as EngineAttemptContext;
        handle = await driver.spawnAttempt(context);
      } catch (err) { error = err; }
    }
    const now = this.clock.nowIso();
    const record = omitUndefined({
      attempt: attemptNumber, status: 'running' as const, started_at: now, reason: attemptNumber === 1 ? 'initial_dispatch' : 'automatic_retry',
      progress_made: false, side_effect_evidence: noEvidence, process_fingerprint: handle?.fingerprint, log_paths: handle?.logPaths,
      session_id: job.session_id,
    }) as JobAttemptRecord;
    const running = await this.cas(job, 'running', { attempts: [...job.attempts, record], started_at: job.started_at ?? now,
      ended_at: undefined, active_fingerprint: handle?.fingerprint, error_code: undefined, error_message: undefined });
    if (!running) {
      if (handle) await handle.stop('stale admission');
      this.scheduler.releaseActive(job.job_id); this.breaker.releaseProbeOnNonBreakerExit(job.channel, job.job_id);
      return;
    }
    const execution = omitUndefined({ handle, offsets: { stdout: 0, stderr: 0 } }) as Execution;
    if (handle) {
      execution.result = handle.result;
      this.active.set(job.job_id, execution);
      execution.result.then(outcome => this.post(async () => {
        const current = await this.ledger.getJob(job.job_id);
        if (!current || current.cancel_tombstone || current.state_version !== running.state_version || current.status !== 'running') return;
        await this.finishAttempt(current, outcome);
      }), err => this.post(async () => {
        const current = await this.ledger.getJob(job.job_id);
        if (!current || current.cancel_tombstone || current.state_version !== running.state_version || current.status !== 'running') return;
        await this.finishAttempt(current, fromException(err, 'TRANSPORT'));
      }));
      if (running.completion_manifest) {
        const timer = this.options.manifestVerifier.watchForCompletion(running.completion_manifest,
          this.guarded(running, async current => { await this.beginManifestVerification(current); }));
        this.track(job.job_id, timer);
      }
    } else {
      this.active.set(job.job_id, execution);
      await this.finishAttempt(running, fromException(error, 'ENGINE_UNAVAILABLE'));
    }
  }

  private async runManifestVerify(job: JobRecord): Promise<ManifestVerificationResult> {
    if (!job.completion_manifest) {
      return { verified: false, reason: 'completion_manifest_missing', verified_files: [] };
    }
    try {
      return await this.options.manifestVerifier.verifyPostExit(job.completion_manifest, job.cwd);
    } catch (error) {
      return { verified: false, reason: messageOf(error), verified_files: [] };
    }
  }

  private async settleManifestInActor(expectedId: string, expectedVersion: number, result: ManifestVerificationResult): Promise<void> {
    const current = await this.ledger.getJob(expectedId);
    if (!current || current.cancel_tombstone || current.state_version !== expectedVersion || current.status !== 'verifying_manifest') return;
    if (result.verified) {
      const last = current.attempts.at(-1);
      const attempts = last ? [...current.attempts.slice(0, -1), {
        ...last,
        status: 'succeeded' as const,
        ended_at: this.clock.nowIso(),
        progress_made: true,
      }] : current.attempts;
      await this.cas(current, 'succeeded', {
        attempts,
        modified_files: result.verified_files,
        final_answer: 'Completion manifest verified.',
        ended_at: this.clock.nowIso(),
        active_fingerprint: undefined,
        error_code: undefined,
        error_message: undefined,
      });
      this.options.antiRecursion.revokeJobTokens(current.job_id);
      this.breaker.recordSuccess(current.channel, current.job_id);
      this.release(current.job_id);
      await this.pump();
    } else {
      const last = current.attempts.at(-1);
      const outcome = failure('EMPTY_RESPONSE', result.reason ?? 'Completion manifest did not verify.', omitUndefined({
        progress_made: true,
        session_id: current.session_id ?? last?.session_id,
        side_effect_evidence: last?.side_effect_evidence ?? noEvidence,
        modified_files: result.verified_files,
      }));
      await this.finishAttempt(current, outcome, true);
    }
  }

  private async beginManifestVerification(job: JobRecord): Promise<void> {
    const execution = this.active.get(job.job_id);
    if (!execution?.handle || job.status !== 'running' || job.cancel_tombstone) return;
    const verifying = await this.cas(job, 'verifying_manifest', {});
    if (!verifying) return;
    execution.stopping = execution.handle.stop('completion manifest detected');
    void execution.stopping.then(async () => {
      const result = await this.runManifestVerify(verifying);
      this.post(async () => {
        await this.settleManifestInActor(verifying.job_id, verifying.state_version, result);
      });
    }).catch(error => this.post(async () => {
      const current = await this.ledger.getJob(job.job_id);
      if (current && current.status === 'verifying_manifest' && !current.cancel_tombstone) {
        await this.finishAttempt(current, fromException(error, 'TRANSPORT'), true);
      }
    }));
  }

  private canRetryWithoutSession(job: JobRecord, evidence: SideEffectEvidence, overloadExhaustedReason?: string): boolean {
    return canEnterBackoffR({
      readonlyTier: job.readonly_tier,
      permissionMode: job.permission_mode,
      evidence,
      overloadExhaustedReason,
    }).allowed;
  }

  private route(job: JobRecord, outcome: EngineAttemptOutcome, verifying = false): Route {
    const errorCode = outcome.error_code ?? 'INTERNAL_ERROR';
    const taxonomy = ERROR_TAXONOMY[errorCode];
    const last = job.attempts.at(-1);
    if (taxonomy.errorClass === 'hard' || taxonomy.errorClass === 'terminal' || (!job.auto_resume && !outcome.ok)) {
      return { to: 'failed' };
    }
    const rounds = last?.attempt ?? job.attempts.length;
    const effectiveSessionId = [outcome.session_id, job.session_id, last?.session_id]
      .find((id): id is string => typeof id === 'string' && id.trim().length > 0);
    const hasResumableSession = effectiveSessionId !== undefined;
    if (verifying) {
      if (outcome.progress_made && job.auto_resume && hasResumableSession && rounds < this.config.auto_resume.max_track_a_rounds) {
        return { to: 'auto_resume_a', retry: 'track_a', delay: DEFAULT_CONTENTION_RETRY_DELAY_MS };
      }
      return { to: 'failed' };
    }
    if ((errorCode === 'RATE_LIMIT' || errorCode === 'OVERLOAD') && outcome.overload_exhausted_reason) {
      return { to: 'failed' };
    }
    const safeWithoutSession = this.canRetryWithoutSession(job, outcome.side_effect_evidence, outcome.overload_exhausted_reason);
    if (errorCode === 'RATE_LIMIT' || errorCode === 'OVERLOAD') {
      const spent = job.attempts.slice(0, -1).filter(a => a.retry_class === 'backoff_r')
        .reduce((sum, a) => sum + (a.duration_ms ?? 0), 0);
      const delay = backoffMs[Math.min(job.attempts.filter(a => a.retry_class === 'backoff_r').length, backoffMs.length - 1)]!;
      if (safeWithoutSession && spent + delay <= MAX_BACKOFF_R_BUDGET_MS) {
        return { to: 'backoff_r', retry: 'backoff_r', delay };
      }
    }
    if (errorCode === 'SESSION_BUSY') {
      if (!hasResumableSession && !safeWithoutSession) return { to: 'failed' };
      const used = job.attempts.filter(a => a.retry_class === 'contention').length;
      return used < 1 ? { to: 'retry_b', retry: 'contention', delay: DEFAULT_CONTENTION_RETRY_DELAY_MS } : { to: 'failed' };
    }
    if (outcome.progress_made && job.auto_resume && hasResumableSession && rounds < this.config.auto_resume.max_track_a_rounds) {
      return { to: 'auto_resume_a', retry: 'track_a', delay: DEFAULT_CONTENTION_RETRY_DELAY_MS };
    }
    if (
      !outcome.progress_made &&
      !outcome.overload_exhausted_reason &&
      job.auto_resume &&
      job.attempts.filter(a => a.retry_class === 'track_b').length < this.config.auto_resume.max_track_b_retries &&
      (hasResumableSession || safeWithoutSession)
    ) {
      return { to: 'retry_b', retry: 'track_b', delay: DEFAULT_CONTENTION_RETRY_DELAY_MS };
    }
    return { to: 'failed' };
  }

  private async finishAttempt(job: JobRecord, outcome: EngineAttemptOutcome, fromManifest = false, orphan = false): Promise<void> {
    if (job.cancel_tombstone || isTerminalStatus(job.status)) return;
    const last = job.attempts.at(-1);
    const end = this.clock.nowIso();
    const elapsed = last ? Math.max(0, this.clock.nowMs() - Date.parse(last.started_at)) : 0;
    const attempt = omitUndefined({
      ...(last ?? { attempt: Math.max(1, job.attempts.length), started_at: job.started_at ?? end, reason: 'engine_result', progress_made: false, side_effect_evidence: noEvidence }),
      status: outcome.ok ? 'succeeded' as const : 'failed' as const, ended_at: end, duration_ms: elapsed,
      progress_made: outcome.progress_made, error_code: outcome.ok ? undefined : outcome.error_code,
      error_message: outcome.ok ? undefined : outcome.error_message, session_id: outcome.session_id ?? last?.session_id,
      retry_class: undefined, overload_exhausted_reason: outcome.overload_exhausted_reason,
      side_effect_evidence: outcome.side_effect_evidence, process_fingerprint: last?.process_fingerprint,
      log_paths: last?.log_paths,
    }) as JobAttemptRecord;
    const attempts = [...job.attempts.slice(0, -1), attempt];
    const modelFields: MutablePatch = { attempts, session_id: outcome.session_id ?? job.session_id,
      final_answer: outcome.final_answer, modified_files: [...new Set([...job.modified_files, ...outcome.modified_files])],
      usage: addUsage(job.usage, outcome.usage), active_fingerprint: undefined };
    if (outcome.ok && !fromManifest) {
      const next = await this.cas(job, 'succeeded', { ...modelFields, ended_at: end, error_code: undefined, error_message: undefined });
      if (next) {
        this.options.antiRecursion.revokeJobTokens(job.job_id);
        this.breaker.recordSuccess(job.channel, job.job_id);
        this.breaker.releaseProbeOnNonBreakerExit(job.channel, job.job_id);
        this.release(job.job_id);
      }
      await this.pump();
      return;
    }
    const code = outcome.error_code ?? 'INTERNAL_ERROR';
    if (code === 'AUTH' || code === 'QUOTA') {
      const trip = this.breaker.recordBreakerFailure(job.channel, job.job_id, code);
      if (trip.newly_opened || trip.state === 'open') await this.freezeChannel(job.channel);
    } else this.breaker.releaseProbeOnNonBreakerExit(job.channel, job.job_id);
    const unsafeOrphanReplay = orphan && !this.canRetryWithoutSession(job, outcome.side_effect_evidence, outcome.overload_exhausted_reason);
    const route = unsafeOrphanReplay ? { to: 'failed' as const } : this.route(job, outcome, fromManifest);
    const retryAttempt: JobAttemptRecord = { ...attempt, retry_class: route.retry,
      duration_ms: (route.retry === 'backoff_r' || route.retry === 'contention') ? route.delay : attempt.duration_ms,
      reason: route.retry === 'track_a' ? 'progress_made_resume' : route.retry === 'track_b' ? 'no_progress_retry' :
        route.retry === 'contention' ? 'session_busy' : route.retry === 'backoff_r' ? 'throttle_backoff' : attempt.reason };
    const nextAttempts = [...job.attempts.slice(0, -1), retryAttempt];
    const terminal = route.to === 'failed';
    const canSwitchFallback =
      !terminal &&
      !orphan &&
      code === 'OVERLOAD' &&
      !outcome.progress_made &&
      this.canRetryWithoutSession(job, outcome.side_effect_evidence, outcome.overload_exhausted_reason);
    const runtimeFallback = canSwitchFallback
      ? this.findConfiguredFallbackModel(
          job.engine,
          job.channel,
          job.model,
          job.permission_mode,
          job.fallback_policy,
        )
      : undefined;
    const fallbackPatch: MutablePatch = runtimeFallback
      ? {
          engine: runtimeFallback.engine,
          provider: runtimeFallback.provider,
          model: runtimeFallback.model,
          channel: runtimeFallback.channel,
          readonly_tier: runtimeFallback.readonly_tier,
          session_id: undefined,
          fallback_from_model: job.fallback_from_model ?? job.model,
        }
      : {};
    const next = await this.cas(job, route.to, { ...modelFields, ...fallbackPatch, attempts: nextAttempts,
      error_code: terminal ? code : undefined, error_message: terminal ? outcome.error_message ?? code : undefined,
      ended_at: terminal ? end : undefined });
    if (next) {
      this.release(job.job_id);
      if (terminal) this.options.antiRecursion.revokeJobTokens(job.job_id);
      else if (route.delay !== undefined) this.arm(next, route.delay, async current => {
        const queued = await this.cas(current, 'queued', { error_code: undefined, error_message: undefined });
        if (queued) { this.pending.add(queued.job_id); await this.pump(); }
      });
    }
    await this.pump();
  }

  private async freezeChannel(channel: string): Promise<void> {
    const bucket = this.channelBucket(channel);
    const jobs = [...this.pending].map(id => this.jobs.get(id)).filter((job): job is JobRecord =>
      job !== undefined && this.channelBucket(job.channel) === bucket && job.status === 'queued' && !job.cancel_tombstone);
    for (const job of jobs) {
      this.scheduler.removeQueued(job.job_id);
      const frozen = await this.cas(job, 'frozen_by_breaker', {});
      if (frozen) this.pending.add(frozen.job_id);
    }
    this.wakeCooldowns();
  }

  private async thawChannel(channel: string): Promise<void> {
    const bucket = this.channelBucket(channel);
    for (const id of this.pending) {
      const job = this.jobs.get(id);
      if (!job || this.channelBucket(job.channel) !== bucket || job.status !== 'frozen_by_breaker' || job.cancel_tombstone) continue;
      const queued = await this.cas(job, 'queued', {});
      if (queued) this.pending.add(queued.job_id);
    }
    await this.pump();
  }

  private release(id: string): void {
    const pollTimer = this.adoptedPolls.get(id);
    if (pollTimer) {
      this.adoptedPolls.delete(id);
      pollTimer.cancel();
    }
    this.active.delete(id);
    this.scheduler.releaseActive(id);
    this.options.antiRecursion.revokeJobTokens(id);
  }

  private async cancelOne(id: string): Promise<void> {
    const old = this.cancellations.get(id);
    if (old) return old;
    const work = (async () => {
      const prep = await this.serial(async () => {
        const tombstone = await this.ledger.markCancelTombstone(id);
        if (!tombstone) throw new SadockError('NOT_FOUND', `Unknown job: ${id}`);
        this.remember(tombstone);
        this.disarm(id);
        this.scheduler.removeQueued(id);
        if (isTerminalStatus(tombstone.status)) return { tombstone, stopping: undefined };
        const execution = this.active.get(id);
        const stopping = execution && (tombstone.status === 'running' || tombstone.status === 'verifying_manifest')
          ? (execution.stopping ??= execution.handle?.stop('cancelled') ?? Promise.resolve())
          : undefined;
        return { tombstone, stopping };
      });
      if (prep.stopping) {
        // Keep slot and writer lock until the engine confirms its process tree stopped, without holding the mailbox.
        try { await prep.stopping; }
        catch (error) { process.emitWarning(`stop for ${id} did not confirm exit: ${messageOf(error)}`); return; }
      }
      await this.serial(async () => {
        if (this.closing) return;
        await this.stopAndCancel(prep.tombstone);
        await this.pump();
      });
    })();
    this.cancellations.set(id, work);
    void work.then(() => this.cancellations.delete(id), () => this.cancellations.delete(id));
    return work;
  }

  private async stopAndCancel(job: JobRecord): Promise<void> {
    let current = await this.ledger.getJob(job.job_id) ?? job;
    if (isTerminalStatus(current.status)) return;
    if (current.status === 'running' || current.status === 'verifying_manifest') {
      const execution = this.active.get(current.job_id);
      if (execution?.handle) {
        try { await (execution.stopping ??= execution.handle.stop('cancelled')); }
        catch (error) { process.emitWarning(`stop for ${current.job_id} did not confirm exit: ${messageOf(error)}`); return; }
      }
    }
    current = await this.ledger.getJob(current.job_id) ?? current;
    if (isTerminalStatus(current.status)) return;
    const next = await this.cas(current, 'cancelled', {
      active_fingerprint: undefined,
      ended_at: this.clock.nowIso(),
      error_code: 'CANCELLED',
      error_message: 'Cancelled by user.',
    }, 'cancel');
    if (next) {
      this.breaker.releaseProbeOnNonBreakerExit(current.channel, current.job_id);
      this.release(current.job_id);
    }
  }

  private computeJobDurationMs(job: JobRecord): number | undefined {
    if (job.started_at !== undefined) {
      const startMs = Date.parse(job.started_at);
      const endMs = job.ended_at !== undefined ? Date.parse(job.ended_at) : this.clock.nowMs();
      if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs) {
        return Math.trunc(endMs - startMs);
      }
    }
    let attemptTotal = 0;
    let hasAttemptDuration = false;
    for (const attempt of job.attempts) {
      if (typeof attempt.duration_ms === 'number' && Number.isFinite(attempt.duration_ms)) {
        attemptTotal += attempt.duration_ms;
        hasAttemptDuration = true;
      }
    }
    return hasAttemptDuration ? Math.trunc(attemptTotal) : undefined;
  }

  private summary(job: JobRecord, replayed = false): JobSummaryView {
    const preview = this.previews.get(job.job_id);
    const hasUsage = job.usage !== undefined && (
      job.usage.total_tokens !== undefined ||
      job.usage.input_tokens !== undefined ||
      job.usage.output_tokens !== undefined
    );
    const out = omitUndefined({
      job_id: job.job_id, batch_id: job.batch_id, idempotency_key: job.idempotency_key, name: job.name, channel: job.channel,
      model: job.model, engine: job.engine === 'mock' ? 'dsh' as const : job.engine, provider: job.provider,
      permission_mode: job.permission_mode, readonly_tier: job.readonly_tier, status: job.status,
      state_version: job.state_version, attempts_count: job.attempts.length,
      duration_ms: this.computeJobDurationMs(job),
      created_at: job.created_at, started_at: job.started_at, ended_at: job.ended_at,
      usage: hasUsage ? job.usage : undefined,
      error_code: job.error_code, error_message: job.error_message, session_id: job.session_id, final_answer: job.final_answer,
      preview_lines: preview && preview.length > 0 ? [...preview] : undefined,
    }) as JobSummaryView;
    if (replayed) out.replayed_from_idempotency = true;
    return out;
  }

  private async snapshot(ids: readonly string[], replayed = new Set<string>()): Promise<JobRecord[]> {
    const out: JobRecord[] = [];
    for (const id of ids) {
      const job = await this.ledger.getJob(id);
      if (!job) throw new SadockError('NOT_FOUND', `Unknown job: ${id}`);
      this.jobs.set(id, job);
      out.push(job);
      if (replayed.has(id)) this.changedAt.set(id, 0);
    }
    return out;
  }

  private waitState(jobs: readonly JobRecord[], timeout: number, replayed = new Set<string>()): WaitResponse {
    const summaries = jobs.map(job => this.summary(job, replayed.has(job.job_id)));
    const terminal = jobs.every(job => isTerminalStatus(job.status));
    return { all_terminal: terminal, all_succeeded: jobs.every(job => job.status === 'succeeded'),
      running_job_ids: jobs.filter(job => !isTerminalStatus(job.status)).map(job => job.job_id), jobs: summaries,
      clamped_wait_timeout_sec: timeout };
  }

  private async waitFor(ids: readonly string[], requested: number | undefined, host: HostKind, signal?: AbortSignal,
    replayed = new Set<string>()): Promise<WaitResponse & { batch_id?: string }> {
    const ceiling = HOST_WAIT_CEILINGS_SEC[host];
    const timeout = Math.min(requested ?? ceiling, ceiling);
    const deadline = this.clock.nowMs() + timeout * 1000;
    while (true) {
      const jobs = await this.snapshot(ids, replayed);
      const state = this.waitState(jobs, timeout, replayed);
      if (state.all_terminal || timeout === 0 || signal?.aborted || this.clock.nowMs() >= deadline) return state;
      const remaining = deadline - this.clock.nowMs();
      await this.awaitChange(remaining, signal);
    }
  }

  private awaitChange(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise(resolvePromise => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.waiters.delete(finish);
        signal?.removeEventListener('abort', finish);
        resolvePromise();
      };
      const timer = setTimeout(finish, Math.max(0, ms));
      this.waiters.add(finish);
      signal?.addEventListener('abort', finish, { once: true });
      if (signal?.aborted) finish();
    });
  }

  async wait(raw: WaitRequest, signal?: AbortSignal): Promise<WaitResponse> {
    const req = parse(WaitInputSchema, raw);
    await this.init();
    return this.waitCommon(req, localTrust.host, signal);
  }

  async waitInternal(raw: InternalWaitRequest, signal?: AbortSignal): Promise<WaitResponse> {
    const req = parse(InternalWaitRequestSchema, raw);
    await this.init();
    return this.waitCommon(req, req.trust.host, signal);
  }

  private async waitCommon(req: WaitRequest | InternalWaitRequest, host: HostKind, signal?: AbortSignal): Promise<WaitResponse> {
    const replayed = new Set<string>();
    if (req.cancel) await Promise.all(req.job_ids.map(id => this.cancelOne(id)));
    return fitSummaries(await this.waitFor(req.job_ids, req.wait_timeout_sec, host, signal, replayed));
  }

  async detail(raw: DetailRequest): Promise<DetailResponse> {
    const req = parse(DetailInputSchema, raw);
    return this.request(async () => {
      const job = req.job_id ? await this.ledger.getJob(req.job_id) : req.session_id ? await this.ledger.getJobBySessionId(req.session_id) : undefined;
      if (!job) throw new SadockError('NOT_FOUND', 'Job not found.');
      const sections = new Set(req.sections ?? ['summary', 'prompt', 'final_answer', 'attempts', 'logs', 'modified_files']);
      const response: DetailResponse = { job: this.summary(job), has_more: false };
      if (sections.has('prompt')) response.prompt = job.prompt;
      if (sections.has('final_answer') && job.final_answer !== undefined) response.final_answer = job.final_answer;
      if (sections.has('attempts')) response.attempts = job.attempts;
      if (sections.has('modified_files')) response.modified_files = job.modified_files;
      if (sections.has('logs')) {
        const logs = await this.ledger.readLogs(job.job_id, req.cursor, Math.max(1024, Math.min(64 * 1024, (req.limit ?? 32) * 1024)));
        response.logs = logs.entries;
        if (logs.nextCursor !== undefined) response.next_cursor = logs.nextCursor;
        response.has_more = logs.hasMore;
      }
      for (const limit of [32 * 1024, 16 * 1024, 4 * 1024, 512]) {
        if (byteSize(response) < MAX_STRUCTURED_CONTENT_BYTES) return response;
        if (response.prompt !== undefined) response.prompt = compact(response.prompt, limit);
        if (byteSize(response) < MAX_STRUCTURED_CONTENT_BYTES) return response;
        // The summary also carries the answer. Trim that copy before the requested answer.
        if (response.job.final_answer !== undefined) response.job.final_answer = compact(response.job.final_answer, 512);
        if (byteSize(response) < MAX_STRUCTURED_CONTENT_BYTES) return response;
        if (response.final_answer !== undefined) response.final_answer = compact(response.final_answer, limit);
      }
      if (byteSize(response) >= MAX_STRUCTURED_CONTENT_BYTES) {
        throw new SadockError('INVALID_ARGUMENT', 'Detail response exceeds output limit; request fewer sections.');
      }
      return response;
    });
  }

  async dashboard(raw: DashboardRequest = {}): Promise<DashboardResponse> {
    const req = parse(DashboardInputSchema, raw);
    return this.request(async () => {
      const jobs = await this.ledger.listJobs();
      let selected = req.batch_id ? jobs.filter(job => job.batch_id === req.batch_id) : jobs.slice(-32);
      if (req.job_id !== undefined) {
        const focus = jobs.find(job => job.job_id === req.job_id);
        if (!focus) throw new SadockError('NOT_FOUND', `Unknown job: ${req.job_id}`);
        selected = [focus, ...selected.filter(job => job.job_id !== req.job_id)];
      }
      const payload: DashboardResponse = { dashboard_url: this.info().base_url, resource_uri: DASHBOARD_RESOURCE_URI,
        daemon_version: this.info().version, slots: this.scheduler.getSlotSummary(),
        summary_jobs: selected.map(job => ({ job_id: job.job_id, name: job.name, engine: job.engine === 'mock' ? 'dsh' as const : job.engine,
          model: job.model, status: job.status, attempts_count: job.attempts.length })),
        ...(req.batch_id === undefined ? {} : { batch_id: req.batch_id }),
        ...(req.job_id === undefined ? {} : { focus_job_id: req.job_id }) };
      const minimum = req.job_id === undefined ? 0 : 1;
      while (byteSize(payload) >= MAX_DASHBOARD_PAYLOAD_BYTES && payload.summary_jobs.length > minimum) payload.summary_jobs.pop();
      const first = payload.summary_jobs[0];
      if (first && byteSize(payload) >= MAX_DASHBOARD_PAYLOAD_BYTES) {
        first.name = compact(first.name, 4096);
        first.model = compact(first.model, 4096);
      }
      if (byteSize(payload) >= MAX_DASHBOARD_PAYLOAD_BYTES) throw new SadockError('INTERNAL_ERROR', 'Dashboard summary exceeds size limit.');
      return payload;
    });
  }

  async appThreadDetail(raw: AppThreadDetailRequest): Promise<AppThreadDetailResponse> {
    const req = parse(AppThreadDetailInputSchema, raw);
    return this.request(async () => {
      const focusJob = await this.ledger.getJob(req.job_id);
      if (!focusJob) throw new SadockError('NOT_FOUND', `Unknown job: ${req.job_id}`);
      const session = focusJob.session_id === undefined ? []
        : await this.ledger.listJobsBySession(focusJob.engine, focusJob.session_id);
      const chain = session.length ? session : [focusJob];
      const turnOffset = req.turn_offset ?? 0;
      const maxTurns = req.max_turns ?? 8;
      const selected = chain.slice(turnOffset, turnOffset + maxTurns);
      const turns: ThreadTurnView[] = [];
      for (const [index, job] of selected.entries()) {
        const logs = await this.ledger.readLogs(job.job_id, 0, 256 * 1024);
        const extracted = extractTranscriptSteps(job.engine, logs.entries, job.attempts);
        turns.push(omitUndefined({
          turn_index: turnOffset + index + 1,
          job_id: job.job_id,
          batch_id: job.batch_id,
          name: job.name,
          engine: job.engine === 'mock' ? 'dsh' as const : job.engine,
          provider: job.provider,
          model: job.model,
          channel: job.channel,
          status: job.status,
          session_id: job.session_id,
          parent_job_id: job.parent_job_id,
          cwd: job.cwd,
          permission_mode: job.permission_mode,
          readonly_tier: job.readonly_tier,
          write_paths: [...job.write_paths],
          reasoning_effort: job.reasoning_effort,
          prompt: job.prompt,
          steps: extracted.steps,
          steps_truncated: extracted.truncated || logs.hasMore,
          final_answer: job.final_answer,
          error_code: job.error_code,
          error_message: job.error_message,
          attempts_count: job.attempts.length,
          duration_ms: this.computeJobDurationMs(job),
          created_at: job.created_at,
          started_at: job.started_at,
          ended_at: job.ended_at,
          usage: job.usage,
          modified_files: [...job.modified_files],
        }));
      }
      const response: AppThreadDetailResponse = {
        focus_job_id: focusJob.job_id,
        engine: focusJob.engine === 'mock' ? 'dsh' : focusJob.engine,
        ...(focusJob.session_id === undefined ? {} : { session_id: focusJob.session_id }),
        total_turns: chain.length,
        turn_offset: turnOffset,
        has_more_turns: turnOffset + selected.length < chain.length,
        turns,
      };
      return fitThreadDetailPayload(response);
    });
  }

  async appSnapshot(raw: AppSnapshotRequest = {}): Promise<AppSnapshot> {
    const req = parse(AppSnapshotInputSchema, raw);
    return this.request(async () => {
      const jobs = await this.ledger.listJobs();
      const include = jobs.filter(job => req.since_version === undefined || (this.changedAt.get(job.job_id) ?? 0) > req.since_version);
      const channels = new Set([...this.scheduler.listKnownChannels(), ...this.breaker.listChannels()]);
      const channelViews = [...channels].map(channel => {
        const counts = this.scheduler.getChannelCounts(channel), snapshot = this.breaker.getSnapshot(channel);
        return { channel, state: snapshot.state, active: counts.active, queued: counts.queued,
          max_concurrent: counts.max_concurrent, recent_hard_errors: snapshot.recent_hard_errors };
      });
      const tokens = jobs.reduce<TokenUsageSummary>((sum, job) => addUsage(sum, job.usage), {});
      return { snapshot_version: this.version, generated_at: this.clock.nowIso(), daemon: this.info(),
        slots: this.scheduler.getSlotSummary(), channels: channelViews, jobs: include.map(job => this.summary(job)),
        totals: { total_jobs: jobs.length, succeeded: jobs.filter(j => j.status === 'succeeded').length,
          failed: jobs.filter(j => j.status === 'failed').length, cancelled: jobs.filter(j => j.status === 'cancelled').length,
          running: jobs.filter(j => j.status === 'running' || j.status === 'verifying_manifest').length }, tokens };
    });
  }

  async appJobLogs(raw: AppJobLogsRequest): Promise<AppJobLogsResponse> {
    const req = parse(AppJobLogsInputSchema, raw);
    return this.request(async () => {
      const job = await this.ledger.getJob(req.job_id);
      if (!job) throw new SadockError('NOT_FOUND', `Unknown job: ${req.job_id}`);
      const logs = await this.ledger.readLogs(job.job_id, req.cursor, req.limit_bytes ?? 64 * 1024);
      return { job_id: job.job_id, entries: logs.entries, ...(logs.nextCursor === undefined ? {} : { next_cursor: logs.nextCursor }),
        has_more: logs.hasMore, modified_files: job.modified_files, attempts: job.attempts };
    });
  }

  async appJobAction(raw: AppJobActionRequest): Promise<AppJobActionResponse> {
    const req = parse(AppJobActionInputSchema, raw);
    await this.init();
    if (req.action === 'cancel') {
      await this.cancelOne(req.target_id!);
      return { ok: true, action: req.action, affected_ids: [req.target_id!], message: 'Cancellation recorded.' };
    }
    if (req.action === 'cancel_all') {
      const ids = [...this.jobs.values()].filter(job => !isTerminalStatus(job.status)).map(job => job.job_id);
      await Promise.all(ids.map(id => this.cancelOne(id)));
      return { ok: true, action: req.action, affected_ids: ids, message: 'Cancellation recorded for all active jobs.' };
    }
    if (req.action === 'reset_breaker') {
      const channel = req.target_id!;
      await this.request(async () => {
        this.breaker.reset(channel);
        await this.thawChannel(channel);
        this.notify(undefined, 'breaker_reset');
      });
      return { ok: true, action: req.action, affected_ids: [channel], message: 'Circuit breaker reset.' };
    }
    const id = req.target_id!;
    return this.request(async () => {
      const job = await this.ledger.getJob(id);
      if (!job) throw new SadockError('NOT_FOUND', `Unknown job: ${id}`);
      if (job.status !== 'failed') throw new SadockError('INVALID_ARGUMENT', 'Only failed jobs can be retried manually.');
      if (job.cancel_tombstone) throw new SadockError('INVALID_ARGUMENT', 'Cancelled tombstoned jobs cannot be retried.');
      this.assertWriteSet(job, job.job_id);
      const next = await this.ledger.casJob(id, job.state_version, { to: 'queued', trigger: 'manual_retry', patch: {
        error_code: undefined, error_message: undefined, ended_at: undefined, active_fingerprint: undefined,
        updated_at: this.clock.nowIso(),
      } as JobCasPatch });
      if (!next) throw new SadockError('DAEMON_UNAVAILABLE', 'Job changed while retry was requested.');
      this.remember(next); this.pending.add(id); await this.pump();
      return { ok: true, action: req.action, affected_ids: [id], message: 'Job queued for manual retry.' };
    });
  }

  async appGetConfig(): Promise<AppConfigView> {
    return this.request(() => this.options.configStore.toUiView(this.config, this.probes()));
  }

  async appSaveConfig(raw: AppSaveConfigRequest): Promise<AppSaveConfigResponse> {
    const req = parse(AppSaveConfigInputSchema, raw);
    return this.request(async () => {
      // The schema is strict; independently check binary-key attempts before the store sees them.
      parseUiSafeConfigPatch(req.patch);
      const saved = await this.options.configStore.saveUiPatch(req.config_version, req.patch);
      this.configure(saved.config);
      for (const [kind, info] of await this.discover(false, true)) this.discovery.set(kind, info);
      await this.pump();
      this.notify(undefined, 'config_saved');
      return { config: this.options.configStore.toUiView(saved.config, this.probes()).config,
        ...(saved.backupPath === undefined ? {} : { backup_path: saved.backupPath }) };
    });
  }

  async appProbeEngines(raw: AppProbeEnginesRequest = {}): Promise<AppProbeEnginesResponse> {
    const req = parse(AppProbeEnginesInputSchema, raw);
    await this.init();
    const probed = await this.discover(req.force_refresh ?? false, false, req);
    return this.request(() => {
      for (const [kind, info] of probed) this.discovery.set(kind, info);
      this.notify(undefined, 'engines_probed');
      return { engines: this.probes() };
    });
  }

  private wakeCooldowns(): void {
    for (const channel of this.breaker.listChannels()) {
      const snapshot = this.breaker.getSnapshot(channel);
      if (snapshot.state !== 'open' || snapshot.cooldown_until_ms === undefined) continue;
      const bucket = this.channelBucket(channel);
      const waiting = [...this.pending].map(id => this.jobs.get(id)).find(job => job !== undefined &&
        this.channelBucket(job.channel) === bucket && job.status === 'frozen_by_breaker');
      if (!waiting) continue;
      this.arm(waiting, Math.max(0, snapshot.cooldown_until_ms - this.clock.nowMs()), async () => {
        if (this.breaker.getState(channel) !== 'open') { await this.thawChannel(channel); return; }
        // Poking scheduler admission is what lets the breaker enter half-open when its
        // implementation advances cooldown in tryAcquireExecution/getState.
        const probe = [...this.pending].map(id => this.jobs.get(id)).find(job => job !== undefined &&
          this.channelBucket(job.channel) === bucket && job.status === 'frozen_by_breaker');
        if (!probe) return;
        this.breaker.canAdmitNewDispatch(channel);
        if (this.breaker.getState(channel) === 'half_open') await this.thawChannel(channel);
        else this.wakeCooldowns();
      });
    }
  }

  async shutdown(): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.shutdownPromise = (async () => {
      await this.init();
      this.closing = true;
      this.clearStaggerTimer();
      for (const set of this.timers.values()) for (const timer of set) timer.cancel();
      this.timers.clear();
      for (const timer of this.adoptedPolls.values()) timer.cancel();
      this.adoptedPolls.clear();
      const running = [...this.active.entries()];
      for (const [, execution] of running) if (execution.handle) {
        try { await (execution.stopping ??= execution.handle.stop('daemon shutdown')); } catch { /* Ledger remains recoverable. */ }
      }
      for (const [id] of running) {
        const job = await this.ledger.getJob(id);
        if (job && !isTerminalStatus(job.status)) this.scheduler.releaseActive(id);
      }
      await this.serial(async () => { await this.ledger.pruneExpired(this.config.ledger_retention_days); });
    })();
    return this.shutdownPromise;
  }
}
