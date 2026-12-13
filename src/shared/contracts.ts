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
  BatchRecord,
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
  InternalWaitRequest,
  JobLogEntry,
  JobRecord,
  JobStatus,
  ListModelsRequest,
  ListModelsResponse,
  ProcessFingerprint,
  SadockConfig,
  UiSafeConfigPatch,
  ValidateRequest,
  ValidateResponse,
  WaitRequest,
  WaitResponse,
} from './types.js';

export const DAEMON_ROUTES = {
  HEALTHZ: '/healthz',
  AUTH_EXCHANGE: '/auth/exchange',
  MODELS: '/api/v1/models',
  VALIDATE: '/api/v1/validate',
  DISPATCH: '/api/v1/dispatch',
  WAIT: '/api/v1/wait',
  DETAIL: '/api/v1/detail',
  DASHBOARD: '/api/v1/dashboard',
  APP_SNAPSHOT: '/api/v1/app/snapshot',
  APP_JOB_LOGS: '/api/v1/app/job-logs',
  APP_JOB_ACTION: '/api/v1/app/job-action',
  APP_CONFIG: '/api/v1/app/config',
  APP_PROBE_ENGINES: '/api/v1/app/probe-engines',
  SSE_TICKET: '/api/v1/sse/ticket',
  SSE_EVENTS: '/api/v1/sse/events',
  SHUTDOWN: '/api/v1/shutdown',
} as const;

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
