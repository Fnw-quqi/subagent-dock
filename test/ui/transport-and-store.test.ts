import assert from 'node:assert/strict';
import test from 'node:test';
import { UiSafeConfigPatchSchema } from '../../src/shared/schemas/config.js';
import { DashboardStore } from '../../src/ui/client/store.js';
import {
  AgyMcpDashboardTransport,
  DashboardTransportError,
  WebLoopbackDashboardTransport,
  stripLaunchCodeFromLocation,
} from '../../src/ui/client/transport.js';
import {
  UI_AUTOSAVE_DEBOUNCE_MS,
  UI_MAX_LOG_ENTRIES,
  UI_SANDBOX_PROBE_TIMEOUT_MS,
  type AppConfigView,
  type AppJobLogsRequest,
  type AppJobLogsResponse,
  type AppProbeEnginesRequest,
  type AppProbeEnginesResponse,
  type AppSaveConfigRequest,
  type AppSnapshot,
  type AppThreadDetailRequest,
  type AppThreadDetailResponse,
  type DashboardLayoutMode,
  type EngineProbeInfo,
  type IDashboardTransport,
  type JobLogEntry,
  type JobSummaryView,
  type LiveStreamEvent,
  type UiSafeConfig,
} from '../../src/ui/client/types.js';

function response(status: number, payload: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
  };
}

const snapshot = (version = 1): AppSnapshot => ({
  snapshot_version: version,
  jobs: [],
  slots: { active: 0, queued: 0 },
} as unknown as AppSnapshot);

function jobSummary(
  jobId: string,
  status: JobSummaryView['status'],
  stateVersion = 1,
): JobSummaryView {
  return {
    job_id: jobId,
    batch_id: 'batch-1',
    idempotency_key: `idem-${jobId}`,
    name: jobId,
    channel: 'dsh',
    model: 'mock-model',
    engine: 'dsh',
    status,
    attempts_count: 1,
    permission_mode: 'read-only',
    readonly_tier: 1,
    state_version: stateVersion,
  };
}

function snapshotWithJobs(
  version: number,
  jobs: readonly JobSummaryView[],
  totalJobs: number,
): AppSnapshot {
  return {
    snapshot_version: version,
    jobs,
    slots: { active: 1, queued: 0 },
    totals: {
      total_jobs: totalJobs,
      succeeded: jobs.filter((job) => job.status === 'succeeded').length,
      failed: jobs.filter((job) => job.status === 'failed').length,
      cancelled: jobs.filter((job) => job.status === 'cancelled').length,
      running: jobs.filter((job) => job.status === 'running').length,
    },
  } as unknown as AppSnapshot;
}

class MemoryEventSource {
  readonly listeners = new Map<string, (event: Event) => void>();
  onerror: ((event: Event) => unknown) | null = null;
  closed = false;

  addEventListener(type: string, listener: (event: Event) => void): void {
    this.listeners.set(type, listener);
  }

  close(): void {
    this.closed = true;
  }

  dispatch(type: string, data = ''): void {
    this.listeners.get(type)?.({ data } as MessageEvent<string>);
  }
}

test('stripLaunchCodeFromLocation erases #code synchronously and preserves the URL path/query', () => {
  const replacements: Array<{ data: unknown; unused: string; url: string | URL | null | undefined }> = [];
  const code = stripLaunchCodeFromLocation(
    { hash: '#code=test123', pathname: '/dashboard', search: '?view=jobs' },
    { replaceState: (data, unused, url) => replacements.push({ data, unused, url }) },
  );

  assert.equal(code, 'test123');
  assert.deepEqual(replacements, [{ data: null, unused: '', url: '/dashboard?view=jobs' }]);

  const unrelatedReplacements: Array<{ data: unknown; unused: string; url: string | URL | null | undefined }> = [];
  const unrelatedLocation = { hash: '#state=keep-me', pathname: '/dashboard', search: '?tab=settings' };
  assert.equal(stripLaunchCodeFromLocation(unrelatedLocation, {
    replaceState: (data, unused, url) => unrelatedReplacements.push({ data, unused, url }),
  }), null);
  assert.equal(unrelatedReplacements.length, 0);
  assert.equal(unrelatedLocation.hash, '#state=keep-me');
  assert.equal(stripLaunchCodeFromLocation(
    { hash: '', pathname: '/dashboard', search: '' },
    { replaceState: (data, unused, url) => unrelatedReplacements.push({ data, unused, url }) },
  ), null);
  assert.equal(unrelatedReplacements.length, 0);
});

test('web transport exchanges the launch code once, authenticates API and ticket requests in memory, and clears token on 401', async () => {
  const requests: Array<{ url: string; init: RequestInit }> = [];
  const streams: MemoryEventSource[] = [];
  let rejectApiRequests = false;
  const transport = new WebLoopbackDashboardTransport({
    location: { hash: '#code=test123', pathname: '/dashboard', search: '?mode=local' },
    history: { replaceState: () => undefined },
    fetchImpl: async (url, init) => {
      requests.push({ url, init });
      if (url === '/auth/exchange') {
        assert.equal(init.method, 'POST');
        assert.deepEqual(JSON.parse(String(init.body)), { code: 'test123' });
        return response(200, { data: { bearerToken: 'memory-token' } });
      }
      if (url === '/api/v1/sse/ticket') {
        return response(200, { data: { ticket: 'ticket +/value' } });
      }
      if (url.startsWith('/api/v1/app/snapshot')) {
        return rejectApiRequests
          ? response(401, { error: { code: 'UNAUTHORIZED', message: 'expired' } })
          : response(200, { data: snapshot(7) });
      }
      throw new Error(`Unexpected request: ${url}`);
    },
    eventSourceFactory: (url) => {
      assert.equal(url, '/api/v1/sse/events?ticket=ticket%20%2B%2Fvalue');
      const stream = new MemoryEventSource();
      streams.push(stream);
      return stream;
    },
  });

  await transport.connect();
  assert.equal(transport.getAuthState(), 'authenticated');
  assert.equal(transport.getConnectionState(), 'live_sse');
  assert.equal(streams.length, 1);
  assert.deepEqual(requests.map(({ url }) => url), ['/auth/exchange', '/api/v1/sse/ticket']);
  const ticketRequestHeaders = requests[1]?.init.headers as Record<string, string>;
  assert.equal(ticketRequestHeaders['x-sadock-token'], 'memory-token');
  assert.equal((requests[0]?.init.headers as Record<string, string>)['x-sadock-token'], undefined);

  const fetched = await transport.fetchSnapshot(6);
  assert.equal(fetched.snapshot_version, 7);
  const snapshotRequest = requests[2];
  assert.equal(snapshotRequest?.url, '/api/v1/app/snapshot?since_version=6');
  assert.equal((snapshotRequest?.init.headers as Record<string, string>)['x-sadock-token'], 'memory-token');

  rejectApiRequests = true;
  await assert.rejects(transport.fetchSnapshot(), (error: unknown) => {
    assert.ok(error instanceof DashboardTransportError);
    assert.equal(error.status, 401);
    return true;
  });
  assert.equal(transport.getAuthState(), 'needs_code');
  assert.equal(transport.getConnectionState(), 'disconnected');
  const requestCountAtExpiry = requests.length;
  await assert.rejects(transport.fetchSnapshot(), { code: 'UNAUTHORIZED', status: 401 });
  assert.equal(requests.length, requestCountAtExpiry, 'cleared token prevents any further API request');
  transport.dispose();
});

test('daemon_stopping closes SSE and polling fallback follows ordinary onerror', async () => {
  const makeTransport = () => {
    const streams: MemoryEventSource[] = [];
    const transport = new WebLoopbackDashboardTransport({
      location: { hash: '#code=one-shot', pathname: '/', search: '' },
      history: { replaceState: () => undefined },
      fetchImpl: async (url) => {
        if (url === '/auth/exchange') return response(200, { data: { token: 'token' } });
        if (url === '/api/v1/sse/ticket') return response(200, { data: { ticket: 't' } });
        throw new Error(`Unexpected request: ${url}`);
      },
      eventSourceFactory: () => {
        const stream = new MemoryEventSource();
        streams.push(stream);
        return stream;
      },
    });
    return { transport, streams };
  };

  const stopped = makeTransport();
  const observed: LiveStreamEvent[] = [];
  stopped.transport.subscribeLiveEvents((event) => observed.push(event));
  await stopped.transport.connect();
  stopped.streams[0]?.dispatch('daemon_stopping', JSON.stringify({ reason: 'shutdown requested' }));
  assert.equal(stopped.streams[0]?.closed, true);
  assert.equal(stopped.transport.getConnectionState(), 'daemon_stopped');
  assert.ok(observed.some((event) => event.type === 'daemon_stopping' && event.reason === 'shutdown requested'));
  stopped.transport.dispose();

  const fallback = makeTransport();
  await fallback.transport.connect();
  const liveStream = fallback.streams[0];
  assert.equal(fallback.transport.getConnectionState(), 'live_sse');
  liveStream?.onerror?.(new Event('error'));
  assert.equal(liveStream?.closed, true);
  assert.equal(fallback.transport.getConnectionState(), 'polling');
  fallback.transport.dispose();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function fakeTransport(overrides: Partial<IDashboardTransport> = {}): IDashboardTransport {
  const listeners = new Set<(event: LiveStreamEvent) => void>();
  const defaultConfig = {} as UiSafeConfig;
  const defaults: IDashboardTransport = {
    mode: 'web',
    getAuthState: () => 'authenticated',
    getConnectionState: () => 'polling',
    connect: async () => undefined,
    dispose: () => undefined,
    submitLaunchCode: async () => undefined,
    fetchSnapshot: async () => snapshot(),
    fetchThreadDetail: async (request) => threadDetail(request.job_id),
    fetchJobLogs: async () => ({ entries: [], has_more: false, modified_files: [], attempts: [] } as unknown as AppJobLogsResponse),
    performJobAction: async () => ({} as never),
    fetchConfig: async () => ({ config: defaultConfig, engines: [] } as unknown as AppConfigView),
    saveConfig: async () => ({ config: defaultConfig } as never),
    probeEngines: async () => ({ engines: [] } as never),
    subscribeLiveEvents: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return { ...defaults, ...overrides };
}

test('DashboardStore strictly single-flights app_snapshot and coalesces concurrent refresh notices', async () => {
  const firstRequestStarted = deferred<void>();
  const secondRequestStarted = deferred<void>();
  const firstRequest = deferred<AppSnapshot>();
  const secondRequest = deferred<AppSnapshot>();
  const events = new Set<(event: LiveStreamEvent) => void>();
  let fetchCount = 0;
  let activeFetches = 0;
  let maxInFlight = 0;
  const transport = fakeTransport({
    subscribeLiveEvents: (listener) => {
      events.add(listener);
      return () => events.delete(listener);
    },
    fetchSnapshot: async () => {
      fetchCount += 1;
      activeFetches += 1;
      maxInFlight = Math.max(maxInFlight, activeFetches);
      if (fetchCount === 1) firstRequestStarted.resolve();
      if (fetchCount === 2) secondRequestStarted.resolve();
      try {
        return await (fetchCount === 1 ? firstRequest.promise : secondRequest.promise);
      } finally {
        activeFetches -= 1;
      }
    },
  });
  const store = new DashboardStore(transport, {
    setTimeout: () => 0 as unknown as ReturnType<typeof globalThis.setTimeout>,
    clearTimeout: () => undefined,
  });

  const starting = store.start();
  await firstRequestStarted.promise;
  assert.equal(fetchCount, 1);
  assert.equal(store.getInFlightSnapshotCount(), 1);

  const refreshNotices = Array.from({ length: 8 }, () => store.refreshSnapshotNow());
  for (let version = 2; version <= 8; version += 1) {
    for (const listener of events) {
      listener({ type: 'state_change', snapshot_version: version, reason: 'test notice' });
    }
  }
  assert.equal(store.getInFlightSnapshotCount(), 1);
  assert.ok(store.getInFlightSnapshotCount() <= 1);

  firstRequest.resolve(snapshot(1));
  await secondRequestStarted.promise;
  await Promise.all(refreshNotices);
  assert.equal(fetchCount, 2, 'all pending refresh and SSE notifications merge into one follow-up');
  assert.equal(store.getInFlightSnapshotCount(), 1);
  assert.ok(store.getInFlightSnapshotCount() <= 1);

  secondRequest.resolve(snapshot(2));
  await starting;
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(fetchCount, 2);
  assert.equal(store.getInFlightSnapshotCount(), 0);
  assert.equal(maxInFlight, 1);
  assert.ok(store.getInFlightSnapshotCount() <= 1);
  store.stop();
});

test('incremental snapshot deltas merge by job_id and never wipe historical jobs on an empty delta', async () => {
  const requestedSince: Array<number | undefined> = [];
  const responses: AppSnapshot[] = [
    snapshotWithJobs(1, [jobSummary('job-a', 'succeeded'), jobSummary('job-b', 'running')], 2),
    snapshotWithJobs(1, [], 2),
    snapshotWithJobs(2, [jobSummary('job-b', 'succeeded', 2)], 2),
  ];
  const transport = fakeTransport({
    fetchSnapshot: async (sinceVersion?: number) => {
      requestedSince.push(sinceVersion);
      const next = responses[requestedSince.length - 1];
      assert.ok(next, 'snapshot polled more times than the fixture provides');
      return next;
    },
  });
  const store = new DashboardStore(transport);

  await store.refreshSnapshotNow();
  assert.equal(store.getState().snapshot?.snapshot_version, 1);
  assert.equal(store.getState().snapshot?.jobs.length, 2);
  assert.equal(store.getState().snapshot?.totals.total_jobs, 2);

  await store.refreshSnapshotNow();
  assert.equal(requestedSince[1], 1, 'second poll must be incremental, asking for changes since v1');
  assert.equal(store.getState().snapshot?.snapshot_version, 1);
  assert.deepEqual(
    store.getState().snapshot?.jobs.map(({ job_id }) => job_id),
    ['job-a', 'job-b'],
  );
  assert.equal(
    store.getState().snapshot?.jobs.length,
    2,
    'an empty incremental delta must never wipe the historical job list',
  );

  await store.refreshSnapshotNow();
  assert.equal(requestedSince[2], 1, 'third poll keeps asking for changes since v1');
  const mergedJobs: readonly JobSummaryView[] = store.getState().snapshot?.jobs ?? [];
  assert.deepEqual(mergedJobs.map(({ job_id }) => job_id), ['job-a', 'job-b']);
  assert.equal(
    mergedJobs.find(({ job_id }) => job_id === 'job-a')?.status,
    'succeeded',
    'untouched jobs must be preserved across incremental merges',
  );
  const updatedJob = mergedJobs.find(({ job_id }) => job_id === 'job-b');
  assert.equal(updatedJob?.status, 'succeeded');
  assert.equal(updatedJob?.state_version, 2);
  assert.deepEqual(requestedSince, [undefined, 1, 1]);
  store.stop();
});

const logEntry = (seq: number, label = `seq-${seq}`): JobLogEntry => ({ seq, text: label } as unknown as JobLogEntry);

function logsResponse(entries: readonly JobLogEntry[], nextCursor: number, hasMore = true): AppJobLogsResponse {
  return {
    entries,
    next_cursor: nextCursor,
    has_more: hasMore,
    modified_files: [],
    attempts: [],
  } as unknown as AppJobLogsResponse;
}

test('job log cursor pages merge by ascending seq, deduplicate and stay capped at 512 entries', async () => {
  const cursorRequests: AppJobLogsRequest[] = [];
  const initialDuplicate = logEntry(4, 'original-seq-4');
  const transport = fakeTransport({
    fetchJobLogs: async (request) => {
      cursorRequests.push(request);
      if (cursorRequests.length === 1) return logsResponse([initialDuplicate, logEntry(5), logEntry(6)], 10);
      if (cursorRequests.length === 2) return logsResponse([logEntry(2), logEntry(3), logEntry(4, 'duplicate-seq-4'), logEntry(5)], 20);
      return logsResponse(Array.from({ length: 601 }, (_, seq) => logEntry(seq)), 30, false);
    },
  });
  const store = new DashboardStore(transport, {
    setTimeout: () => 0 as unknown as ReturnType<typeof globalThis.setTimeout>,
    clearTimeout: () => undefined,
  });

  await store.selectJob('job-logs');
  await store.loadMoreJobLogs();
  const merged = store.getState().inspector.entries;
  assert.deepEqual(merged.map((entry) => entry.seq), [2, 3, 4, 5, 6]);
  assert.strictEqual(merged[2], initialDuplicate, 'the first copy of a seq remains authoritative');

  await store.loadMoreJobLogs();
  const capped = store.getState().inspector.entries;
  assert.equal(capped.length, UI_MAX_LOG_ENTRIES);
  assert.equal(capped.length, 512);
  assert.deepEqual(capped.map((entry) => entry.seq), Array.from({ length: 512 }, (_, index) => index + 89));
  assert.ok(capped.length <= UI_MAX_LOG_ENTRIES);
  assert.deepEqual(cursorRequests.map(({ cursor }) => cursor), [undefined, 10, 20]);
  store.stop();
});

function config(version: number, maxConcurrent: number, ui?: UiSafeConfig['ui']): UiSafeConfig {
  return {
    config_version: version,
    language: 'zh-CN',
    global_max_concurrent: maxConcurrent,
    max_nesting_depth: 3,
    strict_hard_sandbox: false,
    ledger_retention_days: 30,
    daemon: {},
    codex: {},
    auto_resume: {},
    channels: {},
    allowlist: [],
    ...(ui ? { ui } : {}),
  } as unknown as UiSafeConfig;
}

test('409 CONFIG_VERSION_CONFLICT preserves the draft until explicit conflict reload', async () => {
  const original = config(1, 2);
  const latest = config(2, 4);
  const transport = fakeTransport({
    fetchConfig: async () => ({ config: original, engines: [] } as unknown as AppConfigView),
    saveConfig: async () => {
      throw new DashboardTransportError('CONFIG_VERSION_CONFLICT', 'configuration changed', 409, { serverConfig: latest });
    },
  });
  const store = new DashboardStore(transport);

  await store.loadConfig();
  store.updateConfigDraft((draft) => ({ ...draft, global_max_concurrent: 9 }));
  const unsavedDraft = store.getState().configDraft;
  assert.equal(store.getState().configDirty, true);
  assert.equal(unsavedDraft?.global_max_concurrent, 9);

  assert.equal(await store.saveConfigDraft(), false);
  assert.equal(store.getState().configConflict?.serverConfig, latest);
  assert.strictEqual(store.getState().configDraft, unsavedDraft);
  assert.equal(store.getState().configDraft?.global_max_concurrent, 9);
  assert.equal(store.getState().configDirty, true);

  await store.resolveConfigConflictReload();
  assert.strictEqual(store.getState().configDraft, latest);
  assert.equal(store.getState().configDraft?.config_version, 2);
  assert.equal(store.getState().configDraft?.global_max_concurrent, 4);
  assert.equal(store.getState().configDirty, false);
  assert.equal(store.getState().configConflict, null);
  store.stop();
});

interface FakeTimer {
  readonly callback: () => void;
  readonly delay: number;
}

/** Deterministic timer harness so no test waits on a real 350 ms debounce. */
function fakeTimers() {
  let nextId = 1;
  const pending = new Map<number, FakeTimer>();
  const scheduled: number[] = [];
  const cleared: number[] = [];

  return {
    pending,
    scheduled,
    cleared,
    setTimeout: (callback: () => void, delay: number) => {
      const id = nextId;
      nextId += 1;
      pending.set(id, { callback, delay });
      scheduled.push(id);
      return id as unknown as ReturnType<typeof globalThis.setTimeout>;
    },
    clearTimeout: (timer: ReturnType<typeof globalThis.setTimeout>) => {
      const id = timer as unknown as number;
      cleared.push(id);
      pending.delete(id);
    },
    drain: (): FakeTimer[] => {
      const due = [...pending.values()];
      pending.clear();
      return due;
    },
  };
}

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (predicate()) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  assert.fail(`timed out waiting for ${label}`);
}

test('loadConfig syncs ui preferences and rapid patchConfigImmediate edits coalesce into one debounced ui save', async () => {
  const timers = fakeTimers();
  const initialUi = {
    theme: 'dark' as const,
    beam_enabled: false,
    beam_palette: 'neon' as const,
    beam_speed: 1.75,
  };
  const original = config(1, 2, { ...initialUi });
  const saveRequests: AppSaveConfigRequest[] = [];
  const transport = fakeTransport({
    fetchConfig: async () => ({ config: original, engines: [] } as unknown as AppConfigView),
    saveConfig: async (request) => {
      saveRequests.push(request);
      return {
        config: {
          ...original,
          config_version: 2,
          ui: {
            theme: request.patch.ui?.theme ?? initialUi.theme,
            beam_enabled: request.patch.ui?.beam_enabled ?? initialUi.beam_enabled,
            beam_palette: request.patch.ui?.beam_palette ?? initialUi.beam_palette,
            beam_speed: request.patch.ui?.beam_speed ?? initialUi.beam_speed,
          },
        },
      };
    },
  });
  const store = new DashboardStore(transport, {
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
  });

  await store.loadConfig();
  assert.equal(store.getState().theme, 'dark');
  assert.equal(store.getState().beamEnabled, false);
  assert.equal(store.getState().beamPalette, 'neon');
  assert.equal(store.getState().beamSpeed, 1.75);
  assert.equal(store.getState().autoSaveStatus, 'idle');

  const edits: Array<(draft: UiSafeConfig) => UiSafeConfig> = [
    (draft) => ({ ...draft, ui: { ...(draft.ui ?? initialUi), theme: 'light' } }),
    (draft) => ({ ...draft, ui: { ...(draft.ui ?? initialUi), beam_enabled: true } }),
    (draft) => ({ ...draft, ui: { ...(draft.ui ?? initialUi), beam_palette: 'aurora' } }),
    (draft) => ({ ...draft, ui: { ...(draft.ui ?? initialUi), beam_speed: 1.5 } }),
  ];
  for (const edit of edits) store.patchConfigImmediate(edit);

  assert.equal(timers.pending.size, 1, 'rapid edits must leave exactly one live debounce timer');
  assert.equal(timers.scheduled.length, edits.length);
  assert.equal(timers.cleared.length, edits.length - 1);
  assert.deepEqual([...timers.pending.values()].map(({ delay }) => delay), [UI_AUTOSAVE_DEBOUNCE_MS]);
  assert.equal(saveRequests.length, 0, 'nothing may be persisted before the debounce elapses');

  for (const { callback } of timers.drain()) callback();
  await waitFor(() => saveRequests.length > 0, 'the debounced saveConfig RPC');

  assert.equal(saveRequests.length, 1, 'coalesced edits must issue exactly one saveConfig RPC');
  const savedRequest = saveRequests[0];
  assert.ok(savedRequest);
  assert.equal(savedRequest.config_version, 1);
  assert.deepEqual(savedRequest.patch, {
    ui: { theme: 'light', beam_enabled: true, beam_palette: 'aurora', beam_speed: 1.5 },
  });

  await waitFor(() => store.getState().autoSaveStatus === 'saved', 'autoSaveStatus to become saved');
  assert.equal(store.getState().autoSaveStatus, 'saved');
  assert.equal(store.getState().configDirty, false);
  assert.equal(store.getState().theme, 'light');
  assert.equal(store.getState().beamEnabled, true);
  assert.equal(store.getState().configDraft?.config_version, 2);
  store.stop();
});

function threadDetail(jobId: string): AppThreadDetailResponse {
  return {
    focus_job_id: jobId,
    engine: 'dsh',
    total_turns: 1,
    turn_offset: 0,
    has_more_turns: false,
    turns: [
      {
        turn_index: 1,
        job_id: jobId,
        batch_id: 'batch-1',
        name: jobId,
        engine: 'dsh',
        model: 'mock-model',
        channel: 'dsh',
        status: 'succeeded',
        cwd: '/tmp',
        permission_mode: 'read-only',
        readonly_tier: 1,
        write_paths: [],
        prompt: `prompt of ${jobId}`,
        steps: [{ id: 'step-1', kind: 'thinking', title: 'Thinking', summary: 'Looking at the workspace.' }],
        attempts_count: 1,
        created_at: '2026-01-01T00:00:00.000Z',
        final_answer: `answer of ${jobId}`,
        modified_files: [],
      },
    ],
  };
}

const EMPTY_THREAD_DETAIL = { jobId: null, data: null, loading: false, error: null };

test('DashboardStore opens on the transcript tab in auto layout and publishes layout changes to subscribers', () => {
  const store = new DashboardStore(fakeTransport());
  assert.equal(store.getState().inspectorTab, 'transcript');
  assert.equal(store.getState().layoutMode, 'auto');
  assert.deepEqual(store.getState().threadDetail, EMPTY_THREAD_DETAIL);
  assert.equal(store.getState().actionFeedback, null);

  const published: Array<{ layout: DashboardLayoutMode; tab: string }> = [];
  store.subscribe((state) => published.push({ layout: state.layoutMode, tab: state.inspectorTab }));
  store.setLayoutMode('companion');
  store.setLayoutMode('full');
  store.setInspectorTab('logs');
  // Every state change is published as a whole, and switching the inspector tab never changes the layout.
  assert.deepEqual(published, [
    { layout: 'companion', tab: 'transcript' },
    { layout: 'full', tab: 'transcript' },
    { layout: 'full', tab: 'logs' },
  ]);
  assert.equal(store.getState().layoutMode, 'full');
  assert.equal(store.getState().inspectorTab, 'logs');
  store.stop();
});

test('selectJob fetches the thread detail for the selected job and refreshThreadDetail fetches it again', async () => {
  const requests: AppThreadDetailRequest[] = [];
  const store = new DashboardStore(fakeTransport({
    fetchThreadDetail: async (request) => {
      requests.push(request);
      return threadDetail(request.job_id);
    },
  }));

  await store.selectJob('job-a');
  assert.deepEqual(requests, [{ job_id: 'job-a' }]);
  assert.equal(store.getState().inspector.jobId, 'job-a');
  assert.deepEqual(store.getState().threadDetail, { jobId: 'job-a', data: threadDetail('job-a'), loading: false, error: null });

  await store.refreshThreadDetail();
  assert.deepEqual(requests, [{ job_id: 'job-a' }, { job_id: 'job-a' }]);
  assert.equal(store.getState().threadDetail.data?.turns[0]?.final_answer, 'answer of job-a');

  await store.selectJob(null);
  assert.equal(requests.length, 2, 'clearing the selection must not fetch anything');
  assert.deepEqual(store.getState().threadDetail, EMPTY_THREAD_DETAIL);
  assert.equal(store.getState().inspector.jobId, null);
  store.stop();
});

test('a slow thread-detail response never overwrites the job selected afterwards', async () => {
  const slow = deferred<AppThreadDetailResponse>();
  const store = new DashboardStore(fakeTransport({
    fetchThreadDetail: (request) => (request.job_id === 'job-slow' ? slow.promise : Promise.resolve(threadDetail(request.job_id))),
  }));

  const slowSelection = store.selectJob('job-slow');
  await waitFor(() => store.getState().threadDetail.loading, 'the slow thread request to start');
  await store.selectJob('job-fast');
  assert.equal(store.getState().threadDetail.data?.focus_job_id, 'job-fast');

  slow.resolve(threadDetail('job-slow'));
  await slowSelection;
  assert.equal(store.getState().threadDetail.jobId, 'job-fast');
  assert.equal(store.getState().threadDetail.data?.focus_job_id, 'job-fast');
  assert.equal(store.getState().threadDetail.loading, false);
  assert.equal(store.getState().threadDetail.error, null);
  store.stop();
});

test('thread detail reports transport failures in state and stays empty when the transport cannot serve it', async () => {
  const failing = new DashboardStore(fakeTransport({
    fetchThreadDetail: async () => {
      throw new Error('daemon unavailable');
    },
  }));
  await failing.selectJob('job-a');
  assert.deepEqual(failing.getState().threadDetail, { jobId: 'job-a', data: null, loading: false, error: 'daemon unavailable' });
  failing.stop();

  // A transport built before the method existed, or one whose daemon never serves thread detail.
  const withoutThreadDetail: Partial<IDashboardTransport> = { ...fakeTransport() };
  delete withoutThreadDetail.fetchThreadDetail;
  const unsupported = new DashboardStore(withoutThreadDetail as IDashboardTransport);
  await unsupported.selectJob('job-b');
  assert.equal(unsupported.getState().inspector.jobId, 'job-b');
  assert.deepEqual(unsupported.getState().threadDetail, { jobId: 'job-b', data: null, loading: false, error: null });
  unsupported.stop();
});

test('attachToHostContext forwards label and text verbatim and reports acceptance, refusal and host errors', async () => {
  const forwarded: Array<{ readonly label: string; readonly text: string }> = [];
  let behaviour: 'accept' | 'refuse' | 'throw' = 'accept';
  const store = new DashboardStore(fakeTransport({
    canAttachHostContext: () => true,
    attachHostContext: async (input) => {
      forwarded.push({ label: input.label, text: input.text });
      if (behaviour === 'throw') throw new Error('host rejected the context');
      return behaviour === 'accept';
    },
  }));
  assert.equal(store.canAttachHostContext(), true);

  const text = 'line one\nline "quoted" \\ backslash ${not a template}';
  assert.equal(await store.attachToHostContext('Thread transcript', text), true);
  assert.deepEqual(forwarded, [{ label: 'Thread transcript', text }]);
  const accepted = store.getState().actionFeedback;
  assert.equal(accepted?.ok, true);
  assert.ok(typeof accepted?.message === 'string' && accepted.message.length > 0);

  behaviour = 'refuse';
  assert.equal(await store.attachToHostContext('Thread transcript', text), false);
  const refused = store.getState().actionFeedback;
  assert.equal(refused?.ok, false);
  assert.ok(typeof refused?.message === 'string' && refused.message.length > 0);
  assert.notDeepEqual(refused, accepted);

  behaviour = 'throw';
  assert.equal(await store.attachToHostContext('Thread transcript', text), false);
  assert.deepEqual(store.getState().actionFeedback, { ok: false, message: 'host rejected the context' });
  assert.equal(forwarded.length, 3);

  // Blank text is refused locally: the host is never contacted.
  assert.equal(await store.attachToHostContext('Thread transcript', '   \n '), false);
  assert.equal(forwarded.length, 3);
  const blank = store.getState().actionFeedback;
  assert.equal(blank?.ok, false);
  assert.ok(typeof blank?.message === 'string' && blank.message.length > 0);
  store.stop();
});

test('attachToHostContext degrades to a local refusal when the transport cannot attach', async () => {
  const withoutAttach = new DashboardStore(fakeTransport({ canAttachHostContext: () => true }));
  assert.equal(withoutAttach.canAttachHostContext(), true);
  assert.equal(await withoutAttach.attachToHostContext('label', 'text'), false);
  const missing = withoutAttach.getState().actionFeedback;
  assert.equal(missing?.ok, false);
  assert.ok(typeof missing?.message === 'string' && missing.message.length > 0);
  withoutAttach.stop();

  const plain = new DashboardStore(fakeTransport());
  assert.equal(plain.canAttachHostContext(), false);
  assert.equal(await plain.attachToHostContext('label', 'text'), false);
  plain.stop();

  const broken = new DashboardStore(fakeTransport({
    canAttachHostContext: () => {
      throw new Error('capabilities unavailable');
    },
  }));
  assert.equal(broken.canAttachHostContext(), false);
  broken.stop();
});

test('web transport fetchThreadDetail authenticates the request and unwraps the thread payload', async () => {
  const requests: Array<{ url: string; init: RequestInit }> = [];
  let rejectNext = false;
  const transport = new WebLoopbackDashboardTransport({
    location: { hash: '#code=test123', pathname: '/dashboard', search: '' },
    history: { replaceState: () => undefined },
    eventSourceFactory: null,
    fetchImpl: async (url, init) => {
      requests.push({ url, init });
      if (url === '/auth/exchange') {
        return response(200, { data: { bearerToken: 'memory-token' } });
      }
      const [path, query = ''] = url.split('?');
      assert.equal(path, '/api/v1/app/thread-detail');
      // The request method is an internal choice; only the path, arguments and token are part of the contract.
      const raw = init.method === 'GET'
        ? Object.fromEntries(new URLSearchParams(query))
        : (JSON.parse(String(init.body)) as Record<string, unknown>);
      const args = Object.fromEntries(Object.entries(raw).map(([key, value]) => [key, String(value)]));
      assert.deepEqual(args, { job_id: 'job-a', turn_offset: '2' });
      assert.equal((init.headers as Record<string, string>)['x-sadock-token'], 'memory-token');
      return rejectNext
        ? response(404, { error: { code: 'NOT_FOUND', message: 'unknown job' } })
        : response(200, { data: threadDetail('job-a') });
    },
  });
  await transport.connect();
  assert.equal(transport.getAuthState(), 'authenticated');

  assert.deepEqual(await transport.fetchThreadDetail({ job_id: 'job-a', turn_offset: 2 }), threadDetail('job-a'));
  rejectNext = true;
  await assert.rejects(transport.fetchThreadDetail({ job_id: 'job-a', turn_offset: 2 }), { code: 'NOT_FOUND', status: 404 });
  assert.equal(requests.length, 3, 'auth exchange plus exactly one request per call');
  transport.dispose();
});

test('web transport probeEngines forwards verify_sandbox/force_refresh/codex_model and omits blank codex_model', async () => {
  const probeCalls: Array<{ body: unknown; hasSignal: boolean }> = [];
  const engines: EngineProbeInfo[] = [
    {
      engine: 'codex',
      available: true,
      source: 'path',
      readonly_tier: 1,
      sandbox_verified: true,
      sandbox_cached: false,
      sandbox_probed_at: '2026-01-01T00:00:00.000Z',
      sandbox_probe_model: 'fast-model',
    },
  ];
  const transport = new WebLoopbackDashboardTransport({
    location: { hash: '#code=probe-code', pathname: '/', search: '' },
    history: { replaceState: () => undefined },
    eventSourceFactory: null,
    fetchImpl: async (url, init) => {
      if (url === '/auth/exchange') return response(200, { data: { token: 'probe-token' } });
      if (url === '/api/v1/app/probe-engines') {
        assert.equal(init.method, 'POST');
        probeCalls.push({ body: JSON.parse(String(init.body)), hasSignal: init.signal !== undefined });
        return response(200, { data: { engines } });
      }
      throw new Error(`Unexpected request: ${url}`);
    },
  });

  await transport.connect();
  const fastResult = await transport.probeEngines();
  assert.equal(fastResult.engines.length, 1);

  await transport.probeEngines({ verify_sandbox: true, force_refresh: true, codex_model: '  fast-model  ' });
  await transport.probeEngines({ verify_sandbox: true, codex_model: '   ' });

  assert.deepEqual(probeCalls, [
    { body: {}, hasSignal: false },
    { body: { verify_sandbox: true, force_refresh: true, codex_model: 'fast-model' }, hasSignal: true },
    { body: { verify_sandbox: true }, hasSignal: true },
  ]);
  transport.dispose();
});

test('AGY MCP transport extends callServerTool timeout when verify_sandbox is true', async () => {
  const calls: Array<{ params: unknown; options: unknown }> = [];
  const engines: EngineProbeInfo[] = [
    { engine: 'codex', available: true, source: 'path', readonly_tier: 1, sandbox_verified: true, sandbox_cached: false },
  ];
  const fakeApp = {
    connect: async () => undefined,
    close: async () => undefined,
    getHostContext: () => undefined,
    getHostCapabilities: () => undefined,
    callServerTool: async (params: unknown, options?: unknown) => {
      calls.push({ params, options });
      return { isError: false, content: [], structuredContent: { engines } };
    },
  };
  const transport = new AgyMcpDashboardTransport({ createApp: () => fakeApp as never });
  await transport.connect();

  await transport.probeEngines();
  await transport.probeEngines({ verify_sandbox: true, force_refresh: true, codex_model: 'model-a' });

  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], {
    params: { name: 'app_probe_engines', arguments: {} },
    options: undefined,
  });
  assert.deepEqual(calls[1], {
    params: {
      name: 'app_probe_engines',
      arguments: { verify_sandbox: true, force_refresh: true, codex_model: 'model-a' },
    },
    options: { timeout: UI_SANDBOX_PROBE_TIMEOUT_MS },
  });
  assert.ok(UI_SANDBOX_PROBE_TIMEOUT_MS >= 240_000, 'sandbox verification timeout must exceed 240s dual-round ceiling');
  transport.dispose();
});

test('DashboardStore verifyCodexSandbox runs asynchronously without blocking actions, updates engines, and reports pass/degraded/error', async () => {
  const probeCalls: Array<AppProbeEnginesRequest | undefined> = [];
  const pendingProbe = deferred<AppProbeEnginesResponse>();
  let mode: 'pending' | 'degraded' | 'throw' = 'pending';

  const initialCodex: EngineProbeInfo = {
    engine: 'codex',
    available: true,
    source: 'path',
    readonly_tier: 3,
    sandbox_verified: false,
    sandbox_cached: false,
  };
  const verifiedCodex: EngineProbeInfo = {
    engine: 'codex',
    available: true,
    source: 'path',
    readonly_tier: 1,
    sandbox_verified: true,
    sandbox_cached: false,
    sandbox_probed_at: '2026-01-01T10:00:00.000Z',
    sandbox_probe_model: 'fast-model',
  };
  const degradedCodex: EngineProbeInfo = {
    engine: 'codex',
    available: true,
    source: 'path',
    readonly_tier: 3,
    sandbox_verified: false,
    sandbox_cached: false,
    sandbox_probed_at: '2026-01-01T10:05:00.000Z',
    sandbox_warning: 'Probe timed out on round 2',
  };

  const store = new DashboardStore(fakeTransport({
    fetchConfig: async () => ({ config: config(1, 4), engines: [initialCodex] } as unknown as AppConfigView),
    probeEngines: async (req) => {
      probeCalls.push(req);
      if (mode === 'pending') return pendingProbe.promise;
      if (mode === 'degraded') return { engines: [degradedCodex] };
      throw new Error('daemon socket reset');
    },
  }));

  await store.loadConfig();
  assert.equal(store.getState().verifyingSandbox, false);

  const running = store.verifyCodexSandbox(' fast-model ');
  assert.equal(store.getState().verifyingSandbox, true);
  assert.equal(store.getState().probingEngines, false, 'sandbox verify keeps independent async flag');
  assert.equal(store.getState().actionInFlight, null, 'sandbox verify must not block job/breaker actions');
  assert.equal(await store.verifyCodexSandbox('model-b'), false, 'duplicate concurrent verify calls are ignored');
  assert.equal(probeCalls.length, 1);

  pendingProbe.resolve({ engines: [verifiedCodex] });
  assert.equal(await running, true);
  assert.equal(store.getState().verifyingSandbox, false);
  assert.deepEqual(store.getState().configView?.engines, [verifiedCodex]);
  assert.deepEqual(store.getState().actionFeedback, { ok: true, message: 'verify_sandbox_passed' });
  assert.deepEqual(probeCalls[0], { verify_sandbox: true, force_refresh: true, codex_model: 'fast-model' });

  mode = 'degraded';
  assert.equal(await store.verifyCodexSandbox('   '), false);
  assert.deepEqual(probeCalls[1], { verify_sandbox: true, force_refresh: true });
  assert.deepEqual(store.getState().configView?.engines, [degradedCodex]);
  assert.deepEqual(store.getState().actionFeedback, { ok: false, message: 'Probe timed out on round 2' });

  mode = 'throw';
  assert.equal(await store.verifyCodexSandbox(), false);
  assert.equal(store.getState().verifyingSandbox, false);
  assert.deepEqual(store.getState().actionFeedback, { ok: false, message: 'daemon socket reset' });
  store.stop();
});

test('DashboardStore codex.probe_model saves trimmed values and emits probe_model: null when cleared', async () => {
  const savedRequests: AppSaveConfigRequest[] = [];
  let current: UiSafeConfig = {
    ...config(1, 4),
    codex: { default_mode: 'exec', probe_model: 'model-a' },
  };

  const store = new DashboardStore(fakeTransport({
    fetchConfig: async () => ({ config: current, engines: [] } as unknown as AppConfigView),
    saveConfig: async (req) => {
      // Every emitted patch must satisfy the Wave 1 Zod contract strictly.
      UiSafeConfigPatchSchema.parse(req.patch);
      savedRequests.push(req);
      const nextCodex = { ...current.codex, ...req.patch.codex };
      if (nextCodex.probe_model === null) delete nextCodex.probe_model;
      current = {
        ...current,
        config_version: current.config_version + 1,
        codex: nextCodex as UiSafeConfig['codex'],
      };
      return { config: current };
    },
  }));

  await store.loadConfig();
  // Clearing an existing probe_model to empty string must send probe_model: null.
  store.updateConfigDraft((draft) => ({
    ...draft,
    codex: { ...draft.codex, probe_model: '' },
  }));
  assert.equal(store.getState().configDirty, true);
  assert.equal(await store.saveConfigDraft(), true);
  assert.deepEqual(savedRequests[0]?.patch, {
    codex: { default_mode: 'exec', probe_model: null },
  });
  assert.equal(store.getState().configDraft?.codex.probe_model, undefined);

  // Typing spaces when already unset must stay clean and never trigger an empty-string save.
  store.updateConfigDraft((draft) => ({
    ...draft,
    codex: { ...draft.codex, probe_model: '   ' },
  }));
  assert.equal(store.getState().configDirty, false);
  assert.equal(await store.saveConfigDraft(), true);
  assert.equal(savedRequests.length, 1);

  // Setting a non-blank value trims whitespace before saving.
  store.updateConfigDraft((draft) => ({
    ...draft,
    codex: { ...draft.codex, probe_model: '  fast-model  ' },
  }));
  assert.equal(store.getState().configDirty, true);
  assert.equal(await store.saveConfigDraft(), true);
  assert.deepEqual(savedRequests[1]?.patch, {
    codex: { default_mode: 'exec', probe_model: 'fast-model' },
  });
  assert.equal(store.getState().configDraft?.codex.probe_model, 'fast-model');
  store.stop();
});
