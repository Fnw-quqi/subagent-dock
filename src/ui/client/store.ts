import {
  ALL_BEAM_PALETTES,
  UI_AUTOSAVE_DEBOUNCE_MS,
  UI_DEFAULT_LOG_LIMIT_BYTES,
  UI_MAX_LOG_ENTRIES,
  UI_POLL_ACTIVE_MS,
  UI_POLL_IDLE_MS,
  type ActiveDashboardTab,
  type AppConfigView,
  type AppJobActionType,
  type AppProbeEnginesRequest,
  type AppSnapshot,
  type AppThreadDetailResponse,
  type DashboardLayoutMode,
  type DashboardState,
  type DashboardTab,
  type EngineKind,
  type IDashboardStore,
  type IDashboardTransport,
  type InspectorState,
  type InspectorSubTab,
  type JobFilterStatus,
  type JobLogEntry,
  type JobSummaryView,
  type LiveStreamEvent,
  type OverviewHeatmapMetric,
  type OverviewTimeWindow,
  type SettingsConflictState,
  type SettingsSubTab,
  type ThemePreference,
  type ThreadTurnView,
  type UiBeamPalette,
  type UiLanguage,
  type UiPreferences,
  type UiSafeConfig,
  type UiSafeConfigPatch,
} from './types.js';
import { DashboardTransportError } from './transport.js';

export interface DashboardStoreOptions {
  readonly setTimeout?: (callback: () => void, delay: number) => ReturnType<typeof globalThis.setTimeout>;
  readonly clearTimeout?: (timer: ReturnType<typeof globalThis.setTimeout>) => void;
  readonly initialLanguage?: UiLanguage;
  readonly initialTheme?: ThemePreference;
}

const DEFAULT_UI: UiPreferences = {
  theme: 'system',
  beam_enabled: true,
  beam_palette: 'gemini',
  beam_speed: 1,
};

const emptyInspector = (): InspectorState => ({
  jobId: null,
  entries: [],
  hasMore: false,
  modifiedFiles: [],
  attempts: [],
  loading: false,
  error: null,
});

const emptyThreadDetail = (): DashboardState['threadDetail'] => ({
  jobId: null,
  data: null,
  loading: false,
  error: null,
});

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function normalizeTab(tab: DashboardTab): ActiveDashboardTab {
  return tab === 'monitor' ? 'overview' : tab;
}

function normalizeUiPrefs(raw: Partial<UiPreferences> | undefined): UiPreferences {
  const theme: ThemePreference =
    raw?.theme === 'light' || raw?.theme === 'dark' || raw?.theme === 'system'
      ? raw.theme
      : DEFAULT_UI.theme;
  const beamEnabled = typeof raw?.beam_enabled === 'boolean' ? raw.beam_enabled : DEFAULT_UI.beam_enabled;
  const beamPalette: UiBeamPalette =
    raw?.beam_palette && (ALL_BEAM_PALETTES as readonly string[]).includes(raw.beam_palette)
      ? raw.beam_palette
      : DEFAULT_UI.beam_palette;
  const beamSpeed =
    typeof raw?.beam_speed === 'number' && Number.isFinite(raw.beam_speed)
      ? Math.max(0.5, Math.min(2, raw.beam_speed))
      : DEFAULT_UI.beam_speed;
  return {
    theme,
    beam_enabled: beamEnabled,
    beam_palette: beamPalette,
    beam_speed: beamSpeed,
  };
}

function normalizeAllowlistItem(item: UiSafeConfig['allowlist'][number]): UiSafeConfig['allowlist'][number] {
  const trimOpt = (val: string | undefined): string | undefined => {
    const trimmed = typeof val === 'string' ? val.trim() : '';
    return trimmed.length > 0 ? trimmed : undefined;
  };
  const provider = trimOpt(item.provider);
  const displayName = trimOpt(item.display_name);
  const channel = trimOpt(item.channel);
  const maxEffort = trimOpt(item.max_effort);
  const model = typeof item.model === 'string' && item.model.trim().length > 0 ? item.model.trim() : 'default';
  return {
    engine: item.engine === 'codex' ? 'codex' : 'dsh',
    model,
    enabled: item.enabled !== false,
    ...(provider !== undefined ? { provider } : {}),
    ...(displayName !== undefined ? { display_name: displayName } : {}),
    ...(channel !== undefined ? { channel } : {}),
    ...(maxEffort !== undefined ? { max_effort: maxEffort } : {}),
  };
}

function normalizeProbeModel(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeCodexPatch(
  codex: UiSafeConfig['codex'] | undefined,
  baseCodex?: UiSafeConfig['codex'] | undefined,
): NonNullable<UiSafeConfigPatch['codex']> {
  const nextModel = normalizeProbeModel(codex?.probe_model);
  const baseModel = normalizeProbeModel(baseCodex?.probe_model);
  // 留空保存时必须显式下发 probe_model: null 清除服务端持久化值，避免空字符串触犯 NonEmptyStringSchema。
  return {
    ...(codex?.default_mode !== undefined ? { default_mode: codex.default_mode } : {}),
    ...(nextModel !== undefined
      ? { probe_model: nextModel }
      : baseModel !== undefined
        ? { probe_model: null }
        : {}),
  };
}

function safePatch(config: UiSafeConfig, base?: UiSafeConfig): UiSafeConfigPatch {
  const full: UiSafeConfigPatch = {
    language: config.language,
    global_max_concurrent: config.global_max_concurrent,
    max_nesting_depth: config.max_nesting_depth,
    strict_hard_sandbox: config.strict_hard_sandbox,
    ledger_retention_days: config.ledger_retention_days,
    ...(config.default_timeout_sec !== undefined ? { default_timeout_sec: config.default_timeout_sec } : {}),
    ...(config.default_stream_idle_timeout_sec !== undefined
      ? { default_stream_idle_timeout_sec: config.default_stream_idle_timeout_sec }
      : {}),
    daemon: { ...config.daemon },
    codex: normalizeCodexPatch(config.codex, base?.codex),
    auto_resume: { ...config.auto_resume },
    channels: Object.fromEntries(Object.entries(config.channels ?? {}).map(([name, rule]) => [name, {
      ...rule,
      ...(rule.fallback_models ? { fallback_models: [...rule.fallback_models] } : {}),
    }])),
    allowlist: (config.allowlist ?? []).map(normalizeAllowlistItem),
    ...(config.ui ? { ui: normalizeUiPrefs(config.ui) } : {}),
  };
  if (!base) return full;
  const diff: Record<string, unknown> = {};
  for (const key of [
    'language',
    'global_max_concurrent',
    'max_nesting_depth',
    'strict_hard_sandbox',
    'ledger_retention_days',
    'default_timeout_sec',
    'default_stream_idle_timeout_sec',
    'daemon',
    'codex',
    'auto_resume',
    'channels',
    'allowlist',
    'ui',
  ] as const) {
    if (full[key] !== undefined && JSON.stringify(full[key]) !== JSON.stringify(base[key])) {
      diff[key] = full[key];
    }
  }
  return diff as UiSafeConfigPatch;
}

function serverConfig(details: unknown): UiSafeConfig | undefined {
  if (!details || typeof details !== 'object') return undefined;
  const value = details as Record<string, unknown>;
  if ('config_version' in value) return value as unknown as UiSafeConfig;
  for (const key of ['serverConfig', 'server_config', 'latestConfig', 'latest_config', 'currentConfig', 'current_config', 'config', 'latest', 'current', 'details', 'error']) {
    const nested = serverConfig(value[key]);
    if (nested) return nested;
  }
  return undefined;
}

function errorDetails(error: unknown): unknown {
  if (!error || typeof error !== 'object') return undefined;
  return (error as { readonly details?: unknown }).details;
}

function jobTimestampMs(job: JobSummaryView): number {
  const raw = job.created_at ?? job.started_at ?? job.ended_at;
  if (!raw) return NaN;
  return Date.parse(raw);
}

function mergeJobs(
  existing: readonly JobSummaryView[],
  incoming: readonly JobSummaryView[],
): JobSummaryView[] {
  if (existing.length === 0) return sortJobs(incoming);
  if (incoming.length === 0) return [...existing];
  const orderIndex = new Map<string, number>();
  const byId = new Map<string, JobSummaryView>();
  existing.forEach((job, index) => {
    orderIndex.set(job.job_id, index);
    byId.set(job.job_id, job);
  });
  let nextSyntheticOrder = -incoming.length;
  for (const delta of incoming) {
    const prev = byId.get(delta.job_id);
    if (!prev || delta.state_version === undefined || prev.state_version === undefined || delta.state_version >= prev.state_version) {
      byId.set(delta.job_id, prev ? { ...prev, ...delta } : delta);
    }
    if (!orderIndex.has(delta.job_id)) {
      orderIndex.set(delta.job_id, nextSyntheticOrder++);
    }
  }
  const merged = [...byId.values()];
  return sortJobs(merged, orderIndex);
}

function sortJobs(
  jobs: readonly JobSummaryView[],
  fallbackOrder?: ReadonlyMap<string, number>,
): JobSummaryView[] {
  const copy = [...jobs];
  const hasTimestamps = copy.some((job) => Number.isFinite(jobTimestampMs(job)));
  if (!hasTimestamps && !fallbackOrder) return copy;
  copy.sort((a, b) => {
    const ta = jobTimestampMs(a);
    const tb = jobTimestampMs(b);
    if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return tb - ta;
    if (Number.isFinite(tb) && !Number.isFinite(ta)) return 1;
    if (Number.isFinite(ta) && !Number.isFinite(tb)) return -1;
    if (fallbackOrder) {
      return (fallbackOrder.get(a.job_id) ?? 0) - (fallbackOrder.get(b.job_id) ?? 0);
    }
    return 0;
  });
  return copy;
}

function daemonSignature(snapshot: AppSnapshot | null | undefined): string | null {
  const daemon = snapshot?.daemon;
  if (!daemon || typeof daemon.pid !== 'number') return null;
  return `${daemon.pid}:${daemon.started_at ?? ''}`;
}

export class DashboardStore implements IDashboardStore {
  private state: DashboardState;
  private readonly listeners = new Set<(state: DashboardState) => void>();
  private readonly timerSet: NonNullable<DashboardStoreOptions['setTimeout']>;
  private readonly timerClear: NonNullable<DashboardStoreOptions['clearTimeout']>;
  private timer: ReturnType<typeof globalThis.setTimeout> | undefined;
  private autoSaveTimer: ReturnType<typeof globalThis.setTimeout> | undefined;
  private pendingAutoSaveAfterInFlight = false;
  private unsubscribeTransport: (() => void) | undefined;
  private inFlightSnapshotCount = 0;
  private pendingSnapshotRefresh = false;
  private forceFullNextSnapshot = false;
  private started = false;
  private stopped = false;
  private inspectorRequest = 0;
  private threadDetailRequest = 0;
  private probeRequest = 0;
  private actionRequest: string | null = null;

  constructor(private readonly transport: IDashboardTransport, options: DashboardStoreOptions = {}) {
    this.timerSet = options.setTimeout ?? ((callback, delay) => globalThis.setTimeout(callback, delay));
    this.timerClear = options.clearTimeout ?? ((timer) => globalThis.clearTimeout(timer));
    this.state = {
      mode: transport.mode,
      authState: transport.getAuthState(),
      authError: null,
      connectionState: transport.getConnectionState(),
      daemonStopReason: null,
      activeTab: 'overview',
      language: options.initialLanguage ?? 'zh-CN',
      theme: options.initialTheme ?? DEFAULT_UI.theme,
      beamEnabled: DEFAULT_UI.beam_enabled,
      beamPalette: DEFAULT_UI.beam_palette,
      beamSpeed: DEFAULT_UI.beam_speed,
      timeWindow: '24h',
      heatmapMetric: 'jobs',
      snapshot: null,
      lastError: null,
      searchQuery: '',
      statusFilter: 'all',
      engineFilter: 'all',
      channelFilter: 'all',
      batchFilter: 'all',
      actionInFlight: null,
      actionFeedback: null,
      inspector: emptyInspector(),
      inspectorTab: 'transcript',
      layoutMode: 'auto',
      threadDetail: emptyThreadDetail(),
      configView: null,
      configDraft: null,
      configDirty: false,
      configSaving: false,
      autoSaveStatus: 'idle',
      probingEngines: false,
      verifyingSandbox: false,
      configConflict: null,
      settingsTab: 'general',
      settingsSearch: '',
    };
  }

  getState(): DashboardState { return this.state; }

  subscribe(listener: (state: DashboardState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private update(patch: Partial<DashboardState>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener(this.state);
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.stopped = false;
    this.unsubscribeTransport = this.transport.subscribeLiveEvents((event) => this.onTransportEvent(event));
    try {
      await this.transport.connect();
      this.update({
        authState: this.transport.getAuthState(),
        connectionState: this.transport.getConnectionState(),
      });
      if (this.state.authState === 'authenticated') {
        await this.refreshSnapshotNow();
        void this.loadConfig();
      }
      this.schedulePolling();
    } catch (error) {
      this.update({
        authState: this.transport.getAuthState(),
        connectionState: this.transport.getConnectionState(),
        authError: errorMessage(error),
        lastError: errorMessage(error),
      });
      this.schedulePolling();
    }
  }

  stop(): void {
    this.stopped = true;
    this.started = false;
    this.pendingSnapshotRefresh = false;
    this.pendingAutoSaveAfterInFlight = false;
    this.clearTimer();
    this.clearAutoSaveTimer();
    this.unsubscribeTransport?.();
    this.unsubscribeTransport = undefined;
    this.transport.dispose();
    this.update({ connectionState: this.transport.getConnectionState(), authState: this.transport.getAuthState() });
  }

  private onTransportEvent(event: LiveStreamEvent): void {
    if (event.type === 'connection_change') {
      this.update({ connectionState: event.state, authState: event.authState });
      this.schedulePolling();
    } else if (event.type === 'snapshot') {
      // Initial SSE snapshot carries all jobs (since_version: undefined on server).
      const previous = this.state.snapshot;
      this.acceptSnapshot(event.snapshot, false);
      this.refreshSelectedThreadDetailIfActive(previous);
    } else if (event.type === 'state_change') {
      void this.requestSnapshotRefresh(false);
      if (event.reason === 'toolresult' && event.job_id && event.job_id !== this.state.inspector.jobId) {
        void this.selectJob(event.job_id);
      }
    } else {
      this.update({
        connectionState: 'daemon_stopped',
        daemonStopReason: event.reason,
      });
      this.clearTimer();
    }
  }

  private acceptSnapshot(incoming: NonNullable<DashboardState['snapshot']>, isIncremental: boolean): void {
    const current = this.state.snapshot;
    const prevSig = daemonSignature(current);
    const nextSig = daemonSignature(incoming);

    // If the daemon restarted (new PID or started_at), its snapshot_version reset; re-fetch full state.
    if (current && isIncremental && prevSig && nextSig && prevSig !== nextSig) {
      this.update({
        snapshot: { ...incoming, jobs: sortJobs(incoming.jobs ?? []) },
        lastError: null,
      });
      void this.requestSnapshotRefresh(true);
      return;
    }

    if (!current || !isIncremental) {
      if (!current || incoming.snapshot_version >= current.snapshot_version || (prevSig && nextSig && prevSig !== nextSig)) {
        this.update({
          snapshot: { ...incoming, jobs: sortJobs(incoming.jobs ?? []) },
          lastError: null,
        });
      }
      this.schedulePolling();
      return;
    }

    if (incoming.snapshot_version >= current.snapshot_version) {
      const mergedJobs = mergeJobs(current.jobs ?? [], incoming.jobs ?? []);
      this.update({
        snapshot: {
          ...incoming,
          jobs: mergedJobs,
        },
        lastError: null,
      });
    }
    this.schedulePolling();
  }

  private clearTimer(): void {
    if (this.timer !== undefined) this.timerClear(this.timer);
    this.timer = undefined;
  }

  private clearAutoSaveTimer(): void {
    if (this.autoSaveTimer !== undefined) this.timerClear(this.autoSaveTimer);
    this.autoSaveTimer = undefined;
  }

  private schedulePolling(): void {
    this.clearTimer();
    if (!this.started || this.stopped || this.inFlightSnapshotCount > 0 || this.state.authState !== 'authenticated' || this.state.connectionState === 'daemon_stopped') return;
    if (this.state.connectionState === 'live_sse') return;
    const snapshot = this.state.snapshot;
    const active = (snapshot?.slots.active ?? 0) > 0 || (snapshot?.slots.queued ?? 0) > 0;
    const delay = active ? UI_POLL_ACTIVE_MS : UI_POLL_IDLE_MS;
    this.timer = this.timerSet(() => {
      this.timer = undefined;
      void this.requestSnapshotRefresh(false);
    }, delay);
  }

  private requestSnapshotRefresh(forceFull = false): Promise<void> {
    if (
      this.state.authState !== 'authenticated' ||
      this.state.connectionState === 'daemon_stopped' ||
      this.stopped
    ) {
      return Promise.resolve();
    }
    if (forceFull) this.forceFullNextSnapshot = true;
    if (this.inFlightSnapshotCount > 0) {
      this.pendingSnapshotRefresh = true;
      return Promise.resolve();
    }
    return this.runSnapshotRequest();
  }

  private async runSnapshotRequest(): Promise<void> {
    if (
      this.inFlightSnapshotCount > 0 ||
      this.stopped ||
      this.state.connectionState === 'daemon_stopped'
    ) {
      return;
    }
    this.clearTimer();
    this.inFlightSnapshotCount = 1;
    this.pendingSnapshotRefresh = false;
    const forceFull = this.forceFullNextSnapshot;
    this.forceFullNextSnapshot = false;
    const currentSnapshot = this.state.snapshot;
    const since = !forceFull && currentSnapshot ? currentSnapshot.snapshot_version : undefined;
    const isIncremental = since !== undefined;
    try {
      const snapshot = await this.transport.fetchSnapshot(since);
      this.acceptSnapshot(snapshot, isIncremental);
      if (this.shouldRefreshSelectedThreadDetail(currentSnapshot, this.state.snapshot)) {
        void this.loadInspectorLogs(false);
        void this.loadThreadDetail();
      }
    } catch (error) {
      if (this.transport.getAuthState() === 'needs_code') {
        this.update({ authState: 'needs_code', connectionState: this.transport.getConnectionState(), authError: errorMessage(error) });
      }
      this.update({ lastError: errorMessage(error) });
    } finally {
      this.inFlightSnapshotCount = 0;
      const pending = this.pendingSnapshotRefresh;
      this.pendingSnapshotRefresh = false;
      if (
        pending &&
        !this.stopped &&
        this.state.authState === 'authenticated' &&
        this.transport.getConnectionState() !== 'daemon_stopped'
      ) {
        void this.runSnapshotRequest();
      } else this.schedulePolling();
    }
  }

  private syncAppearanceFromConfig(config: UiSafeConfig): Partial<DashboardState> {
    const ui = normalizeUiPrefs(config.ui);
    return {
      ...(config.language === 'zh-CN' || config.language === 'en' ? { language: config.language } : {}),
      ...(config.ui ? {
        theme: ui.theme,
        beamEnabled: ui.beam_enabled,
        beamPalette: ui.beam_palette,
        beamSpeed: ui.beam_speed,
      } : {}),
    };
  }

  setTab(tab: DashboardTab): void { this.update({ activeTab: normalizeTab(tab) }); }

  setLanguage(lang: UiLanguage): void {
    this.update({ language: lang });
    if (this.state.configDraft) {
      this.patchConfigImmediate((draft) => ({ ...draft, language: lang }));
    }
  }

  setTheme(theme: ThemePreference): void {
    this.update({ theme });
    if (this.state.configDraft) {
      this.patchConfigImmediate((draft) => ({
        ...draft,
        ui: { ...normalizeUiPrefs(draft.ui), theme },
      }));
    }
  }

  setTimeWindow(timeWindow: OverviewTimeWindow): void { this.update({ timeWindow }); }
  setHeatmapMetric(heatmapMetric: OverviewHeatmapMetric): void { this.update({ heatmapMetric }); }
  setSearchQuery(query: string): void { this.update({ searchQuery: query }); }
  setStatusFilter(filter: JobFilterStatus): void { this.update({ statusFilter: filter }); }
  setEngineFilter(filter: 'all' | EngineKind): void { this.update({ engineFilter: filter }); }
  setChannelFilter(channelFilter: string): void { this.update({ channelFilter }); }
  setBatchFilter(batchFilter: string): void { this.update({ batchFilter }); }
  setSettingsTab(settingsTab: SettingsSubTab): void { this.update({ settingsTab }); }
  setSettingsSearch(query: string): void { this.update({ settingsSearch: query }); }
  setInspectorTab(inspectorTab: InspectorSubTab): void { this.update({ inspectorTab }); }
  setLayoutMode(layoutMode: DashboardLayoutMode): void { this.update({ layoutMode }); }

  async submitLaunchCode(code: string): Promise<boolean> {
    this.update({ authError: null, authState: 'exchanging' });
    try {
      await this.transport.submitLaunchCode(code);
      this.update({ authState: this.transport.getAuthState(), connectionState: this.transport.getConnectionState() });
      if (this.state.authState === 'authenticated') {
        await this.refreshSnapshotNow();
        void this.loadConfig();
        this.schedulePolling();
        return true;
      }
      return false;
    } catch (error) {
      this.update({
        authState: this.transport.getAuthState(),
        connectionState: this.transport.getConnectionState(),
        authError: errorMessage(error),
        lastError: errorMessage(error),
      });
      this.schedulePolling();
      return false;
    }
  }

  async refreshSnapshotNow(): Promise<void> {
    await this.requestSnapshotRefresh(false);
  }

  async selectJob(jobId: string | null): Promise<void> {
    ++this.inspectorRequest;
    ++this.threadDetailRequest;
    if (jobId === null) {
      this.update({ inspector: emptyInspector(), threadDetail: emptyThreadDetail() });
      return;
    }
    const hasThreadDetail = typeof this.transport.fetchThreadDetail === 'function';
    this.update({
      inspector: { ...emptyInspector(), jobId, loading: true },
      threadDetail: { ...emptyThreadDetail(), jobId, loading: hasThreadDetail },
    });
    await Promise.all([this.loadInspectorLogs(true), this.loadThreadDetail()]);
  }

  private async loadThreadDetail(): Promise<void> {
    const jobId = this.state.inspector.jobId;
    if (!jobId) return;
    const fetchThreadDetail = this.transport.fetchThreadDetail;
    if (typeof fetchThreadDetail !== 'function') {
      if (this.state.threadDetail.jobId === jobId) {
        this.update({ threadDetail: { jobId, data: null, loading: false, error: null } });
      }
      return;
    }
    const requestId = ++this.threadDetailRequest;
    this.update({
      threadDetail: {
        ...this.state.threadDetail,
        jobId,
        loading: true,
        error: null,
      },
    });
    try {
      let offset = 0;
      let merged: AppThreadDetailResponse | null = null;
      for (let page = 0; page < 64; page += 1) {
        const data = await fetchThreadDetail.call(this.transport, {
          job_id: jobId,
          ...(offset > 0 ? { turn_offset: offset } : {}),
        });
        if (requestId !== this.threadDetailRequest || this.state.inspector.jobId !== jobId) return;
        const turns: ThreadTurnView[] = merged === null
          ? [...data.turns]
          : [...merged.turns, ...data.turns].filter((turn, index, all) =>
            all.findIndex((candidate) => candidate.turn_index === turn.turn_index) === index,
          );
        merged = { ...data, turns: turns.sort((a, b) => a.turn_index - b.turn_index) };
        if (!data.has_more_turns) break;
        const nextOffset = data.turn_offset + data.turns.length;
        if (nextOffset <= offset) break;
        offset = nextOffset;
      }
      if (merged === null) throw new Error('Thread detail response was empty');
      this.update({ threadDetail: { jobId, data: { ...merged, has_more_turns: false }, loading: false, error: null } });
    } catch (error) {
      if (requestId !== this.threadDetailRequest || this.state.inspector.jobId !== jobId) return;
      this.update({ threadDetail: { jobId, data: null, loading: false, error: errorMessage(error) } });
    }
  }

  async refreshThreadDetail(): Promise<void> {
    if (!this.state.inspector.jobId) return;
    await this.loadThreadDetail();
  }

  private refreshSelectedThreadDetailIfActive(previous: AppSnapshot | null = null): void {
    if (!this.shouldRefreshSelectedThreadDetail(previous, this.state.snapshot)) return;
    void this.loadThreadDetail();
  }

  private shouldRefreshSelectedThreadDetail(previous: AppSnapshot | null, next: AppSnapshot | null): boolean {
    const jobId = this.state.inspector.jobId;
    if (!jobId || !next) return false;
    const nextJob = next.jobs.find((job) => job.job_id === jobId);
    if (!nextJob) return false;
    if (!isJobInTerminalSnapshot(next, jobId)) return true;
    const previousJob = previous?.jobs.find((job) => job.job_id === jobId);
    return previousJob !== undefined && previousJob.status !== nextJob.status;
  }

  private async loadInspectorLogs(replace: boolean): Promise<void> {
    const jobId = this.state.inspector.jobId;
    if (!jobId || (this.state.inspector.loading && !replace)) return;
    const requestId = ++this.inspectorRequest;
    const cursor = replace ? undefined : this.state.inspector.nextCursor;
    this.update({ inspector: { ...this.state.inspector, loading: true, error: null } });
    try {
      const result = await this.transport.fetchJobLogs({
        job_id: jobId,
        ...(cursor === undefined ? {} : { cursor }),
        limit_bytes: UI_DEFAULT_LOG_LIMIT_BYTES,
      });
      if (requestId !== this.inspectorRequest || this.state.inspector.jobId !== jobId) return;
      const entries = replace
        ? mergeLogEntries([], result.entries)
        : mergeLogEntries(this.state.inspector.entries, result.entries);
      this.update({ inspector: {
        ...this.state.inspector,
        entries: trimLogEntries(entries),
        ...(result.next_cursor === undefined ? { nextCursor: undefined } : { nextCursor: result.next_cursor }),
        hasMore: result.has_more,
        modifiedFiles: result.modified_files,
        attempts: result.attempts,
        loading: false,
        error: null,
      } });
    } catch (error) {
      if (requestId === this.inspectorRequest && this.state.inspector.jobId === jobId) {
        this.update({ inspector: { ...this.state.inspector, loading: false, error: errorMessage(error) } });
      }
    }
  }

  async loadMoreJobLogs(): Promise<void> { await this.loadInspectorLogs(false); }
  async refreshInspectorLogs(): Promise<void> { await this.loadInspectorLogs(true); }

  async runJobAction(action: AppJobActionType, targetId?: string): Promise<boolean> {
    const requestKey = `${action}:${targetId ?? ''}`;
    if (this.actionRequest) return false;
    this.actionRequest = requestKey;
    this.update({ actionInFlight: requestKey, actionFeedback: null });
    try {
      await this.transport.performJobAction({ action, ...(targetId === undefined ? {} : { target_id: targetId }) });
      this.update({ actionFeedback: { ok: true, message: action }, actionInFlight: null });
      void this.requestSnapshotRefresh(false);
      return true;
    } catch (error) {
      this.update({ actionFeedback: { ok: false, message: errorMessage(error) }, actionInFlight: null });
      return false;
    } finally {
      this.actionRequest = null;
    }
  }

  async loadConfig(): Promise<void> {
    try {
      const view = await this.transport.fetchConfig();
      if (this.stopped) return;
      this.update({
        configView: view,
        configDraft: view.config,
        configDirty: false,
        configConflict: null,
        lastError: null,
        ...this.syncAppearanceFromConfig(view.config),
      });
    } catch (error) {
      if (!this.stopped) this.update({ lastError: errorMessage(error) });
    }
  }

  updateConfigDraft(mutator: (draft: UiSafeConfig) => UiSafeConfig): void {
    const current = this.state.configDraft;
    if (!current) return;
    const next = mutator(current);
    const dirty = Object.keys(safePatch(next, this.state.configView?.config)).length > 0;
    this.update({
      configDraft: next,
      configDirty: dirty,
      configConflict: this.state.configConflict,
      ...this.syncAppearanceFromConfig(next),
    });
  }

  patchConfigImmediate(
    mutator: (draft: UiSafeConfig) => UiSafeConfig,
    debounceMs = UI_AUTOSAVE_DEBOUNCE_MS,
  ): void {
    this.updateConfigDraft(mutator);
    if (!this.state.configDirty) return;
    this.clearAutoSaveTimer();
    this.autoSaveTimer = this.timerSet(() => {
      this.autoSaveTimer = undefined;
      if (this.state.configSaving) {
        this.pendingAutoSaveAfterInFlight = true;
        return;
      }
      void this.saveConfigDraft();
    }, Math.max(0, debounceMs));
  }

  resetConfigDraft(): void {
    this.clearAutoSaveTimer();
    this.pendingAutoSaveAfterInFlight = false;
    if (!this.state.configView) return;
    this.update({
      configDraft: this.state.configView.config,
      configDirty: false,
      configConflict: null,
      autoSaveStatus: 'idle',
      ...this.syncAppearanceFromConfig(this.state.configView.config),
    });
  }

  async saveConfigDraft(): Promise<boolean> {
    this.clearAutoSaveTimer();
    const view = this.state.configView;
    const draft = this.state.configDraft;
    if (!view || !draft) return false;
    if (this.state.configSaving) {
      this.pendingAutoSaveAfterInFlight = true;
      return false;
    }
    const patch = safePatch(draft, view.config);
    if (Object.keys(patch).length === 0) {
      this.update({ configDirty: false, autoSaveStatus: 'saved' });
      return true;
    }
    this.update({ configSaving: true, autoSaveStatus: 'saving', configConflict: null, lastError: null });
    try {
      const result = await this.transport.saveConfig({ config_version: view.config.config_version, patch });
      const latestDraft = this.state.configDraft;
      const hadMoreEditsWhileSaving = latestDraft !== draft && latestDraft !== null;
      const nextView: AppConfigView = { ...view, config: result.config };
      const mergedDraft: UiSafeConfig = hadMoreEditsWhileSaving
        ? { ...latestDraft, config_version: result.config.config_version }
        : result.config;
      const stillDirty = hadMoreEditsWhileSaving && Object.keys(safePatch(mergedDraft, result.config)).length > 0;
      this.update({
        configView: nextView,
        configDraft: mergedDraft,
        configDirty: stillDirty,
        configConflict: null,
        configSaving: false,
        autoSaveStatus: stillDirty ? 'saving' : 'saved',
        ...this.syncAppearanceFromConfig(mergedDraft),
      });
      if ((this.pendingAutoSaveAfterInFlight || stillDirty) && !this.stopped) {
        this.pendingAutoSaveAfterInFlight = false;
        void this.saveConfigDraft();
      }
      return true;
    } catch (error) {
      this.pendingAutoSaveAfterInFlight = false;
      if (isConfigConflict(error)) {
        const supplied = serverConfig(errorDetails(error));
        let server = supplied;
        if (!server) {
          try { server = (await this.transport.fetchConfig()).config; } catch { /* Keep the draft and report the original conflict. */ }
        }
        const conflict: SettingsConflictState | null = server ? {
          serverConfig: server,
          message: errorMessage(error),
        } : null;
        this.update({ configConflict: conflict, configSaving: false, autoSaveStatus: 'error', lastError: errorMessage(error) });
      } else {
        this.update({ configSaving: false, autoSaveStatus: 'error', lastError: errorMessage(error) });
      }
      return false;
    }
  }

  async resolveConfigConflictReload(): Promise<void> {
    this.clearAutoSaveTimer();
    this.pendingAutoSaveAfterInFlight = false;
    const server = this.state.configConflict?.serverConfig;
    if (server) {
      const view = this.state.configView;
      this.update({
        configView: view ? { ...view, config: server } : null,
        configDraft: server,
        configDirty: false,
        configConflict: null,
        autoSaveStatus: 'idle',
        ...this.syncAppearanceFromConfig(server),
      });
      return;
    }
    await this.loadConfig();
  }

  async probeEnginesNow(req?: AppProbeEnginesRequest): Promise<void> {
    if (this.state.verifyingSandbox) return;
    const seq = ++this.probeRequest;
    this.update({ probingEngines: true, lastError: null });
    try {
      const result = req === undefined
        ? await this.transport.probeEngines()
        : await this.transport.probeEngines(req);
      if (this.stopped || seq !== this.probeRequest) return;
      const currentView = this.state.configView;
      if (currentView) {
        this.update({
          configView: { ...currentView, engines: result.engines },
          probingEngines: false,
        });
      } else {
        const freshView = await this.transport.fetchConfig();
        if (this.stopped || seq !== this.probeRequest) return;
        this.update({
          configView: { ...freshView, engines: result.engines },
          configDraft: this.state.configDraft ?? freshView.config,
          probingEngines: false,
        });
      }
    } catch (error) {
      if (!this.stopped && seq === this.probeRequest) {
        this.update({ probingEngines: false, lastError: errorMessage(error) });
      }
    }
  }

  async verifyCodexSandbox(codexModel?: string): Promise<boolean> {
    if (this.state.verifyingSandbox) return false;
    const seq = ++this.probeRequest;
    const model = normalizeProbeModel(codexModel);
    const request: AppProbeEnginesRequest = {
      verify_sandbox: true,
      force_refresh: true,
      ...(model !== undefined ? { codex_model: model } : {}),
    };
    this.update({ verifyingSandbox: true, probingEngines: false, actionFeedback: null, lastError: null });
    try {
      const result = await this.transport.probeEngines(request);
      if (this.stopped || seq !== this.probeRequest) return false;
      const currentView = this.state.configView;
      let nextView: AppConfigView;
      let nextDraft = this.state.configDraft;
      if (currentView) {
        nextView = { ...currentView, engines: result.engines };
      } else {
        const freshView = await this.transport.fetchConfig();
        if (this.stopped || seq !== this.probeRequest) return false;
        nextView = { ...freshView, engines: result.engines };
        nextDraft = nextDraft ?? freshView.config;
      }
      const codexProbe = result.engines.find((entry) => entry.engine === 'codex');
      const verified = codexProbe?.sandbox_verified === true && codexProbe.readonly_tier === 1;
      const feedback = verified
        ? { ok: true, message: 'verify_sandbox_passed' }
        : {
            ok: false,
            message: codexProbe?.sandbox_warning || codexProbe?.error || 'verify_sandbox_degraded',
          };
      this.update({
        configView: nextView,
        configDraft: nextDraft,
        verifyingSandbox: false,
        actionFeedback: feedback,
      });
      return verified;
    } catch (error) {
      if (!this.stopped && seq === this.probeRequest) {
        this.update({
          verifyingSandbox: false,
          actionFeedback: { ok: false, message: errorMessage(error) },
        });
      }
      return false;
    }
  }

  async openModifiedFile(filePath: string): Promise<boolean> {
    if (typeof this.transport.openWorkspaceFile !== 'function') return false;
    try {
      return await this.transport.openWorkspaceFile(filePath);
    } catch {
      return false;
    }
  }

  canAttachHostContext(): boolean {
    if (typeof this.transport.canAttachHostContext !== 'function') return false;
    try {
      return this.transport.canAttachHostContext();
    } catch {
      return false;
    }
  }

  async attachToHostContext(label: string, text: string): Promise<boolean> {
    const attachHostContext = this.transport.attachHostContext;
    if (typeof attachHostContext !== 'function' || !text.trim()) {
      this.update({ actionFeedback: { ok: false, message: 'attach_context_unavailable' } });
      return false;
    }
    try {
      const ok = await attachHostContext.call(this.transport, { label, text });
      this.update({
        actionFeedback: ok
          ? { ok: true, message: 'attach_context' }
          : { ok: false, message: 'attach_context_failed' },
      });
      return ok;
    } catch (error) {
      this.update({ actionFeedback: { ok: false, message: errorMessage(error) } });
      return false;
    }
  }

  getInFlightSnapshotCount(): number { return this.inFlightSnapshotCount; }
}

function isJobInTerminalSnapshot(snapshot: AppSnapshot | null, jobId: string): boolean {
  const job = snapshot?.jobs.find((item) => item.job_id === jobId);
  if (!job) return false;
  return job.status === 'succeeded' || job.status === 'failed' || job.status === 'cancelled';
}

function mergeLogEntries(current: readonly JobLogEntry[], incoming: readonly JobLogEntry[]): JobLogEntry[] {
  const bySeq = new Map<number, JobLogEntry>();
  for (const entry of current) bySeq.set(entry.seq, entry);
  for (const entry of incoming) if (!bySeq.has(entry.seq)) bySeq.set(entry.seq, entry);
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}

function trimLogEntries(entries: readonly JobLogEntry[]): JobLogEntry[] {
  return entries.length <= UI_MAX_LOG_ENTRIES ? [...entries] : entries.slice(entries.length - UI_MAX_LOG_ENTRIES);
}

function isConfigConflict(error: unknown): boolean {
  if (error instanceof DashboardTransportError) {
    return error.status === 409 || error.code === 'CONFIG_VERSION_CONFLICT';
  }
  if (error && typeof error === 'object') {
    const shape = error as { readonly status?: unknown; readonly code?: unknown };
    return shape.status === 409 || shape.code === 'CONFIG_VERSION_CONFLICT';
  }
  return false;
}

export function createDashboardStore(transport: IDashboardTransport, options?: DashboardStoreOptions): IDashboardStore {
  return new DashboardStore(transport, options);
}
