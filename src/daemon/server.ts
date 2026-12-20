import { randomBytes } from 'node:crypto';
import { rm } from 'node:fs/promises';
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { Socket } from 'node:net';
import { z } from 'zod';
import {
  SadockOrchestrator,
  SystemClock,
} from '../core/index.js';
import { createSadockOrchestrator } from '../index.js';
import {
  APP_TOOL_SCHEMAS,
  DAEMON_ROUTES,
  DEFAULT_DAEMON_HOST,
  DEFAULT_DAEMON_PORT,
  DEFAULT_IDLE_SHUTDOWN_MS,
  HostKindSchema,
  InternalDispatchRequestSchema,
  InternalWaitRequestSchema,
  MCP_TOOL_SCHEMAS,
  NonEmptyStringSchema,
  PositiveIntSchema,
  VERSION,
  createSadockError,
  isSadockError,
  parseUiSafeConfigPatch,
  toSerializedError,
  type BridgeLeaseResponse,
  type DaemonInfo,
  type HomePaths,
  type HostKind,
  type IClock,
  type LaunchCodeMintResponse,
  type SadockError,
  type SadockErrorCode,
  type SseTicketResponse,
} from '../shared/index.js';
import {
  YamlConfigStore,
  acquireExclusiveLock,
  atomicWriteFile,
  captureProcessFingerprint,
  ensureHomeDirs,
  resolveHomePaths,
  type ExclusiveLockHandle,
} from '../storage/index.js';
import { createDashboardHtmlLoader } from './bootstrap-html.js';
import {
  DEFAULT_BRIDGE_LEASE_TTL_MS,
  DEFAULT_SSE_KEEPALIVE_MS,
  MAX_DAEMON_JSON_BODY_BYTES,
  type DashboardHtmlLoader,
  type IDaemonSecurityPolicy,
  type ITicketStore,
  type RunningDaemonServerHandle,
  type StartDaemonServerOptions,
} from './contracts.js';
import { DefaultDaemonSecurityPolicy } from './security.js';
import { SingleUseCodeStore } from './tickets.js';

const HARD_DRAIN_CAP_BYTES = MAX_DAEMON_JSON_BODY_BYTES * 8;
const HARD_DRAIN_TIMEOUT_MS = 250;
const IDLE_DRAIN_GRACE_MS = 25;
const SERVER_CLOSE_FORCE_DESTROY_MS = 50;

const EmptyObjectSchema = z.object({}).strict();

const AuthExchangeBodySchema = z.object({
  code: z.string(),
}).strict();

const BridgeLeaseRenewBodySchema = z.object({
  bridge_id: NonEmptyStringSchema,
  host: HostKindSchema,
  pid: PositiveIntSchema,
}).strict();

const BridgeLeaseReleaseBodySchema = z.object({
  bridge_id: NonEmptyStringSchema,
}).strict();

interface StoredBridgeLease {
  readonly bridge_id: string;
  readonly host: HostKind;
  readonly pid: number;
  readonly expires_at_ms: number;
}

interface ActiveSseClient {
  readonly res: ServerResponse;
  readonly cleanup: () => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseOriginFormUrl(
  rawUrl: string | undefined,
  port: number,
): { pathname: string; searchParams: URLSearchParams; validOriginForm: boolean } {
  if (typeof rawUrl !== 'string' || !rawUrl.startsWith('/') || rawUrl.startsWith('//')) {
    return {
      pathname: rawUrl ?? '',
      searchParams: new URLSearchParams(),
      validOriginForm: false,
    };
  }
  const parsed = new URL(rawUrl, `http://${DEFAULT_DAEMON_HOST}:${port}`);
  return {
    pathname: parsed.pathname,
    searchParams: parsed.searchParams,
    validOriginForm: true,
  };
}

function queryInteger(searchParams: URLSearchParams, name: string): number | undefined {
  const values = searchParams.getAll(name);
  if (values.length === 0) return undefined;
  if (values.length !== 1 || !/^\d+$/.test(values[0] ?? '')) {
    throw createSadockError('INVALID_ARGUMENT', `${name} must be a non-negative integer`);
  }
  const parsed = Number(values[0]);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw createSadockError('INVALID_ARGUMENT', `${name} must be a safe non-negative integer`);
  }
  return parsed;
}

function normalizeError(err: unknown): SadockError {
  if (isSadockError(err)) return err;
  if (err instanceof z.ZodError) {
    const message = err.issues.map((issue) => issue.message).join('; ') || err.message;
    const code: SadockErrorCode =
      message.includes('Writable tasks') && message.includes('overlap:')
        ? 'WRITE_SET_CONFLICT'
        : 'INVALID_ARGUMENT';
    return createSadockError(code, message, { cause: err });
  }
  return createSadockError(
    'INTERNAL_ERROR',
    err instanceof Error ? err.message : String(err),
    { cause: err },
  );
}

function sendJson(res: ServerResponse, statusCode: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Length', Buffer.byteLength(body));
  res.end(body);
}

function sendHtml(res: ServerResponse, statusCode: number, html: string): void {
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Content-Length', Buffer.byteLength(html));
  res.end(html);
}

async function listenLoopbackOnce(server: Server, port: number): Promise<number> {
  return new Promise<number>((resolvePort, rejectPort) => {
    const onError = (err: NodeJS.ErrnoException) => {
      server.off('listening', onListening);
      rejectPort(err);
    };
    const onListening = () => {
      server.off('error', onError);
      const addr = server.address();
      if (addr === null || typeof addr === 'string') {
        rejectPort(createSadockError('INTERNAL_ERROR', 'Failed to inspect bound loopback address.'));
        return;
      }
      resolvePort(addr.port);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, DEFAULT_DAEMON_HOST);
  });
}

async function readJsonBody(
  req: IncomingMessage,
  res: ServerResponse,
  options: { readonly allowEmpty: boolean },
): Promise<unknown> {
  const oversizedError = () =>
    createSadockError(
      'INVALID_ARGUMENT',
      `Request body exceeds maximum size of ${MAX_DAEMON_JSON_BODY_BYTES} bytes.`,
    );

  let tooLarge = false;
  const contentLengthHeader = req.headers['content-length'];
  if (typeof contentLengthHeader === 'string' && contentLengthHeader.trim().length > 0) {
    const declaredLength = Number(contentLengthHeader);
    if (!Number.isFinite(declaredLength) || declaredLength < 0 || !Number.isInteger(declaredLength)) {
      res.setHeader('Connection', 'close');
      throw createSadockError('INVALID_ARGUMENT', 'Invalid Content-Length header.');
    }
    if (declaredLength > HARD_DRAIN_CAP_BYTES) {
      res.setHeader('Connection', 'close');
      req.resume();
      throw oversizedError();
    }
    if (declaredLength > MAX_DAEMON_JSON_BODY_BYTES) {
      tooLarge = true;
    }
  }

  const chunks: Buffer[] = [];
  let totalBytes = 0;

  await new Promise<void>((resolveBody, rejectBody) => {
    let drainTimer: ReturnType<typeof setTimeout> | undefined;
    const armDrainTimeout = () => {
      if (drainTimer !== undefined) return;
      drainTimer = setTimeout(() => {
        cleanup();
        res.setHeader('Connection', 'close');
        req.resume();
        rejectBody(oversizedError());
      }, HARD_DRAIN_TIMEOUT_MS);
      drainTimer.unref();
    };

    const cleanup = () => {
      if (drainTimer !== undefined) {
        clearTimeout(drainTimer);
        drainTimer = undefined;
      }
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
    };

    const onData = (chunk: Buffer | string) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      totalBytes += buf.byteLength;
      if (!tooLarge && totalBytes > MAX_DAEMON_JSON_BODY_BYTES) {
        tooLarge = true;
        chunks.length = 0;
        armDrainTimeout();
      }
      if (tooLarge) {
        if (totalBytes > HARD_DRAIN_CAP_BYTES) {
          cleanup();
          res.setHeader('Connection', 'close');
          req.resume();
          rejectBody(oversizedError());
        }
        return;
      }
      chunks.push(buf);
    };

    const onEnd = () => {
      cleanup();
      if (tooLarge) {
        rejectBody(oversizedError());
        return;
      }
      resolveBody();
    };

    const onError = (err: Error) => {
      cleanup();
      rejectBody(
        createSadockError('INVALID_ARGUMENT', `Failed to read request body: ${err.message}`, {
          cause: err,
        }),
      );
    };

    if (tooLarge) armDrainTimeout();
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
  });

  if (totalBytes === 0) {
    if (options.allowEmpty) return {};
    throw createSadockError('INVALID_ARGUMENT', 'Expected a JSON request body.');
  }

  const rawText = Buffer.concat(chunks, totalBytes).toString('utf8');
  if (rawText.trim().length === 0) {
    if (options.allowEmpty) return {};
    throw createSadockError('INVALID_ARGUMENT', 'Expected a non-empty JSON request body.');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw createSadockError('INVALID_ARGUMENT', 'Malformed JSON request body.', { cause: err });
  }

  if (!isRecord(parsed)) {
    throw createSadockError('INVALID_ARGUMENT', 'Expected a JSON object request body.');
  }
  return parsed;
}

async function reconcileOrchestratorOnStartup(orchestrator: SadockOrchestrator): Promise<void> {
  const lifecycle = orchestrator as unknown as {
    reconcile?: () => Promise<unknown>;
    recover?: () => Promise<unknown>;
    init?: () => Promise<unknown>;
  };
  if (typeof lifecycle.reconcile === 'function') {
    await lifecycle.reconcile();
  } else if (typeof lifecycle.recover === 'function') {
    await orchestrator.recover();
  } else if (typeof lifecycle.init === 'function') {
    await orchestrator.init();
  }
}

export class SadockDaemonServer implements RunningDaemonServerHandle {
  private readonly options: StartDaemonServerOptions;
  private readonly clock: IClock;
  private readonly securityPolicy: IDaemonSecurityPolicy;
  private readonly ticketStore: ITicketStore;
  private readonly loadHtml: DashboardHtmlLoader;
  private readonly sockets = new Set<Socket>();
  private readonly sseClients = new Set<ActiveSseClient>();
  private readonly bridgeLeases = new Map<string, StoredBridgeLease>();
  private readonly stopPromise: Promise<void>;
  private resolveStop!: () => void;

  private homePathsInstance: HomePaths | undefined;
  private infoInstance: DaemonInfo | undefined;
  private tokenInstance: string | undefined;
  private orchestratorInstance: SadockOrchestrator | undefined;
  private lockHandle: ExclusiveLockHandle | undefined;
  private httpServer: Server | undefined;
  private idleTimer: ReturnType<typeof setInterval> | undefined;
  private startPromise: Promise<RunningDaemonServerHandle> | undefined;
  private finalizingPromise: Promise<void> | undefined;

  private idleShutdownMs = DEFAULT_IDLE_SHUTDOWN_MS;
  private lastAuthenticatedActivityMs = 0;
  private inFlightAuthenticatedRpcs = 0;
  private ready = false;
  private draining = false;
  private idleEvaluating = false;
  private explicitShutdownRequested = false;
  private stopped = false;

  public constructor(options: StartDaemonServerOptions = {}) {
    this.options = options;
    this.clock = options.clock ?? new SystemClock();
    this.securityPolicy = options.securityPolicy ?? new DefaultDaemonSecurityPolicy();
    this.ticketStore = options.ticketStore ?? new SingleUseCodeStore({ clock: this.clock });
    this.loadHtml =
      options.loadDashboardHtml ??
      (options.dashboardHtmlPath !== undefined
        ? createDashboardHtmlLoader(options.dashboardHtmlPath)
        : createDashboardHtmlLoader());
    this.stopPromise = new Promise<void>((resolvePromise) => {
      this.resolveStop = resolvePromise;
    });
  }

  public get info(): DaemonInfo {
    if (this.infoInstance === undefined) {
      throw createSadockError('DAEMON_UNAVAILABLE', 'Daemon server has not started.');
    }
    return this.infoInstance;
  }

  public get token(): string {
    if (this.tokenInstance === undefined) {
      throw createSadockError('DAEMON_UNAVAILABLE', 'Daemon server has not started.');
    }
    return this.tokenInstance;
  }

  public get homePaths(): HomePaths {
    if (this.homePathsInstance === undefined) {
      throw createSadockError('DAEMON_UNAVAILABLE', 'Daemon server has not started.');
    }
    return this.homePathsInstance;
  }

  public get orchestrator(): SadockOrchestrator {
    if (this.orchestratorInstance === undefined) {
      throw createSadockError('DAEMON_UNAVAILABLE', 'Daemon server has not started.');
    }
    return this.orchestratorInstance;
  }

  public start(): Promise<RunningDaemonServerHandle> {
    if (this.startPromise !== undefined) return this.startPromise;
    this.startPromise = this.startInternal();
    return this.startPromise;
  }

  public mintLaunchCode(): LaunchCodeMintResponse {
    const info = this.info;
    const { code, expires_at_ms } = this.ticketStore.mintLaunchCode();
    return {
      code,
      expires_at_ms,
      url: `${info.base_url}#code=${encodeURIComponent(code)}`,
    };
  }

  public waitForStop(): Promise<void> {
    return this.stopPromise;
  }

  public async shutdown(): Promise<void> {
    if (this.stopped) return;
    this.explicitShutdownRequested = true;
    this.draining = true;
    await new Promise<void>((resolveImmediate) => setImmediate(resolveImmediate));
    await this.finalizeStop('shutdown');
  }

  private async startInternal(): Promise<RunningDaemonServerHandle> {
    const resolvedPaths =
      this.options.homePaths ??
      (this.options.homeDir !== undefined
        ? resolveHomePaths(this.options.homeDir)
        : resolveHomePaths());
    const homePaths = await ensureHomeDirs(resolvedPaths);
    this.homePathsInstance = homePaths;

    const startedAt = this.clock.nowIso();
    const fp = await captureProcessFingerprint(process.pid);
    const lockPayload = {
      pid: process.pid,
      started_at: startedAt,
      ...(fp !== undefined ? { fingerprint: fp } : {}),
    };
    const lockHandle =
      this.options.isProcessAlive !== undefined
        ? await acquireExclusiveLock(homePaths.daemonLockPath, lockPayload, this.options.isProcessAlive)
        : await acquireExclusiveLock(homePaths.daemonLockPath, lockPayload);
    this.lockHandle = lockHandle;

    let createdOrchestrator = false;
    try {
      const token = randomBytes(32).toString('base64url');
      await atomicWriteFile(homePaths.daemonTokenPath, token, { secret: true });
      this.tokenInstance = token;

      let preferredPort = this.options.preferredPort;
      let idleShutdownMs = this.options.idleShutdownMs;
      if (preferredPort === undefined || idleShutdownMs === undefined) {
        const config = await new YamlConfigStore(homePaths).load();
        preferredPort = preferredPort ?? config.daemon?.preferred_port ?? DEFAULT_DAEMON_PORT;
        idleShutdownMs = idleShutdownMs ?? config.daemon?.idle_shutdown_ms ?? DEFAULT_IDLE_SHUTDOWN_MS;
      }

      if (!Number.isInteger(preferredPort) || preferredPort < 0 || preferredPort > 65535) {
        throw createSadockError('INVALID_ARGUMENT', `Invalid preferred daemon port: ${preferredPort}`);
      }
      if (!Number.isFinite(idleShutdownMs) || idleShutdownMs <= 0) {
        throw createSadockError('INVALID_ARGUMENT', `Invalid idleShutdownMs: ${idleShutdownMs}`);
      }
      this.idleShutdownMs = idleShutdownMs;

      const httpServer = createServer((req, res) => {
        void this.handleHttpRequest(req, res);
      });
      httpServer.on('connection', (socket: Socket) => {
        this.sockets.add(socket);
        socket.once('close', () => {
          this.sockets.delete(socket);
        });
      });
      this.httpServer = httpServer;

      let boundPort: number;
      try {
        boundPort = await listenLoopbackOnce(httpServer, preferredPort);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'EADDRINUSE' && preferredPort !== 0) {
          boundPort = await listenLoopbackOnce(httpServer, 0);
        } else {
          throw err;
        }
      }
      httpServer.on('error', () => {
        // Post-bind socket errors are handled per-connection without crashing the daemon.
      });

      const info: DaemonInfo = {
        pid: process.pid,
        host: DEFAULT_DAEMON_HOST,
        port: boundPort,
        started_at: startedAt,
        version: VERSION,
        base_url: `http://${DEFAULT_DAEMON_HOST}:${boundPort}/`,
      };
      this.infoInstance = info;

      let orchestrator: SadockOrchestrator;
      if (this.options.orchestrator !== undefined) {
        orchestrator = this.options.orchestrator;
      } else {
        createdOrchestrator = true;
        orchestrator = createSadockOrchestrator({
          homePaths,
          clock: this.clock,
          daemonInfo: info,
          ...(this.options.drivers !== undefined ? { drivers: this.options.drivers } : {}),
          ...(this.options.allowMockEngine !== undefined
            ? { allowMockEngine: this.options.allowMockEngine }
            : {}),
          ...(this.options.isProcessAlive !== undefined
            ? { isProcessAlive: this.options.isProcessAlive }
            : {}),
        }).orchestrator;
      }
      this.orchestratorInstance = orchestrator;

      await reconcileOrchestratorOnStartup(orchestrator);

      this.lastAuthenticatedActivityMs = this.clock.nowMs();
      this.ready = true;

      await atomicWriteFile(homePaths.daemonStatePath, JSON.stringify(info, null, 2));

      const pollIntervalMs = Math.min(1000, Math.max(20, Math.floor(this.idleShutdownMs / 4)));
      this.idleTimer = setInterval(() => {
        void this.evaluateIdleShutdown();
      }, pollIntervalMs);
      this.idleTimer.unref();

      return this;
    } catch (err) {
      this.ready = false;
      if (this.idleTimer !== undefined) {
        clearInterval(this.idleTimer);
        this.idleTimer = undefined;
      }
      if (this.httpServer !== undefined) {
        await this.closeHttpServer().catch(() => undefined);
      }
      if (createdOrchestrator && this.orchestratorInstance !== undefined) {
        await this.orchestratorInstance.shutdown().catch(() => undefined);
      }
      await Promise.all([
        rm(homePaths.daemonStatePath, { force: true }).catch(() => undefined),
        rm(homePaths.daemonTokenPath, { force: true }).catch(() => undefined),
      ]);
      await lockHandle.release().catch(() => undefined);
      this.lockHandle = undefined;
      throw err;
    }
  }

  private pruneExpiredBridgeLeases(nowMs: number): void {
    for (const [bridgeId, lease] of this.bridgeLeases) {
      if (nowMs >= lease.expires_at_ms) {
        this.bridgeLeases.delete(bridgeId);
      }
    }
  }

  private hasKeepAliveActivity(): boolean {
    const nowMs = this.clock.nowMs();
    this.pruneExpiredBridgeLeases(nowMs);
    if (this.inFlightAuthenticatedRpcs > 0) return true;
    if (this.bridgeLeases.size > 0) return true;
    if (this.orchestratorInstance?.hasActiveWork() === true) return true;
    if (nowMs - this.lastAuthenticatedActivityMs < this.idleShutdownMs) return true;
    return false;
  }

  private async evaluateIdleShutdown(): Promise<void> {
    if (
      this.idleEvaluating ||
      this.finalizingPromise !== undefined ||
      this.stopped ||
      !this.ready
    ) {
      return;
    }
    if (this.hasKeepAliveActivity()) return;

    this.idleEvaluating = true;
    this.draining = true;
    try {
      await new Promise<void>((resolveGrace) => {
        const timer = setTimeout(resolveGrace, IDLE_DRAIN_GRACE_MS);
        timer.unref();
      });
      if (this.finalizingPromise !== undefined || this.stopped) return;
      if (!this.explicitShutdownRequested && this.hasKeepAliveActivity()) {
        this.draining = false;
        return;
      }
      await this.finalizeStop('idle_shutdown');
    } finally {
      this.idleEvaluating = false;
    }
  }

  private finalizeStop(reason: 'idle_shutdown' | 'shutdown'): Promise<void> {
    if (this.finalizingPromise !== undefined) return this.finalizingPromise;
    this.draining = true;

    this.finalizingPromise = (async () => {
      if (this.idleTimer !== undefined) {
        clearInterval(this.idleTimer);
        this.idleTimer = undefined;
      }

      const activeSse = [...this.sseClients];
      this.sseClients.clear();
      const stoppingFrame = `event: daemon_stopping\ndata: ${JSON.stringify({ reason })}\n\n`;
      for (const client of activeSse) {
        client.cleanup();
        try {
          if (!client.res.writableEnded && !client.res.destroyed) {
            client.res.write(stoppingFrame);
            client.res.end();
          }
        } catch {
          // Client disconnected concurrently.
        }
      }

      let shutdownError: unknown;
      try {
        await this.closeHttpServer();
      } catch (err) {
        shutdownError = err;
      }

      if (this.orchestratorInstance !== undefined) {
        try {
          await this.orchestratorInstance.shutdown();
        } catch (err) {
          shutdownError ??= err;
        }
      }

      const homePaths = this.homePathsInstance;
      if (homePaths !== undefined) {
        await Promise.all([
          rm(homePaths.daemonStatePath, { force: true }).catch(() => undefined),
          rm(homePaths.daemonTokenPath, { force: true }).catch(() => undefined),
        ]);
      }

      if (this.lockHandle !== undefined) {
        try {
          await this.lockHandle.release();
        } catch (err) {
          shutdownError ??= err;
        }
        this.lockHandle = undefined;
      }

      this.stopped = true;
      this.ready = false;
      try {
        this.options.onStopped?.();
      } finally {
        this.resolveStop();
      }

      if (shutdownError !== undefined) {
        throw shutdownError;
      }
    })();

    return this.finalizingPromise;
  }

  private async closeHttpServer(): Promise<void> {
    const server = this.httpServer;
    if (server === undefined || !server.listening) {
      for (const socket of this.sockets) socket.destroy();
      this.sockets.clear();
      return;
    }

    await new Promise<void>((resolveClose) => {
      const forceTimer = setTimeout(() => {
        if (typeof server.closeAllConnections === 'function') {
          server.closeAllConnections();
        }
        for (const socket of this.sockets) {
          socket.destroy();
        }
      }, SERVER_CLOSE_FORCE_DESTROY_MS);
      forceTimer.unref();

      server.close(() => {
        clearTimeout(forceTimer);
        resolveClose();
      });

      if (typeof server.closeIdleConnections === 'function') {
        server.closeIdleConnections();
      }
    });
  }

  private async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const port = this.infoInstance?.port ?? 0;
    const method = (req.method ?? 'GET').toUpperCase();
    const parsedUrl = parseOriginFormUrl(req.url, port);
    const isHtmlDocument =
      parsedUrl.validOriginForm && method === 'GET' && parsedUrl.pathname === DAEMON_ROUTES.ROOT;

    try {
      this.securityPolicy.applyHardenedHeaders(res, { isHtmlDocument });
      this.securityPolicy.assertLoopbackHost(req.headers, port);
      this.securityPolicy.assertLoopbackOrigin(req.headers, port);

      if (parsedUrl.validOriginForm) {
        if (method === 'GET' && parsedUrl.pathname === DAEMON_ROUTES.ROOT) {
          if (!this.ready) {
            throw createSadockError('DAEMON_UNAVAILABLE', 'Daemon is starting up.');
          }
          const html =
            this.options.dashboardHtmlPath !== undefined
              ? await this.loadHtml(this.options.dashboardHtmlPath)
              : await this.loadHtml();
          sendHtml(res, 200, html);
          return;
        }

        if (method === 'GET' && parsedUrl.pathname === DAEMON_ROUTES.HEALTHZ) {
          if (!this.ready || this.draining) {
            throw createSadockError('DAEMON_UNAVAILABLE', 'Daemon is draining or unavailable.');
          }
          sendJson(res, 200, { ok: true, version: VERSION });
          return;
        }

        if (method === 'POST' && parsedUrl.pathname === DAEMON_ROUTES.AUTH_EXCHANGE) {
          if (!this.ready || this.explicitShutdownRequested || this.finalizingPromise !== undefined) {
            throw createSadockError('DAEMON_UNAVAILABLE', 'Daemon is unavailable.');
          }
          const rawBody = await readJsonBody(req, res, { allowEmpty: false });
          const { code } = AuthExchangeBodySchema.parse(rawBody);
          this.ticketStore.consumeLaunchCode(code);
          this.lastAuthenticatedActivityMs = this.clock.nowMs();
          sendJson(res, 200, { token: this.token });
          return;
        }

        if (method === 'GET' && parsedUrl.pathname === DAEMON_ROUTES.SSE_EVENTS) {
          const tickets = parsedUrl.searchParams.getAll('ticket');
          const ticket = tickets.length === 1 ? tickets[0] : undefined;
          if (ticket === undefined) {
            throw createSadockError('UNAUTHORIZED', 'Missing or ambiguous SSE ticket.');
          }
          this.ticketStore.consumeSseTicket(ticket);
          if (!this.ready || this.draining) {
            throw createSadockError('DAEMON_UNAVAILABLE', 'Daemon is draining or unavailable.');
          }
          await this.openSseStream(req, res);
          return;
        }
      }

      this.securityPolicy.assertBearerToken(req.headers, this.token);
      if (this.ready && !this.explicitShutdownRequested && this.finalizingPromise === undefined) {
        this.lastAuthenticatedActivityMs = this.clock.nowMs();
      }
      if (!this.ready || this.draining) {
        throw createSadockError('DAEMON_UNAVAILABLE', 'Daemon is draining or unavailable.');
      }
      if (!parsedUrl.validOriginForm) {
        throw createSadockError('NOT_FOUND', 'Route not found.');
      }

      this.inFlightAuthenticatedRpcs += 1;
      this.lastAuthenticatedActivityMs = this.clock.nowMs();
      try {
        await this.handleAuthenticatedRoute(req, res, method, parsedUrl.pathname, parsedUrl.searchParams);
      } finally {
        this.inFlightAuthenticatedRpcs = Math.max(0, this.inFlightAuthenticatedRpcs - 1);
        this.lastAuthenticatedActivityMs = this.clock.nowMs();
      }
    } catch (err) {
      const sadockErr = normalizeError(err);
      if (!res.headersSent && !res.destroyed) {
        this.securityPolicy.applyHardenedHeaders(res, { isHtmlDocument });
        const serialized = toSerializedError(sadockErr);
        sendJson(res, serialized.statusCode, serialized);
      } else if (!res.writableEnded && !res.destroyed) {
        res.end();
      }
    }
  }

  private async openSseStream(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let closedEarly = req.destroyed || res.destroyed || res.writableEnded;
    const onEarlyClose = () => {
      closedEarly = true;
    };
    req.once('close', onEarlyClose);
    res.once('close', onEarlyClose);

    let initialSnapshot;
    try {
      initialSnapshot = await this.orchestrator.appSnapshot({});
    } finally {
      req.off('close', onEarlyClose);
      res.off('close', onEarlyClose);
    }

    if (closedEarly || req.destroyed || res.destroyed || res.writableEnded) {
      return;
    }
    if (this.draining || this.stopped) {
      throw createSadockError('DAEMON_UNAVAILABLE', 'Daemon is draining.');
    }

    req.socket.setNoDelay(true);
    res.statusCode = 200;
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();
    res.write(`event: snapshot\ndata: ${JSON.stringify(initialSnapshot)}\n\n`);

    const keepaliveMs = this.options.sseKeepaliveMs ?? DEFAULT_SSE_KEEPALIVE_MS;
    const unsubscribe = this.orchestrator.onStateChange((ev) => {
      if (!res.writableEnded && !res.destroyed) {
        res.write(`event: state_change\ndata: ${JSON.stringify(ev)}\n\n`);
      }
    });

    const keepaliveTimer = setInterval(() => {
      if (!res.writableEnded && !res.destroyed) {
        res.write(': keepalive\n\n');
      }
    }, keepaliveMs);
    keepaliveTimer.unref();

    let cleaned = false;
    const client: ActiveSseClient = {
      res,
      cleanup: () => {
        if (cleaned) return;
        cleaned = true;
        clearInterval(keepaliveTimer);
        unsubscribe();
        this.sseClients.delete(client);
      },
    };
    this.sseClients.add(client);
    req.once('close', client.cleanup);
    res.once('close', client.cleanup);
    res.once('error', client.cleanup);
    if (req.destroyed || res.destroyed || res.writableEnded) {
      client.cleanup();
    }
  }

  private async handleAuthenticatedRoute(
    req: IncomingMessage,
    res: ServerResponse,
    method: string,
    pathname: string,
    searchParams: URLSearchParams,
  ): Promise<void> {
    if (method === 'GET' && pathname === DAEMON_ROUTES.APP_CONFIG) {
      sendJson(res, 200, await this.orchestrator.appGetConfig());
      return;
    }

    if (method === 'GET' && pathname === DAEMON_ROUTES.APP_THREAD_DETAIL) {
      const input = APP_TOOL_SCHEMAS.app_thread_detail.input.parse({
        job_id: searchParams.get('job_id') ?? undefined,
        turn_offset: queryInteger(searchParams, 'turn_offset'),
        max_turns: queryInteger(searchParams, 'max_turns'),
      });
      sendJson(res, 200, await this.orchestrator.appThreadDetail(input));
      return;
    }

    if (method === 'DELETE' && pathname === DAEMON_ROUTES.BRIDGE_LEASE) {
      const body = await readJsonBody(req, res, { allowEmpty: false });
      const { bridge_id } = BridgeLeaseReleaseBodySchema.parse(body);
      this.bridgeLeases.delete(bridge_id);
      res.statusCode = 204;
      res.end();
      return;
    }

    if (method !== 'POST') {
      throw createSadockError('NOT_FOUND', `Route not found: ${method} ${pathname}`);
    }

    switch (pathname) {
      case DAEMON_ROUTES.AUTH_LAUNCH_CODE: {
        const body = await readJsonBody(req, res, { allowEmpty: true });
        EmptyObjectSchema.parse(body);
        sendJson(res, 200, this.mintLaunchCode());
        return;
      }

      case DAEMON_ROUTES.SSE_TICKET: {
        const body = await readJsonBody(req, res, { allowEmpty: true });
        EmptyObjectSchema.parse(body);
        const { code, expires_at_ms } = this.ticketStore.mintSseTicket();
        const response: SseTicketResponse = { ticket: code, expires_at_ms };
        sendJson(res, 200, response);
        return;
      }

      case DAEMON_ROUTES.BRIDGE_LEASE: {
        const body = await readJsonBody(req, res, { allowEmpty: false });
        const parsed = BridgeLeaseRenewBodySchema.parse(body);
        const ttlMs = this.options.bridgeLeaseTtlMs ?? DEFAULT_BRIDGE_LEASE_TTL_MS;
        const expires_at_ms = this.clock.nowMs() + ttlMs;
        this.bridgeLeases.set(parsed.bridge_id, {
          bridge_id: parsed.bridge_id,
          host: parsed.host,
          pid: parsed.pid,
          expires_at_ms,
        });
        const response: BridgeLeaseResponse = {
          bridge_id: parsed.bridge_id,
          expires_at_ms,
        };
        sendJson(res, 200, response);
        return;
      }

      case DAEMON_ROUTES.MODELS: {
        const body = await readJsonBody(req, res, { allowEmpty: true });
        const input = MCP_TOOL_SCHEMAS.sadock_list_models.input.parse(body);
        sendJson(res, 200, await this.orchestrator.listModels(input));
        return;
      }

      case DAEMON_ROUTES.VALIDATE: {
        const body = await readJsonBody(req, res, { allowEmpty: false });
        const input = MCP_TOOL_SCHEMAS.sadock_validate.input.parse(body);
        sendJson(res, 200, await this.orchestrator.validate(input));
        return;
      }

      case DAEMON_ROUTES.DISPATCH: {
        const body = await readJsonBody(req, res, { allowEmpty: false });
        const input = MCP_TOOL_SCHEMAS.sadock_dispatch.input.parse(body);
        await this.runAbortableRpc(res, (signal) => this.orchestrator.dispatch(input, signal));
        return;
      }

      case DAEMON_ROUTES.INTERNAL_DISPATCH: {
        const body = await readJsonBody(req, res, { allowEmpty: false });
        const input = InternalDispatchRequestSchema.parse(body);
        await this.runAbortableRpc(res, (signal) =>
          this.orchestrator.dispatchInternal(input, signal),
        );
        return;
      }

      case DAEMON_ROUTES.WAIT: {
        const body = await readJsonBody(req, res, { allowEmpty: false });
        const input = MCP_TOOL_SCHEMAS.sadock_wait.input.parse(body);
        await this.runAbortableRpc(res, (signal) => this.orchestrator.wait(input, signal));
        return;
      }

      case DAEMON_ROUTES.INTERNAL_WAIT: {
        const body = await readJsonBody(req, res, { allowEmpty: false });
        const input = InternalWaitRequestSchema.parse(body);
        await this.runAbortableRpc(res, (signal) => this.orchestrator.waitInternal(input, signal));
        return;
      }

      case DAEMON_ROUTES.DETAIL: {
        const body = await readJsonBody(req, res, { allowEmpty: false });
        const input = MCP_TOOL_SCHEMAS.sadock_detail.input.parse(body);
        sendJson(res, 200, await this.orchestrator.detail(input));
        return;
      }

      case DAEMON_ROUTES.DASHBOARD: {
        const body = await readJsonBody(req, res, { allowEmpty: true });
        const input = MCP_TOOL_SCHEMAS.sadock_dashboard.input.parse(body);
        sendJson(res, 200, await this.orchestrator.dashboard(input));
        return;
      }

      case DAEMON_ROUTES.APP_SNAPSHOT: {
        const body = await readJsonBody(req, res, { allowEmpty: true });
        const input = APP_TOOL_SCHEMAS.app_snapshot.input.parse(body);
        sendJson(res, 200, await this.orchestrator.appSnapshot(input));
        return;
      }

      case DAEMON_ROUTES.APP_JOB_LOGS: {
        const body = await readJsonBody(req, res, { allowEmpty: false });
        const input = APP_TOOL_SCHEMAS.app_job_logs.input.parse(body);
        sendJson(res, 200, await this.orchestrator.appJobLogs(input));
        return;
      }

      case DAEMON_ROUTES.APP_THREAD_DETAIL: {
        const body = await readJsonBody(req, res, { allowEmpty: false });
        const input = APP_TOOL_SCHEMAS.app_thread_detail.input.parse(body);
        sendJson(res, 200, await this.orchestrator.appThreadDetail(input));
        return;
      }

      case DAEMON_ROUTES.APP_JOB_ACTION: {
        const body = await readJsonBody(req, res, { allowEmpty: false });
        const input = APP_TOOL_SCHEMAS.app_job_action.input.parse(body);
        sendJson(res, 200, await this.orchestrator.appJobAction(input));
        return;
      }

      case DAEMON_ROUTES.APP_CONFIG: {
        const body = await readJsonBody(req, res, { allowEmpty: false });
        if (isRecord(body) && 'patch' in body) {
          parseUiSafeConfigPatch(body.patch);
        }
        const input = APP_TOOL_SCHEMAS.app_save_config.input.parse(body);
        sendJson(res, 200, await this.orchestrator.appSaveConfig(input));
        return;
      }

      case DAEMON_ROUTES.APP_PROBE_ENGINES: {
        const body = await readJsonBody(req, res, { allowEmpty: true });
        const input = APP_TOOL_SCHEMAS.app_probe_engines.input.parse(body);
        sendJson(res, 200, await this.orchestrator.appProbeEngines(input));
        return;
      }

      case DAEMON_ROUTES.SHUTDOWN: {
        const body = await readJsonBody(req, res, { allowEmpty: true });
        EmptyObjectSchema.parse(body);
        this.explicitShutdownRequested = true;
        this.draining = true;
        res.setHeader('Connection', 'close');
        res.once('finish', () => {
          void this.shutdown();
        });
        sendJson(res, 200, { ok: true });
        return;
      }

      default:
        throw createSadockError('NOT_FOUND', `Route not found: ${method} ${pathname}`);
    }
  }

  private async runAbortableRpc<T>(
    res: ServerResponse,
    operation: (signal: AbortSignal) => Promise<T>,
  ): Promise<void> {
    const ac = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) {
        ac.abort();
      }
    };
    res.on('close', onClose);
    if (res.destroyed && !res.writableEnded) {
      ac.abort();
    }
    try {
      const result = await operation(ac.signal);
      if (!res.writableEnded && !res.destroyed) {
        sendJson(res, 200, result);
      }
    } finally {
      res.off('close', onClose);
    }
  }
}

export async function startSadockDaemon(
  options: StartDaemonServerOptions = {},
): Promise<RunningDaemonServerHandle> {
  const server = new SadockDaemonServer(options);
  return server.start();
}
