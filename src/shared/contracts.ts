import type { HostKind } from './constants.js';
import type { SadockErrorCode } from './errors.js';
import type { TransitionTrigger } from './state-machine.js';
import type {
  AppConfigView,
  AppJobActionRequest,
  AppJobActionResponse,
  AppJobLogsRequest,
  AppJobLogsResponse,
  AppProbeEnginesRequest,
  AppProbeEnginesResponse,
  AppSaveConfigRequest,
  AppSaveConfigResponse,
  AppSnapshot,
  AppSnapshotRequest,
  AppThreadDetailRequest,
  AppThreadDetailResponse,
  AttemptLogPaths,
  BatchRecord,
  BreakerState,
  BridgeTrustContext,
  ChannelRule,
  CompletionManifestSpec,
  DaemonInfo,
  DashboardRequest,
  DashboardResponse,
  DetailRequest,
  DetailResponse,
  DispatchRequest,
  DispatchResponse,
  EngineKind,
  EngineProbeInfo,
  InternalDispatchRequest,
  InternalDispatchTaskInput,
  InternalEngineKind,
  InternalWaitRequest,
  JobLogEntry,
  JobRecord,
  JobStatus,
  ListModelsRequest,
  ListModelsResponse,
  PermissionMode,
  ProcessFingerprint,
  ReadonlyTier,
  SadockConfig,
  SideEffectEvidence,
  SlotSummary,
  TokenUsageSummary,
  UiSafeConfigPatch,
  ValidateRequest,
  ValidateResponse,
  WaitRequest,
  WaitResponse,
} from './types.js';

export const DAEMON_ROUTES = {
  ROOT: '/',
  HEALTHZ: '/healthz',
  AUTH_EXCHANGE: '/auth/exchange',
  AUTH_LAUNCH_CODE: '/api/v1/auth/launch-code',
  MODELS: '/api/v1/models',
  VALIDATE: '/api/v1/validate',
  DISPATCH: '/api/v1/dispatch',
  INTERNAL_DISPATCH: '/api/v1/internal/dispatch',
  WAIT: '/api/v1/wait',
  INTERNAL_WAIT: '/api/v1/internal/wait',
  DETAIL: '/api/v1/detail',
  DASHBOARD: '/api/v1/dashboard',
  APP_SNAPSHOT: '/api/v1/app/snapshot',
  APP_JOB_LOGS: '/api/v1/app/job-logs',
  APP_THREAD_DETAIL: '/api/v1/app/thread-detail',
  APP_JOB_ACTION: '/api/v1/app/job-action',
  APP_CONFIG: '/api/v1/app/config',
  APP_PROBE_ENGINES: '/api/v1/app/probe-engines',
  BRIDGE_LEASE: '/api/v1/internal/bridge-lease',
  SSE_TICKET: '/api/v1/sse/ticket',
  SSE_EVENTS: '/api/v1/sse/events',
  SHUTDOWN: '/api/v1/shutdown',
} as const;

export interface OrchestratorChangeEvent {
  readonly snapshot_version: number;
  readonly reason: string;
  readonly job_id?: string | undefined;
  readonly changed_at: string;
}

export interface BridgeLeaseRequest {
  readonly bridge_id: string;
  readonly host: HostKind;
  readonly pid: number;
}

export interface BridgeLeaseResponse {
  readonly bridge_id: string;
  readonly expires_at_ms: number;
}

export interface LaunchCodeMintResponse {
  readonly code: string;
  readonly expires_at_ms: number;
  readonly url: string;
}

export interface SseTicketResponse {
  readonly ticket: string;
  readonly expires_at_ms: number;
}

export interface IdempotencyLookupResult {
  state: 'new' | 'existing_match' | 'existing_conflict';
  existingJob?: JobRecord;
}

export interface BatchAdmissionResult {
  /** Resulting jobs in request order; matching idempotency keys refer to original records. */
  jobs: JobRecord[];
  replayed_job_ids: string[];
}

export interface ReconciliationResult {
  adopted_job_ids: string[];
  orphaned_job_ids: string[];
}

export interface IConfigStore {
  readonly configPath: string;
  load(): Promise<SadockConfig>;
  /** Applies a UI-safe patch with optimistic version locking; explicitly rejects engines_bin. */
  saveUiPatch(expectedVersion: number, rawPatch: unknown): Promise<{ config: SadockConfig; backupPath: string }>;
  /** CLI-only binary override path setter (never exposed over HTTP/app_save_config). */
  setEngineBin(engine: 'dsh' | 'codex', binaryPath: string | null): Promise<SadockConfig>;
  toUiView(config: SadockConfig, engines: EngineProbeInfo[]): AppConfigView;
}

export type JobCasPatch = Partial<Omit<
  JobRecord,
  'job_id' | 'batch_id' | 'idempotency_key' | 'request_fingerprint' | 'status' | 'state_version' | 'cancel_tombstone'
>>;

export interface JobCasTransition {
  to: JobStatus;
  trigger?: TransitionTrigger | undefined;
  patch?: JobCasPatch | undefined;
}

export interface ILedgerStore {
  readonly ledgerDir: string;
  init(): Promise<void>;
  lookupIdempotency(idempotencyKey: string, requestFingerprint: string): Promise<IdempotencyLookupResult>;
  /**
   * Atomically checks every idempotency key/fingerprint and admits the batch. Any fingerprint
   * mismatch rejects the whole operation with IDEMPOTENCY_CONFLICT; no partial batch is stored.
   */
  admitBatch(batch: BatchRecord, jobs: readonly JobRecord[]): Promise<BatchAdmissionResult>;
  /** Applies the transition only at expectedStateVersion; undefined signals a stale version or missing job. */
  casJob(
    jobId: string,
    expectedStateVersion: number,
    transition: JobCasTransition,
  ): Promise<JobRecord | undefined>;
  /** Irreversibly installs the cancel tombstone through the same serialized mutation path. */
  markCancelTombstone(jobId: string): Promise<JobRecord | undefined>;
  /** Reconciles all non-terminal jobs: true means the persisted process fingerprint is alive and matches. */
  reconcileNonTerminalJobs(
    probe: (fingerprint: ProcessFingerprint) => Promise<boolean>,
  ): Promise<ReconciliationResult>;
  getJob(jobId: string): Promise<JobRecord | undefined>;
  getJobByIdempotencyKey(idempotencyKey: string): Promise<JobRecord | undefined>;
  getJobBySessionId(sessionId: string): Promise<JobRecord | undefined>;
  listJobsBySession(engine: InternalEngineKind, sessionId: string): Promise<JobRecord[]>;
  listJobs(): Promise<JobRecord[]>;
  saveBatch(batch: BatchRecord): Promise<void>;
  getBatch(batchId: string): Promise<BatchRecord | undefined>;
  appendLog(jobId: string, entry: Omit<JobLogEntry, 'seq'>): Promise<JobLogEntry>;
  readLogs(
    jobId: string,
    cursor?: number,
    limitBytes?: number,
  ): Promise<{ entries: JobLogEntry[]; nextCursor?: number; hasMore: boolean }>;
  pruneExpired(retentionDays: number, now?: Date): Promise<number>;
}

export interface IDaemonClient {
  getDaemonInfo(): Promise<DaemonInfo>;
  listModels(req?: ListModelsRequest): Promise<ListModelsResponse>;
  validate(req: ValidateRequest): Promise<ValidateResponse>;
  /** Public MCP dispatch request; recursion and host trust are not accepted here. */
  dispatch(req: DispatchRequest, signal?: AbortSignal): Promise<DispatchResponse>;
  /** Private bridge-to-daemon dispatch request with trusted environment context. */
  dispatchInternal(req: InternalDispatchRequest, signal?: AbortSignal): Promise<DispatchResponse>;
  wait(req: WaitRequest, signal?: AbortSignal): Promise<WaitResponse>;
  waitInternal(req: InternalWaitRequest, signal?: AbortSignal): Promise<WaitResponse>;
  detail(req: DetailRequest): Promise<DetailResponse>;
  dashboard(req?: DashboardRequest): Promise<DashboardResponse>;
  appSnapshot(req?: AppSnapshotRequest): Promise<AppSnapshot>;
  appJobLogs(req: AppJobLogsRequest): Promise<AppJobLogsResponse>;
  appThreadDetail(req: AppThreadDetailRequest): Promise<AppThreadDetailResponse>;
  appJobAction(req: AppJobActionRequest): Promise<AppJobActionResponse>;
  appGetConfig(): Promise<AppConfigView>;
  appSaveConfig(req: AppSaveConfigRequest): Promise<AppSaveConfigResponse>;
  appProbeEngines(req?: AppProbeEnginesRequest): Promise<AppProbeEnginesResponse>;
}

export interface DaemonStartOptions {
  homeDir?: string;
  preferredPort?: number;
  idleShutdownMs?: number;
  /** Optional custom engine probes/runners injected for tests or later milestones. */
  engines?: EngineKind[];
}

export interface RunningDaemonHandle {
  readonly info: DaemonInfo;
  readonly token: string;
  shutdown(): Promise<void>;
}

export type SafePatchShape = UiSafeConfigPatch;

export interface TimerHandle {
  cancel(): void;
}

export interface IClock {
  nowMs(): number;
  nowIso(): string;
  setTimer(delayMs: number, callback: () => void): TimerHandle;
}

export type ProcessLivenessProbe = (fingerprint: ProcessFingerprint) => Promise<boolean>;

export type RequestFingerprintFn = (task: InternalDispatchTaskInput) => string;

export interface EngineAttemptContext {
  readonly jobId: string;
  readonly batchId: string;
  readonly attempt: number;
  readonly engine: InternalEngineKind;
  readonly model: string;
  readonly provider?: string | undefined;
  readonly channel: string;
  readonly prompt: string;
  readonly cwd: string;
  readonly permissionMode: PermissionMode;
  readonly readonlyTier: ReadonlyTier;
  readonly sessionId?: string | undefined;
  readonly reasoningEffort?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly streamIdleTimeoutMs?: number | undefined;
  readonly writePaths: readonly string[];
  readonly logPaths: AttemptLogPaths;
  readonly env: Readonly<Record<string, string>>;
  readonly engineBinOverride?: string | undefined;
  readonly strictHardSandbox: boolean;
  readonly metadata?: Readonly<Record<string, unknown>> | undefined;
  readonly onLog?: ((entry: Omit<JobLogEntry, 'seq'>) => void) | undefined;
}

export interface EngineAttemptOutcome {
  readonly ok: boolean;
  readonly error_code?: SadockErrorCode | undefined;
  readonly error_message?: string | undefined;
  readonly engine_code?: string | undefined;
  readonly overload_exhausted_reason?: string | undefined;
  readonly session_id?: string | undefined;
  readonly final_answer?: string | undefined;
  readonly modified_files: readonly string[];
  readonly usage?: TokenUsageSummary | undefined;
  readonly progress_made: boolean;
  readonly side_effect_evidence: SideEffectEvidence;
}

export interface RunningAttemptHandle {
  readonly fingerprint: ProcessFingerprint;
  readonly logPaths: AttemptLogPaths;
  readonly result: Promise<EngineAttemptOutcome>;
  stop(reason?: string): Promise<void>;
}

export interface DiscoveredModelDescriptor {
  readonly engine: EngineKind;
  readonly provider?: string | undefined;
  readonly model: string;
  readonly display_name: string;
  readonly channel: string;
  readonly max_effort: string;
  readonly readonly_tier: ReadonlyTier;
  readonly quota?: string | undefined;
}

export interface EngineModelCatalog {
  readonly models: readonly DiscoveredModelDescriptor[];
  readonly non_allowlisted_models?: readonly DiscoveredModelDescriptor[];
  readonly non_allowlisted_summary: readonly string[];
}

export interface EngineProbeOptions {
  readonly forceRefresh?: boolean;
  readonly binOverride?: string | undefined;
  readonly verifySandbox?: boolean;
  readonly codexModel?: string | undefined;
}

export interface IEngineDriver {
  readonly engine: InternalEngineKind;
  probe(options?: EngineProbeOptions): Promise<EngineProbeInfo>;
  listModels(options?: { forceRefresh?: boolean; binOverride?: string | undefined }): Promise<EngineModelCatalog>;
  spawnAttempt(ctx: EngineAttemptContext): Promise<RunningAttemptHandle>;
}

export interface SlotAcquisition {
  readonly jobId: string;
  readonly channel: string;
}

export interface ISlotScheduler {
  configure(globalMaxConcurrent: number, channels: Readonly<Record<string, ChannelRule>>): void;
  resolveChannelCap(channel: string): number;
  enqueue(jobId: string, channel: string): void;
  removeQueued(jobId: string): boolean;
  drainEligible(canAcquire?: (jobId: string, channel: string) => boolean): SlotAcquisition[];
  adoptActive(jobId: string, channel: string): void;
  releaseActive(jobId: string): boolean;
  isActive(jobId: string): boolean;
  isQueued(jobId: string): boolean;
  getSlotSummary(): SlotSummary;
  getChannelCounts(channel: string): { active: number; queued: number; max_concurrent: number };
  listKnownChannels(): string[];
}

export interface ChannelBreakerSnapshot {
  readonly channel: string;
  readonly state: BreakerState;
  readonly recent_hard_errors: number;
  readonly cooldown_until_ms?: number | undefined;
  readonly active_probe_job_id?: string | undefined;
}

export interface BreakerTripResult {
  readonly state: BreakerState;
  readonly newly_opened: boolean;
}

export interface IChannelCircuitBreaker {
  configure(channels: Readonly<Record<string, ChannelRule>>): void;
  getState(channel: string): BreakerState;
  getSnapshot(channel: string): ChannelBreakerSnapshot;
  listChannels(): string[];
  canAdmitNewDispatch(channel: string): boolean;
  tryAcquireExecution(channel: string, jobId: string): boolean;
  recordBreakerFailure(channel: string, jobId: string, code: SadockErrorCode): BreakerTripResult;
  recordSuccess(channel: string, jobId: string): BreakerState;
  releaseProbeOnNonBreakerExit(channel: string, jobId: string): BreakerState;
  reset(channel: string): void;
}

export interface ResolvedRecursionContext {
  readonly host: HostKind;
  readonly effective_depth: number;
  readonly parent_job_id?: string | undefined;
}

export interface IAntiRecursionGuard {
  assertDispatchAllowed(
    trust: BridgeTrustContext | undefined,
    maxNestingDepth: number,
    lookupOwnedJobDepth: (jobId: string) => number | undefined,
  ): ResolvedRecursionContext;
  issueChildEnv(jobId: string, jobNestingDepth: number): {
    capabilityToken: string;
    env: Record<string, string>;
  };
  revokeJobTokens(jobId: string): void;
}

export interface ManifestVerificationResult {
  readonly verified: boolean;
  readonly reason?: string | undefined;
  readonly verified_files: string[];
}

export interface IManifestVerifier {
  watchForCompletion(
    spec: CompletionManifestSpec,
    onCompletedDetected: () => void,
  ): TimerHandle;
  verifyPostExit(spec: CompletionManifestSpec, cwd: string): Promise<ManifestVerificationResult>;
}
