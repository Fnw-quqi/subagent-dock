/**
 * Red-team slice m4-rt-lifecycle-sse: daemon lifecycle (port fallback, spawn-lock race, idle
 * shutdown, bridge leases, reconnect) and the SSE frame contract. Every test owns a mkdtemp
 * home and runs the daemon in-process; homeDir/homePaths is always passed explicitly, so the
 * real ~/.subagent-dock is never touched.
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { get, type ClientRequest, type IncomingMessage } from 'node:http';
import { createServer, type AddressInfo, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { HttpDaemonClient } from '../../src/daemon/client.js';
import type { IDaemonRpcClient, RunningDaemonServerHandle, StartDaemonServerOptions } from '../../src/daemon/contracts.js';
import { ensureDaemonRunning } from '../../src/daemon/launcher.js';
import { startSadockDaemon } from '../../src/daemon/server.js';
import { APP_TOOL_SCHEMAS, DAEMON_ROUTES, DEFAULT_DAEMON_HOST, HostKindSchema, VERSION } from '../../src/shared/index.js';
import { resolveHomePaths } from '../../src/storage/index.js';

const IDLE_MS = 150;
const LONG_IDLE_MS = 30_000;
const WAIT_MS = 5_000;

// Lease behaviour must not depend on the host kind: use the first one the contract accepts.
const [BRIDGE_HOST] = HostKindSchema.options;
assert.ok(BRIDGE_HOST !== undefined, 'HostKindSchema must expose at least one host kind');

/** node:test has no default timeout, so every "wait for the daemon" gets an explicit one. */
function withTimeout<T>(promise: Promise<T>, label: string, ms = WAIT_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Timed out after ${ms}ms waiting for ${label}`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

interface DaemonRig {
  readonly statePath: string;
  readonly tokenPath: string;
  readonly handles: RunningDaemonServerHandle[];
  /** How many times the in-process spawn hook started a daemon. */
  spawns: number;
  /** Starts a daemon in-process on an ephemeral port inside the temp home. */
  start(options: StartDaemonServerOptions): Promise<RunningDaemonServerHandle>;
  /** ensureDaemonRunning against the same temp home; spawns run in-process and are counted. */
  ensure(fetchImpl?: typeof fetch): Promise<IDaemonRpcClient>;
  client(handle: RunningDaemonServerHandle): HttpDaemonClient;
  dispose(): Promise<void>;
}

function createRig(): DaemonRig {
  const homeDir = mkdtempSync(join(tmpdir(), 'sadock-lifecycle-sse-'));
  const paths = resolveHomePaths(homeDir);
  const rig: DaemonRig = {
    statePath: paths.daemonStatePath,
    tokenPath: paths.daemonTokenPath,
    handles: [],
    spawns: 0,
    async start(options) {
      const handle = await startSadockDaemon({ homeDir, preferredPort: 0, ...options });
      rig.handles.push(handle);
      return handle;
    },
    async ensure(fetchImpl) {
      return ensureDaemonRunning({
        homeDir,
        idleShutdownMs: LONG_IDLE_MS,
        ...(fetchImpl !== undefined ? { fetchImpl } : {}),
        spawnDaemonProcess: async (args) => {
          rig.spawns += 1;
          await rig.start({ homePaths: args.homePaths, idleShutdownMs: args.idleShutdownMs });
        },
      });
    },
    client: (handle) =>
      new HttpDaemonClient({ baseUrl: handle.info.base_url, token: handle.token, info: handle.info }),
    async dispose() {
      await Promise.all(rig.handles.map((handle) => handle.shutdown().catch(() => undefined)));
      rmSync(homeDir, { recursive: true, force: true });
    },
  };
  return rig;
}

interface SseFrame {
  readonly event: string;
  readonly data: string;
}

interface SseTracker {
  readonly frames: readonly SseFrame[];
  /** Number of comment blocks (`: keepalive`) received so far. */
  readonly comments: number;
  /** Resolves with every frame once the server closes the stream. */
  readonly done: Promise<readonly SseFrame[]>;
  /** First `event` frame at or after index `from`; rejects if the stream closes first. */
  waitFor(event: string, from?: number): Promise<SseFrame>;
}

/** Parses an SSE response incrementally, so frames can be read while the stream stays open. */
function trackSse(res: IncomingMessage): SseTracker {
  const frames: SseFrame[] = [];
  const listeners: Array<() => void> = [];
  let pending = '';
  let commentCount = 0;
  let closed = false;
  const notify = () => {
    for (const listener of listeners.splice(0)) listener();
  };
  res.setEncoding('utf8');
  res.on('data', (chunk: string) => {
    pending += chunk;
    for (let cut = pending.indexOf('\n\n'); cut !== -1; cut = pending.indexOf('\n\n')) {
      const block = pending.slice(0, cut);
      pending = pending.slice(cut + 2);
      const event = /^event: (\S+)$/m.exec(block)?.[1];
      if (event === undefined) {
        if (block.startsWith(':')) commentCount += 1;
        continue;
      }
      const data = block.split('\n').filter((line) => line.startsWith('data: ')).map((line) => line.slice(6));
      frames.push({ event, data: data.join('\n') });
    }
    notify();
  });
  const done = new Promise<readonly SseFrame[]>((resolve) => {
    res.once('close', () => {
      closed = true;
      notify();
      resolve([...frames]);
    });
  });
  return {
    frames,
    done,
    get comments() {
      return commentCount;
    },
    async waitFor(event, from = 0) {
      for (;;) {
        const index = frames.findIndex((frame, at) => at >= from && frame.event === event);
        if (index !== -1) return frames[index] as SseFrame;
        if (closed) throw new Error(`SSE stream closed before event: ${event}`);
        await new Promise<void>((resolve) => {
          listeners.push(resolve);
        });
      }
    },
  };
}

/** Opens `GET <DAEMON_ROUTES.SSE_EVENTS>?ticket=...` and keeps the long connection open. */
function openSse(baseUrl: string, ticket: string): Promise<{ req: ClientRequest; tracker: SseTracker }> {
  const url = `${baseUrl.replace(/\/+$/, '')}${DAEMON_ROUTES.SSE_EVENTS}?ticket=${encodeURIComponent(ticket)}`;
  return new Promise((resolve, reject) => {
    const req = get(url, { agent: false }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error(`SSE handshake failed with HTTP ${res.statusCode}`));
        return;
      }
      resolve({ req, tracker: trackSse(res) });
    });
    req.setTimeout(WAIT_MS, () => req.destroy(new Error('SSE handshake timed out')));
    req.once('error', reject);
  });
}

test('EADDRINUSE: an occupied preferredPort makes the daemon bind another port and record it', async () => {
  const blocker: Server = createServer();
  const rig = createRig();
  try {
    const occupiedPort = await new Promise<number>((resolvePort, rejectPort) => {
      blocker.once('error', rejectPort);
      blocker.listen(0, DEFAULT_DAEMON_HOST, () => {
        resolvePort((blocker.address() as AddressInfo).port);
      });
    });
    const handle = await rig.start({ preferredPort: occupiedPort, idleShutdownMs: LONG_IDLE_MS });

    assert.notEqual(handle.info.port, occupiedPort);
    assert.equal(handle.info.base_url, `http://${DEFAULT_DAEMON_HOST}:${handle.info.port}/`);
    assert.deepEqual(JSON.parse(readFileSync(rig.statePath, 'utf8')), handle.info);
    assert.equal(readFileSync(rig.tokenPath, 'utf8').trim(), handle.token);
    assert.deepEqual(await rig.client(handle).checkHealth(), { ok: true, version: VERSION });
    assert.equal((blocker.address() as AddressInfo).port, occupiedPort);

    await handle.shutdown();
    assert.equal(existsSync(rig.statePath), false, 'daemon.json must be removed');
    assert.equal(existsSync(rig.tokenPath), false, 'daemon.token must be removed');
  } finally {
    await new Promise<void>((resolveClose) => blocker.close(() => resolveClose()));
    await rig.dispose();
  }
});

test('ensureDaemonRunning: five concurrent callers spawn exactly one daemon and all share it', async () => {
  const rig = createRig();
  try {
    const clients = await Promise.all(Array.from({ length: 5 }, () => rig.ensure()));

    assert.equal(rig.spawns, 1, 'the spawn lock must admit exactly one spawner');
    const [daemon] = rig.handles;
    assert.ok(daemon !== undefined);
    assert.equal(rig.handles.length, 1);
    for (const client of clients) {
      assert.deepEqual(await client.checkHealth(), { ok: true, version: VERSION });
      assert.deepEqual(await client.getDaemonInfo(), daemon.info);
      const config = await client.appGetConfig();
      assert.ok(config !== null && typeof config === 'object', 'the shared token must authenticate');
    }
  } finally {
    await rig.dispose();
  }
});

test('passive SSE never resets the idle timer; idle shutdown emits daemon_stopping and cleans up', async () => {
  const rig = createRig();
  let sse: ClientRequest | undefined;
  try {
    let stopped = 0;
    const handle = await rig.start({ idleShutdownMs: IDLE_MS, sseKeepaliveMs: 40, onStopped: () => stopped++ });
    const client = rig.client(handle);
    const stream = await openSse(handle.info.base_url, (await client.mintSseTicket()).ticket);
    const tracker = stream.tracker;
    sse = stream.req;
    const snapshot = await withTimeout(tracker.waitFor('snapshot'), 'event: snapshot');
    assert.equal(typeof JSON.parse(snapshot.data), 'object');

    // A state change (config save) must be pushed to the already-open stream.
    const seen = tracker.frames.length;
    const current = await client.appGetConfig();
    const configVersion = current.config.config_version;
    const saveRequest = APP_TOOL_SCHEMAS.app_save_config.input.parse({ config_version: configVersion, patch: {} });
    await handle.orchestrator.appSaveConfig(saveRequest);
    const stateChange = await withTimeout(tracker.waitFor('state_change', seen), 'event: state_change');
    assert.equal(typeof JSON.parse(stateChange.data), 'object');

    // No authenticated RPC and no lease from here on: the open stream must not keep it alive.
    const frames = await withTimeout(tracker.done, 'SSE stream close after idle shutdown');
    await withTimeout(handle.waitForStop(), 'idle shutdown');

    const events = frames.map((frame) => frame.event);
    const last = frames[frames.length - 1];
    assert.equal(events[0], 'snapshot');
    assert.ok(events.includes('state_change'));
    assert.ok(last !== undefined);
    assert.equal(last.event, 'daemon_stopping', 'daemon_stopping must be the final frame');
    assert.deepEqual(JSON.parse(last.data), { reason: 'idle_shutdown' });
    assert.equal(events.filter((event) => event === 'daemon_stopping').length, 1);
    assert.ok(tracker.comments >= 1, 'keepalive comments were flowing while the daemon went idle');
    assert.equal(stopped, 1);
    assert.equal(existsSync(rig.statePath), false, 'daemon.json must be removed');
    assert.equal(existsSync(rig.tokenPath), false, 'daemon.token must be removed');
    await assert.rejects(client.checkHealth(), { code: 'DAEMON_UNAVAILABLE' }, 'port must be closed');
  } finally {
    sse?.destroy();
    await rig.dispose();
  }
});

test('bridge lease: a lease holds the daemon past the idle window until it is released', async () => {
  const rig = createRig();
  try {
    const TTL_MS = 5_000;
    const handle = await rig.start({ idleShutdownMs: IDLE_MS, bridgeLeaseTtlMs: TTL_MS });
    const client = rig.client(handle);
    const lease = { bridge_id: 'bridge-1', host: BRIDGE_HOST, pid: process.pid };

    const before = Date.now();
    const granted = await client.renewBridgeLease(lease);
    assert.equal(granted.bridge_id, 'bridge-1');
    assert.ok(before + TTL_MS <= granted.expires_at_ms);
    assert.ok(granted.expires_at_ms <= Date.now() + TTL_MS);

    // Three idle windows without a single authenticated RPC: only the lease keeps the daemon.
    await sleep(IDLE_MS * 3);
    assert.equal((await client.checkHealth()).ok, true, 'the lease must hold the daemon open');
    assert.equal(existsSync(rig.statePath), true);

    await client.releaseBridgeLease('bridge-1');
    await withTimeout(handle.waitForStop(), 'idle shutdown after lease release', 2_000);
    assert.equal(existsSync(rig.statePath), false, 'daemon.json must be removed');
    assert.equal(existsSync(rig.tokenPath), false, 'daemon.token must be removed');
  } finally {
    await rig.dispose();
  }
});

test('bridge lease: renewal extends the lease and an expired lease no longer pins the daemon', async () => {
  const rig = createRig();
  try {
    const TTL_MS = IDLE_MS * 4;
    const handle = await rig.start({ idleShutdownMs: IDLE_MS, bridgeLeaseTtlMs: TTL_MS });
    const client = rig.client(handle);
    const lease = { bridge_id: 'bridge-renewed', host: BRIDGE_HOST, pid: process.pid };

    const granted = await client.renewBridgeLease(lease);
    await sleep(IDLE_MS);
    const renewed = await client.renewBridgeLease(lease);
    assert.ok(renewed.expires_at_ms - granted.expires_at_ms >= IDLE_MS / 2);

    // Past the first lease's expiry: only the renewed lease still holds the daemon open.
    await sleep(IDLE_MS * 3);
    assert.equal((await client.checkHealth()).ok, true);

    // Nobody renews or releases: expiry alone must let idle shutdown proceed.
    await withTimeout(handle.waitForStop(), 'idle shutdown after the renewed lease expires', 2_000);
    assert.equal(existsSync(rig.statePath), false, 'daemon.json must be removed');
  } finally {
    await rig.dispose();
  }
});

test('ResilientDaemonClient: DAEMON_UNAVAILABLE and refused connections heal transparently', async () => {
  const rig = createRig();
  try {
    // Lets the next HTTP answer look exactly like a daemon that is draining.
    let unavailableResponses = 0;
    const fetchImpl: typeof fetch = async (input, init) => {
      if (unavailableResponses === 0) return fetch(input, init);
      unavailableResponses -= 1;
      const body = JSON.stringify({ error: { code: 'DAEMON_UNAVAILABLE', message: 'Draining.' } });
      return new Response(body, { status: 503, headers: { 'content-type': 'application/json' } });
    };
    const client = await rig.ensure(fetchImpl);
    const [oldDaemon] = rig.handles;
    assert.ok(oldDaemon !== undefined);
    const oldInfo = await client.getDaemonInfo();
    assert.equal(rig.spawns, 1);

    // HTTP 503 DAEMON_UNAVAILABLE: the call is retried on a fresh client of the same daemon.
    unavailableResponses = 1;
    assert.equal(typeof (await client.appGetConfig()), 'object');
    assert.equal(rig.spawns, 1, 'a healthy daemon must not be spawned twice');
    assert.deepEqual(await client.getDaemonInfo(), oldInfo);

    // The old daemon is gone (connection refused): a replacement is spawned, the call succeeds.
    await client.requestShutdown();
    await withTimeout(oldDaemon.waitForStop(), 'old daemon stop');
    assert.equal(rig.spawns, 1);
    assert.equal(typeof (await client.appGetConfig()), 'object');
    assert.equal(rig.spawns, 2, 'the replacement daemon must be spawned exactly once');
    const replacement = rig.handles[1];
    assert.ok(replacement !== undefined);
    assert.deepEqual(await client.getDaemonInfo(), replacement.info);

    // Callers racing on the dead replacement share one reconnect: no spawn storm.
    await client.requestShutdown();
    await withTimeout(replacement.waitForStop(), 'replacement daemon stop');
    const results = await Promise.all([client.appGetConfig(), client.checkHealth(), client.appGetConfig()]);
    assert.deepEqual(results[1], { ok: true, version: VERSION });
    assert.equal(rig.spawns, 3, 'concurrent failures must share a single reconnect');

    // Verify no exponential nesting after multiple reconnects: persistent 503 retries strictly once.
    let attemptsOnPersistent503 = 0;
    unavailableResponses = 10;
    const origCheck = rig.handles[2];
    assert.ok(origCheck !== undefined);
    const countingClient = await ensureDaemonRunning({
      homeDir: rig.handles[2]!.homePaths.homeDir,
      fetchImpl: async (input, init) => {
        const url = String(input);
        if (url.endsWith(DAEMON_ROUTES.APP_SNAPSHOT)) {
          attemptsOnPersistent503 += 1;
          return new Response(
            JSON.stringify({ error: { code: 'DAEMON_UNAVAILABLE', message: 'Draining.' } }),
            { status: 503, headers: { 'content-type': 'application/json' } },
          );
        }
        return fetch(input, init);
      },
    });
    await assert.rejects(countingClient.appSnapshot({}), { code: 'DAEMON_UNAVAILABLE' });
    assert.equal(attemptsOnPersistent503, 2, 'initial attempt + 1 flat retry only');
    await assert.rejects(countingClient.appSnapshot({}), { code: 'DAEMON_UNAVAILABLE' });
    assert.equal(attemptsOnPersistent503, 4, 'second call still retries strictly once (zero nesting)');
  } finally {
    await rig.dispose();
  }
});

test('two-phase idle drain: authenticated RPC arriving during Phase 1 drain latches activity and aborts shutdown', async () => {
  const rig = createRig();
  try {
    let currentMs = 1_700_000_000_000;
    const manualClock = {
      nowMs: () => currentMs,
      nowIso: () => new Date(currentMs).toISOString(),
      setTimer: (delayMs: number, cb: () => void) => {
        const t = setTimeout(cb, delayMs);
        t.unref?.();
        return { cancel: () => clearTimeout(t) };
      },
    };
    let stoppedCount = 0;
    const handle = await rig.start({
      idleShutdownMs: 120,
      clock: manualClock,
      onStopped: () => {
        stoppedCount += 1;
      },
    });
    const rawClient = rig.client(handle);

    // Force server into Phase 1 drain window via internal method while firing an in-turn authenticated RPC:
    currentMs += 500;
    const serverInternal = handle as unknown as {
      draining: boolean;
      evaluateIdleShutdown(): Promise<void>;
    };
    const drainEvalPromise = serverInternal.evaluateIdleShutdown();
    assert.equal(serverInternal.draining, true, 'Phase 1 must enter draining immediately');

    // Authenticated request arriving while draining=true gets 503 DAEMON_UNAVAILABLE AND latches activity:
    await assert.rejects(rawClient.appGetConfig(), { code: 'DAEMON_UNAVAILABLE' });
    await drainEvalPromise;

    // Phase 2 must have seen the latched authenticated activity and aborted shutdown!
    assert.equal(serverInternal.draining, false, 'Phase 2 must abort drain and reopen RPC acceptance');
    assert.equal(stoppedCount, 0);
    assert.equal(existsSync(rig.statePath), true);

    // Immediate retry on the exact same surviving daemon succeeds with 200:
    const recoveredConfig = await rawClient.appGetConfig();
    assert.equal(typeof recoveredConfig.config.config_version, 'number');
  } finally {
    await rig.dispose();
  }
});

test('ResilientDaemonClient reconnects once on UNAUTHORIZED when daemon rotates token on same port', async () => {
  const rig = createRig();
  try {
    const first = await rig.start({});
    const port = first.info.port;
    const client = await ensureDaemonRunning({
      homeDir: first.homePaths.homeDir,
    });
    assert.equal((await client.appGetConfig()).config.config_version >= 1, true);

    await first.shutdown();
    const restarted = await rig.start({ preferredPort: port });
    assert.equal(restarted.info.port, port);
    assert.notEqual(restarted.token, first.token);

    // Client holds stale token from `first`, receives 401 UNAUTHORIZED, refreshes token, and succeeds:
    const recovered = await client.appGetConfig();
    assert.equal(typeof recovered.config.config_version, 'number');
  } finally {
    await rig.dispose();
  }
});

test('HTTP sandbox verification honors config and overrides outside the task pool', async (t) => {
  const rig = createRig();
  t.after(() => rig.dispose());
  const calls: { model?: string | undefined; refresh?: boolean | undefined }[] = [];
  const handle = await rig.start({ idleShutdownMs: LONG_IDLE_MS, drivers: { codex: {
    engine: 'codex',
    async probe(options) {
      if (options?.verifySandbox) calls.push({ model: options.codexModel, refresh: options.forceRefresh });
      return { engine: 'codex', available: true, source: 'path', readonly_tier: 1,
        sandbox_verified: options?.verifySandbox === true, sandbox_probe_model: options?.codexModel };
    },
    async listModels() { return { models: [], non_allowlisted_summary: [] }; },
    async spawnAttempt() { throw new Error('unexpected task'); },
  } } });
  const client = rig.client(handle);
  const { config } = await client.appGetConfig();
  await client.appSaveConfig({ config_version: config.config_version, patch: { codex: { probe_model: 'relay/model-a' } } });
  await client.appProbeEngines({});
  await client.appProbeEngines({ force_refresh: true });
  assert.equal(calls.length, 0);
  const live = await client.appProbeEngines({ verify_sandbox: true });
  assert.equal(live.engines[0]?.sandbox_probe_model, 'relay/model-a');
  await client.appProbeEngines({ verify_sandbox: true, force_refresh: false, codex_model: 'provider-a/fast-1' });
  assert.deepEqual(calls, [{ model: 'relay/model-a', refresh: false }, { model: 'provider-a/fast-1', refresh: false }]);
  assert.equal((await client.appSnapshot()).slots.active, 0);
});
