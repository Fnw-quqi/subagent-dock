import {
  UI_DEFAULT_LOG_LIMIT_BYTES,
  UI_MAX_LOG_ENTRIES,
  UI_POLL_ACTIVE_MS,
  UI_POLL_IDLE_MS,
  type AppConfigView,
  type AppJobActionType,
  type DashboardState,
  type DashboardTab,
  type EngineKind,
  type IDashboardStore,
  type IDashboardTransport,
  type InspectorState,
  type JobFilterStatus,
  type JobLogEntry,
  type LiveStreamEvent,
  type SettingsConflictState,
  type ThemePreference,
  type UiSafeConfig,
  type UiSafeConfigPatch,
  type UiLanguage,
} from './types.js';
import { DashboardTransportError } from './transport.js';

export interface DashboardStoreOptions {
  readonly setTimeout?: (callback: () => void, delay: number) => ReturnType<typeof globalThis.setTimeout>;
  readonly clearTimeout?: (timer: ReturnType<typeof globalThis.setTimeout>) => void;
  readonly initialLanguage?: UiLanguage;
  readonly initialTheme?: ThemePreference;
}

const emptyInspector = (): InspectorState => ({
  jobId: null,
  entries: [],
  hasMore: false,
  modifiedFiles: [],
  attempts: [],
  loading: false,
  error: null,
});

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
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

function safePatch(config: UiSafeConfig, base?: UiSafeConfig): UiSafeConfigPatch {
  const full: UiSafeConfigPatch = {
    language: config.language,
    global_max_concurrent: config.global_max_concurrent,
    max_nesting_depth: config.max_nesting_depth,
    strict_hard_sandbox: config.strict_hard_sandbox,
    ledger_retention_days: config.ledger_retention_days,
    daemon: { ...config.daemon },
    codex: { ...config.codex },
    auto_resume: { ...config.auto_resume },
    channels: Object.fromEntries(Object.entries(config.channels).map(([name, rule]) => [name, {
      ...rule,
      ...(rule.fallback_models ? { fallback_models: [...rule.fallback_models] } : {}),
    }])),
    allowlist: config.allowlist.map(normalizeAllowlistItem),
  };
  if (!base) return full;
  const diff: Record<string, unknown> = {};
  for (const key of [
    'language',
    'global_max_concurrent',
    'max_nesting_depth',
    'strict_hard_sandbox',
    'ledger_retention_days',
    'daemon',
    'codex',
    'auto_resume',
    'channels',
    'allowlist',
  ] as const) {
    if (JSON.stringify(full[key]) !== JSON.stringify(base[key])) {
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

export class DashboardStore implements IDashboardStore {
  private state: DashboardState;
  private readonly listeners = new Set<(state: DashboardState) => void>();
  private readonly timerSet: NonNullable<DashboardStoreOptions['setTimeout']>;
  private readonly timerClear: NonNullable<DashboardStoreOptions['clearTimeout']>;
  private timer: ReturnType<typeof globalThis.setTimeout> | undefined;
  private unsubscribeTransport: (() => void) | undefined;
  private inFlightSnapshotCount = 0;
  private pendingSnapshotRefresh = false;
  private started = false;
  private stopped = false;
  private inspectorRequest = 0;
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
      activeTab: 'monitor',
      language: options.initialLanguage ?? 'zh-CN',
      theme: options.initialTheme ?? 'system',
      snapshot: null,
      lastError: null,
      searchQuery: '',
      statusFilter: 'all',
      engineFilter: 'all',
      actionInFlight: null,
      actionFeedback: null,
      inspector: emptyInspector(),
      configView: null,
      configDraft: null,
      configDirty: false,
      configSaving: false,
      probingEngines: false,
      configConflict: null,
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
      if (this.state.authState === 'authenticated') await this.refreshSnapshotNow();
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
    if (this.timer !== undefined) this.timerClear(this.timer);
    this.timer = undefined;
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
      this.acceptSnapshot(event.snapshot);
    } else if (event.type === 'state_change') {
      this.requestSnapshotRefresh();
    } else {
      this.update({
        connectionState: 'daemon_stopped',
        daemonStopReason: event.reason,
      });
      this.clearTimer();
    }
  }

  private acceptSnapshot(snapshot: NonNullable<DashboardState['snapshot']>): void {
    const current = this.state.snapshot;
    if (!current || snapshot.snapshot_version >= current.snapshot_version) {
      this.update({ snapshot, lastError: null });
    }
    this.schedulePolling();
  }

  private clearTimer(): void {
    if (this.timer !== undefined) this.timerClear(this.timer);
    this.timer = undefined;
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
      this.requestSnapshotRefresh();
    }, delay);
  }

  private requestSnapshotRefresh(): Promise<void> {
    if (
      this.state.authState !== 'authenticated' ||
      this.state.connectionState === 'daemon_stopped' ||
      this.stopped
    ) {
      return Promise.resolve();
    }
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
    try {
      const since = this.state.snapshot?.snapshot_version;
      const snapshot = await this.transport.fetchSnapshot(since);
      this.acceptSnapshot(snapshot);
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

  setTab(tab: DashboardTab): void { this.update({ activeTab: tab }); }
  setLanguage(lang: UiLanguage): void { this.update({ language: lang }); }
  setTheme(theme: ThemePreference): void { this.update({ theme }); }
  setSearchQuery(query: string): void { this.update({ searchQuery: query }); }
  setStatusFilter(filter: JobFilterStatus): void { this.update({ statusFilter: filter }); }
  setEngineFilter(filter: 'all' | EngineKind): void { this.update({ engineFilter: filter }); }
  setSettingsSearch(query: string): void { this.update({ settingsSearch: query }); }

  async submitLaunchCode(code: string): Promise<boolean> {
    this.update({ authError: null, authState: 'exchanging' });
    try {
      await this.transport.submitLaunchCode(code);
      this.update({ authState: this.transport.getAuthState(), connectionState: this.transport.getConnectionState() });
      if (this.state.authState === 'authenticated') {
        await this.refreshSnapshotNow();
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
    await this.requestSnapshotRefresh();
  }

  async selectJob(jobId: string | null): Promise<void> {
    ++this.inspectorRequest;
    if (jobId === null) {
      this.update({ inspector: emptyInspector() });
      return;
    }
    this.update({ inspector: { ...emptyInspector(), jobId, loading: true } });
    await this.loadInspectorLogs(true);
  }

  private async loadInspectorLogs(replace: boolean): Promise<void> {
    const jobId = this.state.inspector.jobId;
    if (!jobId || this.state.inspector.loading && !replace) return;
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
      void this.requestSnapshotRefresh();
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
      this.update({ configView: view, configDraft: view.config, configDirty: false, configConflict: null, lastError: null });
    } catch (error) {
      this.update({ lastError: errorMessage(error) });
    }
  }

  updateConfigDraft(mutator: (draft: UiSafeConfig) => UiSafeConfig): void {
    const current = this.state.configDraft;
    if (!current) return;
    const next = mutator(current);
    this.update({ configDraft: next, configDirty: true, configConflict: this.state.configConflict });
  }

  resetConfigDraft(): void {
    if (!this.state.configView) return;
    this.update({ configDraft: this.state.configView.config, configDirty: false, configConflict: null });
  }

  async saveConfigDraft(): Promise<boolean> {
    const view = this.state.configView;
    const draft = this.state.configDraft;
    if (!view || !draft || this.state.configSaving) return false;
    const patch = safePatch(draft, view.config);
    this.update({ configSaving: true, configConflict: null, lastError: null });
    try {
      const result = await this.transport.saveConfig({ config_version: view.config.config_version, patch });
      const nextView: AppConfigView = { ...view, config: result.config };
      this.update({ configView: nextView, configDraft: result.config, configDirty: false, configConflict: null, configSaving: false });
      return true;
    } catch (error) {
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
        this.update({ configConflict: conflict, configSaving: false, lastError: errorMessage(error) });
      } else {
        this.update({ configSaving: false, lastError: errorMessage(error) });
      }
      return false;
    }
  }

  async resolveConfigConflictReload(): Promise<void> {
    const server = this.state.configConflict?.serverConfig;
    if (server) {
      const view = this.state.configView;
      this.update({
        configView: view ? { ...view, config: server } : null,
        configDraft: server,
        configDirty: false,
        configConflict: null,
      });
      return;
    }
    await this.loadConfig();
  }

  async probeEnginesNow(): Promise<void> {
    this.update({ probingEngines: true, lastError: null });
    try {
      const result = await this.transport.probeEngines();
      const currentView = this.state.configView;
      if (currentView) {
        this.update({
          configView: { ...currentView, engines: result.engines },
          probingEngines: false,
        });
      } else {
        const freshView = await this.transport.fetchConfig();
        this.update({
          configView: { ...freshView, engines: result.engines },
          configDraft: this.state.configDraft ?? freshView.config,
          probingEngines: false,
        });
      }
    } catch (error) {
      this.update({ probingEngines: false, lastError: errorMessage(error) });
    }
  }

  getInFlightSnapshotCount(): number { return this.inFlightSnapshotCount; }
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
