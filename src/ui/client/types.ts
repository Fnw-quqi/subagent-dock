import type { SadockErrorCode } from '../../shared/errors.js';
import type {
  AppConfigView,
  AppJobActionRequest,
  AppJobActionResponse,
  AppJobActionType,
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
  BreakerState,
  ChannelHealthView,
  ChannelRule,
  CodexTransportMode,
  DaemonInfo,
  EngineKind,
  EngineProbeInfo,
  JobAttemptRecord,
  JobLogEntry,
  JobStatus,
  JobSummaryView,
  ModelAllowlistEntry,
  PermissionMode,
  ReadonlyTier,
  RetryClass,
  SideEffectEvidence,
  SlotSummary,
  TokenUsageSummary,
  ThreadTurnView,
  TranscriptStep,
  TranscriptStepKind,
  TranscriptStepStatus,
  UiBeamPalette,
  UiLanguage,
  UiPreferences,
  UiPreferencesPatch,
  UiSafeConfig,
  UiSafeConfigPatch,
  UiThemePreference,
} from '../../shared/types.js';

export type {
  AppConfigView,
  AppJobActionRequest,
  AppJobActionResponse,
  AppJobActionType,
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
  BreakerState,
  ChannelHealthView,
  ChannelRule,
  CodexTransportMode,
  DaemonInfo,
  EngineKind,
  EngineProbeInfo,
  JobAttemptRecord,
  JobLogEntry,
  JobStatus,
  JobSummaryView,
  ModelAllowlistEntry,
  PermissionMode,
  ReadonlyTier,
  RetryClass,
  SadockErrorCode,
  SideEffectEvidence,
  SlotSummary,
  TokenUsageSummary,
  ThreadTurnView,
  TranscriptStep,
  TranscriptStepKind,
  TranscriptStepStatus,
  UiBeamPalette,
  UiLanguage,
  UiPreferences,
  UiPreferencesPatch,
  UiSafeConfig,
  UiSafeConfigPatch,
  UiThemePreference,
};

export const UI_POLL_ACTIVE_MS = 1_500;
export const UI_POLL_IDLE_MS = 5_000;
export const UI_MAX_LOG_ENTRIES = 512;
export const UI_DEFAULT_LOG_LIMIT_BYTES = 32_768;
export const UI_DAEMON_TOKEN_HEADER = 'x-sadock-token';
export const UI_AUTOSAVE_DEBOUNCE_MS = 350;
// Dual-round Codex sandbox conformance probes allow 120s per round; keep a 5-minute client ceiling.
export const UI_SANDBOX_PROBE_TIMEOUT_MS = 300_000;

export const ALL_JOB_STATUSES: readonly JobStatus[] = [
  'queued',
  'running',
  'backoff_r',
  'auto_resume_a',
  'retry_b',
  'verifying_manifest',
  'frozen_by_breaker',
  'succeeded',
  'failed',
  'cancelled',
] as const;

export const ALL_BEAM_PALETTES: readonly UiBeamPalette[] = [
  'gemini',
  'aurora',
  'vivid',
  'neon',
  'theme',
  'amber',
] as const;

const TERMINAL_SET: ReadonlySet<JobStatus> = new Set<JobStatus>([
  'succeeded',
  'failed',
  'cancelled',
]);

export function isJobTerminal(status: JobStatus): boolean {
  return TERMINAL_SET.has(status);
}

export function isWaitingRetryStatus(status: JobStatus): boolean {
  return (
    status === 'backoff_r' ||
    status === 'auto_resume_a' ||
    status === 'retry_b' ||
    status === 'verifying_manifest' ||
    status === 'frozen_by_breaker'
  );
}

export type TransportMode = 'agy-mcp' | 'web';
export type TransportAuthState = 'authenticated' | 'needs_code' | 'exchanging';
export type TransportConnectionState =
  | 'connecting'
  | 'live_sse'
  | 'polling'
  | 'daemon_stopped'
  | 'disconnected';

export type LiveStreamEvent =
  | { readonly type: 'snapshot'; readonly snapshot: AppSnapshot }
  | {
      readonly type: 'state_change';
      readonly snapshot_version: number;
      readonly reason: string;
      readonly job_id?: string | undefined;
    }
  | { readonly type: 'daemon_stopping'; readonly reason: string }
  | {
      readonly type: 'connection_change';
      readonly state: TransportConnectionState;
      readonly authState: TransportAuthState;
    };

export interface TransportErrorShape {
  readonly code: string;
  readonly message: string;
  readonly status?: number | undefined;
  readonly details?: unknown;
}

export interface IDashboardTransport {
  readonly mode: TransportMode;
  getAuthState(): TransportAuthState;
  getConnectionState(): TransportConnectionState;
  connect(): Promise<void>;
  dispose(): void;
  submitLaunchCode(code: string): Promise<void>;
  fetchSnapshot(sinceVersion?: number): Promise<AppSnapshot>;
  fetchJobLogs(req: AppJobLogsRequest): Promise<AppJobLogsResponse>;
  fetchThreadDetail(req: AppThreadDetailRequest): Promise<AppThreadDetailResponse>;
  performJobAction(req: AppJobActionRequest): Promise<AppJobActionResponse>;
  fetchConfig(): Promise<AppConfigView>;
  saveConfig(req: AppSaveConfigRequest): Promise<AppSaveConfigResponse>;
  probeEngines(req?: AppProbeEnginesRequest): Promise<AppProbeEnginesResponse>;
  subscribeLiveEvents(listener: (event: LiveStreamEvent) => void): () => void;
  openWorkspaceFile?(filePath: string): Promise<boolean>;
  canAttachHostContext?(): boolean;
  attachHostContext?(input: { readonly label: string; readonly text: string }): Promise<boolean>;
}

export type ActiveDashboardTab = 'overview' | 'jobs' | 'channels' | 'settings';
export type DashboardTab = ActiveDashboardTab | 'monitor';
export type ThemePreference = UiThemePreference;
export type OverviewTimeWindow = 'today' | '24h' | '7d' | 'all';
export type OverviewHeatmapMetric = 'jobs' | 'tokens' | 'duration';
export type SettingsSubTab = 'general' | 'allowlist' | 'channels' | 'resilience';
export type InspectorSubTab = 'transcript' | 'output' | 'logs' | 'attempts' | 'files';
export type DashboardLayoutMode = 'auto' | 'companion' | 'full';
export type AutoSaveStatus = 'idle' | 'saving' | 'saved' | 'error';

export type JobFilterStatus =
  | 'all'
  | 'active'
  | 'waiting'
  | 'succeeded'
  | 'failed'
  | 'cancelled';

export interface InspectorState {
  readonly jobId: string | null;
  readonly entries: readonly JobLogEntry[];
  readonly nextCursor?: number | undefined;
  readonly hasMore: boolean;
  readonly modifiedFiles: readonly string[];
  readonly attempts: readonly JobAttemptRecord[];
  readonly loading: boolean;
  readonly error: string | null;
}

export interface ThreadDetailState {
  readonly jobId: string | null;
  readonly data: AppThreadDetailResponse | null;
  readonly loading: boolean;
  readonly error: string | null;
}

export interface SettingsConflictState {
  readonly serverConfig: UiSafeConfig;
  readonly message: string;
}

export interface ActionFeedbackState {
  readonly ok: boolean;
  readonly message: string;
}

export interface DashboardState {
  readonly mode: TransportMode;
  readonly authState: TransportAuthState;
  readonly authError: string | null;
  readonly connectionState: TransportConnectionState;
  readonly daemonStopReason: string | null;
  readonly activeTab: ActiveDashboardTab;
  readonly language: UiLanguage;
  readonly theme: ThemePreference;
  readonly beamEnabled: boolean;
  readonly beamPalette: UiBeamPalette;
  readonly beamSpeed: number;
  readonly timeWindow: OverviewTimeWindow;
  readonly heatmapMetric: OverviewHeatmapMetric;
  readonly snapshot: AppSnapshot | null;
  readonly lastError: string | null;
  readonly searchQuery: string;
  readonly statusFilter: JobFilterStatus;
  readonly engineFilter: 'all' | EngineKind;
  readonly channelFilter: string;
  readonly batchFilter: string;
  readonly actionInFlight: string | null;
  readonly actionFeedback: ActionFeedbackState | null;
  readonly inspector: InspectorState;
  readonly inspectorTab: InspectorSubTab;
  readonly layoutMode: DashboardLayoutMode;
  readonly threadDetail: ThreadDetailState;
  readonly configView: AppConfigView | null;
  readonly configDraft: UiSafeConfig | null;
  readonly configDirty: boolean;
  readonly configSaving: boolean;
  readonly autoSaveStatus: AutoSaveStatus;
  readonly probingEngines: boolean;
  readonly verifyingSandbox: boolean;
  readonly configConflict: SettingsConflictState | null;
  readonly settingsTab: SettingsSubTab;
  readonly settingsSearch: string;
}

export interface IDashboardStore {
  getState(): DashboardState;
  subscribe(listener: (state: DashboardState) => void): () => void;
  start(): Promise<void>;
  stop(): void;
  setTab(tab: DashboardTab): void;
  setLanguage(lang: UiLanguage): void;
  setTheme(theme: ThemePreference): void;
  setTimeWindow(window: OverviewTimeWindow): void;
  setHeatmapMetric(metric: OverviewHeatmapMetric): void;
  setSearchQuery(query: string): void;
  setStatusFilter(filter: JobFilterStatus): void;
  setEngineFilter(filter: 'all' | EngineKind): void;
  setChannelFilter(channel: string): void;
  setBatchFilter(batchId: string): void;
  setSettingsTab(tab: SettingsSubTab): void;
  setSettingsSearch(query: string): void;
  setInspectorTab(tab: InspectorSubTab): void;
  setLayoutMode(mode: DashboardLayoutMode): void;
  submitLaunchCode(code: string): Promise<boolean>;
  refreshSnapshotNow(): Promise<void>;
  selectJob(jobId: string | null): Promise<void>;
  loadMoreJobLogs(): Promise<void>;
  refreshInspectorLogs(): Promise<void>;
  refreshThreadDetail(): Promise<void>;
  runJobAction(action: AppJobActionType, targetId?: string): Promise<boolean>;
  loadConfig(): Promise<void>;
  updateConfigDraft(mutator: (draft: UiSafeConfig) => UiSafeConfig): void;
  patchConfigImmediate(mutator: (draft: UiSafeConfig) => UiSafeConfig, debounceMs?: number): void;
  resetConfigDraft(): void;
  saveConfigDraft(): Promise<boolean>;
  resolveConfigConflictReload(): Promise<void>;
  probeEnginesNow(req?: AppProbeEnginesRequest): Promise<void>;
  verifyCodexSandbox(codexModel?: string): Promise<boolean>;
  openModifiedFile(filePath: string): Promise<boolean>;
  canAttachHostContext(): boolean;
  attachToHostContext(label: string, text: string): Promise<boolean>;
  getInFlightSnapshotCount(): number;
}

export type TranslateFn = (
  key: string,
  params?: Readonly<Record<string, string | number>>,
) => string;
