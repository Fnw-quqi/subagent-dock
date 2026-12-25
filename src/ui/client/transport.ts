import { App, applyDocumentTheme, applyHostFonts, applyHostStyleVariables } from '@modelcontextprotocol/ext-apps';
import { z } from 'zod/v4';
import {
  UI_DAEMON_TOKEN_HEADER,
  UI_SANDBOX_PROBE_TIMEOUT_MS,
  type AppConfigView,
  type AppJobActionRequest,
  type AppJobActionResponse,
  type AppJobLogsRequest,
  type AppJobLogsResponse,
  type AppProbeEnginesRequest,
  type AppProbeEnginesResponse,
  type AppSaveConfigRequest,
  type AppSaveConfigResponse,
  type AppSnapshot,
  type AppSnapshotRequest,
  type AppThreadDetailRequest,
  type AppThreadDetailResponse,
  type IDashboardTransport,
  type LiveStreamEvent,
  type TransportAuthState,
  type TransportConnectionState,
  type TransportErrorShape,
} from './types.js';

export class DashboardTransportError extends Error implements TransportErrorShape {
  readonly code: string;
  readonly status?: number | undefined;
  readonly details?: unknown;

  constructor(code: string | TransportErrorShape, message?: string, status?: number, details?: unknown) {
    super(typeof code === 'string' ? message ?? code : code.message);
    this.name = 'DashboardTransportError';
    this.code = typeof code === 'string' ? code : code.code;
    this.status = typeof code === 'string' ? status : code.status;
    this.details = typeof code === 'string' ? details : code.details;
  }
}

type LaunchLocation = Pick<Location, 'hash' | 'pathname' | 'search'>;
interface LaunchHistory {
  replaceState(data: unknown, unused: string, url?: string | URL | null): void;
}

export function stripLaunchCodeFromLocation(
  loc: LaunchLocation | undefined = globalThis.location,
  hist: LaunchHistory | undefined = globalThis.history,
): string | null {
  if (!loc?.hash) return null;
  const code = new URLSearchParams(loc.hash.slice(1)).get('code');
  if (code === null) return null;
  hist?.replaceState(null, '', loc.pathname + loc.search);
  return code.trim() || null;
}

type Payload = Record<string, unknown>;

function object(value: unknown): Payload | undefined {
  return value !== null && typeof value === 'object' ? value as Payload : undefined;
}

function decode(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function responseError(value: unknown, status?: number): DashboardTransportError {
  const envelope = object(value);
  const error = object(envelope?.['error']) ?? envelope;
  const code = error?.['code'] ?? envelope?.['code'];
  const message = error?.['message'] ?? envelope?.['message'] ?? envelope?.['error'] ?? value;
  const httpStatus = status ?? error?.['status'];
  return new DashboardTransportError(
    typeof code === 'string' ? code : status === 401 ? 'UNAUTHORIZED' : 'TRANSPORT',
    typeof message === 'string' && message ? message : 'Dashboard request failed',
    typeof httpStatus === 'number' ? httpStatus : undefined,
    error?.['details'] ?? envelope?.['details'],
  );
}

function readSnapshot(value: unknown): AppSnapshot | undefined {
  const payload = object(value);
  const snapshot = object(payload?.['snapshot']) ?? payload;
  if (typeof snapshot?.['snapshot_version'] === 'number' && Array.isArray(snapshot['jobs']) && snapshot['slots']) {
    return snapshot as AppSnapshot;
  }
  return undefined;
}

const endpoints = {
  app_snapshot: ['GET', '/api/v1/app/snapshot'],
  app_job_logs: ['GET', '/api/v1/app/job-logs'],
  app_thread_detail: ['GET', '/api/v1/app/thread-detail'],
  app_job_action: ['POST', '/api/v1/app/job-action'],
  app_get_config: ['GET', '/api/v1/app/config'],
  app_save_config: ['POST', '/api/v1/app/config'],
  app_probe_engines: ['POST', '/api/v1/app/probe-engines'],
} as const;
type ToolName = keyof typeof endpoints;
type Listener = (event: LiveStreamEvent) => void;

abstract class DashboardTransportBase {
  private readonly listeners = new Set<Listener>();
  private connectionState: TransportConnectionState = 'connecting';
  private authState: TransportAuthState;

  constructor(authState: TransportAuthState) {
    this.authState = authState;
  }

  getAuthState(): TransportAuthState { return this.authState; }
  getConnectionState(): TransportConnectionState { return this.connectionState; }

  subscribeLiveEvents(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  protected emit(event: LiveStreamEvent): void {
    for (const listener of this.listeners) listener(event);
  }

  protected setConnection(state: TransportConnectionState, authState = this.authState): void {
    if (this.connectionState === state && this.authState === authState) return;
    this.connectionState = state;
    this.authState = authState;
    this.emit({ type: 'connection_change', state, authState });
  }

  protected disconnect(authState = this.authState): void {
    this.setConnection('disconnected', authState);
    this.listeners.clear();
  }

  protected abstract invoke<T>(name: ToolName, args: Payload, options?: { readonly timeoutMs?: number }): Promise<T>;

  fetchSnapshot(sinceVersion?: number): Promise<AppSnapshot> {
    const args: AppSnapshotRequest = sinceVersion === undefined ? {} : { since_version: sinceVersion };
    return this.invoke<AppSnapshot>('app_snapshot', args);
  }

  fetchJobLogs(req: AppJobLogsRequest): Promise<AppJobLogsResponse> {
    return this.invoke<AppJobLogsResponse>('app_job_logs', req);
  }

  fetchThreadDetail(req: AppThreadDetailRequest): Promise<AppThreadDetailResponse> {
    return this.invoke<AppThreadDetailResponse>('app_thread_detail', req);
  }

  performJobAction(req: AppJobActionRequest): Promise<AppJobActionResponse> {
    return this.invoke<AppJobActionResponse>('app_job_action', req);
  }

  fetchConfig(): Promise<AppConfigView> { return this.invoke<AppConfigView>('app_get_config', {}); }

  saveConfig(req: AppSaveConfigRequest): Promise<AppSaveConfigResponse> {
    return this.invoke<AppSaveConfigResponse>('app_save_config', req);
  }

  probeEngines(req: AppProbeEnginesRequest = {}): Promise<AppProbeEnginesResponse> {
    const args: AppProbeEnginesRequest = {};
    if (req.verify_sandbox !== undefined) args.verify_sandbox = req.verify_sandbox;
    if (req.force_refresh !== undefined) args.force_refresh = req.force_refresh;
    if (typeof req.codex_model === 'string') {
      const trimmed = req.codex_model.trim();
      if (trimmed.length > 0) args.codex_model = trimmed;
    }
    // 实测沙箱探针双轮最长可达 240s，显式放宽前端传输超时上限，避免被 MCP 默认 60s 超时误杀。
    const options = args.verify_sandbox === true ? { timeoutMs: UI_SANDBOX_PROBE_TIMEOUT_MS } : undefined;
    return this.invoke<AppProbeEnginesResponse>('app_probe_engines', args, options);
  }
}

function toFileUri(filePath: string): string {
  const trimmed = filePath.trim();
  if (trimmed.startsWith('file://')) return trimmed;
  const normalized = trimmed.replaceAll('\\', '/');
  return normalized.startsWith('/') ? `file://${encodeURI(normalized)}` : `file:///${encodeURI(normalized)}`;
}

function applyContext(context: ReturnType<App['getHostContext']>): void {
  if (!context || typeof document === 'undefined') return;
  if (context.theme) {
    document.documentElement.dataset.hostTheme = context.theme;
    applyDocumentTheme(context.theme);
    window.dispatchEvent(new CustomEvent('sadock:host-theme', { detail: context.theme }));
  }
  if (context.styles?.variables) applyHostStyleVariables(context.styles.variables);
  if (context.styles?.css?.fonts) applyHostFonts(context.styles.css.fonts);
}

export interface AgyMcpTransportOptions {
  readonly createApp?: () => App;
}

export class AgyMcpDashboardTransport extends DashboardTransportBase implements IDashboardTransport {
  readonly mode = 'agy-mcp';
  private app: App | undefined;
  private readonly createApp: (() => App) | undefined;

  constructor(options: AgyMcpTransportOptions = {}) {
    super('authenticated');
    this.createApp = options.createApp;
  }

  async connect(): Promise<void> {
    if (this.app) return;
    const app = this.createApp ? this.createApp() : new App({ name: 'Subagent Dock', version: '0.1.0' }, {});
    this.app = app;
    const notify = (reason: string, data?: unknown, jobId?: string) => {
      if (this.app !== app) return;
      const snapshot = readSnapshot(data);
      if (snapshot) this.emit({ type: 'snapshot', snapshot });
      else if (this.getConnectionState() === 'polling') {
        this.emit({
          type: 'state_change',
          reason,
          snapshot_version: 0,
          ...(jobId ? { job_id: jobId } : {}),
        });
      }
    };
    app.ontoolinput = (input) => notify('toolinput', input.arguments);
    app.ontoolresult = (result) => {
      const focusJobId = object(result.structuredContent)?.['focus_job_id'];
      notify('toolresult', result.structuredContent, typeof focusJobId === 'string' ? focusJobId : undefined);
    };
    app.ontoolcancelled = () => notify('toolcancelled');
    app.onhostcontextchanged = () => applyContext(app.getHostContext());
    try {
      await app.connect();
      if (this.app !== app) return;
      applyContext(app.getHostContext());
      this.setConnection('polling');
    } catch (error) {
      if (this.app === app) this.dispose();
      throw error;
    }
  }

  async submitLaunchCode(_code: string): Promise<void> { /* The host authenticates the app. */ }

  canAttachHostContext(): boolean {
    return Boolean(this.app?.getHostCapabilities()?.updateModelContext);
  }

  async attachHostContext({ label, text }: { readonly label: string; readonly text: string }): Promise<boolean> {
    if (!this.app?.getHostCapabilities()?.updateModelContext || !text.trim()) return false;
    try {
      await this.app.updateModelContext({
        content: [
          {
            type: 'text',
            text,
            _meta: { 'com.google.antigravity/ui': { label } },
          },
        ],
      });
      return true;
    } catch {
      return false;
    }
  }

  async openWorkspaceFile(filePath: string): Promise<boolean> {
    if (!this.app || !filePath.trim()) return false;
    const requester = this.app as unknown as {
      request?: (req: unknown, schema: unknown) => Promise<{ isError?: boolean }>;
    };
    if (typeof requester.request !== 'function') return false;
    try {
      const result = await requester.request(
        {
          method: 'com.google.antigravity/toggle-aux-pane',
          params: { tabType: 'fileView', uri: toFileUri(filePath) },
        },
        z.object({ isError: z.boolean().optional() }).passthrough(),
      );
      return result?.isError !== true;
    } catch {
      return false;
    }
  }

  protected async invoke<T>(
    name: ToolName,
    args: Payload,
    options?: { readonly timeoutMs?: number },
  ): Promise<T> {
    if (!this.app) throw new DashboardTransportError('TRANSPORT', 'MCP app is not connected');
    const result = options?.timeoutMs !== undefined
      ? await this.app.callServerTool({ name, arguments: args }, { timeout: options.timeoutMs })
      : await this.app.callServerTool({ name, arguments: args });
    if (result.isError) {
      const block = result.content[0];
      throw responseError(block?.type === 'text' ? decode(block.text) : result.structuredContent);
    }
    if (!result.structuredContent) throw new DashboardTransportError('EMPTY_RESPONSE', 'Missing tool result');
    return result.structuredContent as T;
  }

  dispose(): void {
    const app = this.app as (typeof this.app & { close?: () => Promise<void> }) | undefined;
    this.app = undefined;
    if (app && typeof app.close === 'function') void app.close().catch(() => undefined);
    this.disconnect();
  }
}

interface EventStream {
  addEventListener(type: string, listener: (event: Event) => void): void;
  onerror?: ((event: Event) => unknown) | null;
  close(): void;
}

type FetchImpl = (url: string, init: RequestInit) => Promise<Pick<Response, 'ok' | 'status' | 'json'>>;
type StreamFactory = (url: string) => EventStream;

export interface DashboardTransportOptions {
  readonly fetchImpl?: FetchImpl;
  readonly eventSourceFactory?: StreamFactory | null;
  readonly location?: LaunchLocation;
  readonly history?: LaunchHistory;
  readonly win?: {
    readonly parent: unknown;
    readonly location?: Partial<LaunchLocation> & { readonly hostname?: string };
    readonly history?: LaunchHistory;
  } | null;
}

export class WebLoopbackDashboardTransport extends DashboardTransportBase implements IDashboardTransport {
  readonly mode = 'web';
  readonly #fetch: FetchImpl;
  readonly #createStream: StreamFactory | null;
  #launchCode: string | null;
  #bearerToken: string | null = null;
  #stream: EventStream | null = null;
  #generation = 0;

  constructor(options: DashboardTransportOptions = {}) {
    const location = options.location ?? options.win?.location;
    const code = stripLaunchCodeFromLocation(
      location ? { hash: location.hash ?? '', pathname: location.pathname ?? '/', search: location.search ?? '' } : undefined,
      options.history ?? options.win?.history,
    );
    super(code ? 'exchanging' : 'needs_code');
    this.#launchCode = code;
    this.#fetch = options.fetchImpl ?? ((url, init) => globalThis.fetch(url, init));
    this.#createStream = options.eventSourceFactory !== undefined
      ? options.eventSourceFactory
      : typeof EventSource === 'undefined' ? null : (url) => new EventSource(url);
  }

  canAttachHostContext(): boolean { return false; }

  async attachHostContext(_input: { readonly label: string; readonly text: string }): Promise<boolean> {
    return false;
  }

  async connect(): Promise<void> {
    const code = this.#launchCode;
    if (code) await this.submitLaunchCode(code);
    else if (this.getAuthState() === 'needs_code') this.setConnection('disconnected');
  }

  async submitLaunchCode(code: string): Promise<void> {
    const generation = ++this.#generation;
    this.#launchCode = null;
    this.#bearerToken = null;
    this.closeStream();
    this.setConnection('connecting', 'exchanging');
    try {
      if (!code.trim()) throw new DashboardTransportError('UNAUTHORIZED', 'Launch code required', 401);
      const result = object(await this.request('POST', '/auth/exchange', { code: code.trim() }));
      if (generation !== this.#generation) return;
      const token = result?.['bearerToken'] ?? result?.['bearer_token'] ?? result?.['token'];
      if (typeof token !== 'string' || !token) {
        throw new DashboardTransportError('UNAUTHORIZED', 'Missing access token', 401);
      }
      this.#bearerToken = token;
      this.setConnection('connecting', 'authenticated');
      await this.startStream(generation);
    } catch (error) {
      if (generation === this.#generation) this.requireCode();
      throw error;
    }
  }

  private closeStream(): void {
    const stream = this.#stream;
    this.#stream = null;
    stream?.close();
  }

  private requireCode(): void {
    ++this.#generation;
    this.#bearerToken = null;
    this.closeStream();
    this.setConnection('disconnected', 'needs_code');
  }

  private async request(
    method: string,
    path: string,
    args: Payload,
    options?: { readonly timeoutMs?: number },
  ): Promise<unknown> {
    const generation = this.#generation;
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (path !== '/auth/exchange') {
      if (!this.#bearerToken) throw new DashboardTransportError('UNAUTHORIZED', 'Launch code required', 401);
      headers[UI_DAEMON_TOKEN_HEADER] = this.#bearerToken;
    }
    const init: RequestInit = { method, headers, credentials: 'omit', redirect: 'error', cache: 'no-store' };
    if (method === 'GET') {
      const query = new URLSearchParams();
      for (const [key, value] of Object.entries(args)) {
        if (value !== undefined) query.set(key, String(value));
      }
      if (query.toString()) path += `?${query}`;
    } else {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(args);
    }
    let timeoutId: ReturnType<typeof globalThis.setTimeout> | undefined;
    let timedOut = false;
    if (options?.timeoutMs !== undefined && typeof AbortController !== 'undefined') {
      const controller = new AbortController();
      init.signal = controller.signal;
      timeoutId = globalThis.setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, options.timeoutMs);
    }
    let response: Pick<Response, 'ok' | 'status' | 'json'>;
    let body: unknown;
    try {
      response = await this.#fetch(path, init);
      if (response.status === 401 && generation === this.#generation) this.requireCode();
      body = await response.json().catch(() => undefined);
    } catch (error) {
      if (timedOut) {
        throw new DashboardTransportError('JOB_TIMEOUT', 'Sandbox verification request timed out');
      }
      throw error;
    } finally {
      if (timeoutId !== undefined) globalThis.clearTimeout(timeoutId);
    }
    if (!response.ok || response.status === 401) throw responseError(body, response.status);
    if (generation !== this.#generation) throw new DashboardTransportError('CANCELLED', 'Connection changed');
    const envelope = object(body);
    if (!envelope) throw new DashboardTransportError('EMPTY_RESPONSE', 'Missing response');
    if (envelope['error']) throw responseError(body);
    return envelope['data'] ?? envelope['result'] ?? body;
  }

  protected async invoke<T>(
    name: ToolName,
    args: Payload,
    options?: { readonly timeoutMs?: number },
  ): Promise<T> {
    const [method, path] = endpoints[name];
    return await this.request(method, path, args, options) as T;
  }

  private async startStream(generation: number): Promise<void> {
    if (!this.#createStream) {
      this.setConnection('polling');
      return;
    }
    try {
      const result = object(await this.request('POST', '/api/v1/sse/ticket', {}));
      if (generation !== this.#generation) return;
      const ticket = result?.['ticket'];
      if (typeof ticket !== 'string' || !ticket) throw new DashboardTransportError('EMPTY_RESPONSE', 'Missing ticket');
      const source = this.#createStream(`/api/v1/sse/events?ticket=${encodeURIComponent(ticket)}`);
      this.#stream = source;
      source.addEventListener('snapshot', (event) => {
        if (source !== this.#stream) return;
        const snapshot = readSnapshot(decode((event as MessageEvent<string>).data));
        if (snapshot) this.emit({ type: 'snapshot', snapshot });
      });
      source.addEventListener('state_change', (event) => {
        if (source !== this.#stream) return;
        const data = object(decode((event as MessageEvent<string>).data));
        const version = data?.['snapshot_version'];
        const reason = data?.['reason'];
        const jobId = data?.['job_id'];
        this.emit({
          type: 'state_change',
          snapshot_version: typeof version === 'number' ? version : 0,
          reason: typeof reason === 'string' ? reason : 'state_change',
          ...(typeof jobId === 'string' ? { job_id: jobId } : {}),
        });
      });
      source.addEventListener('daemon_stopping', (event) => {
        if (source !== this.#stream) return;
        const data = decode((event as MessageEvent<string>).data);
        const reason = object(data)?.['reason'] ?? data;
        this.closeStream();
        this.setConnection('daemon_stopped');
        this.emit({ type: 'daemon_stopping', reason: typeof reason === 'string' ? reason : 'daemon_stopping' });
      });
      const fallback = () => {
        if (source !== this.#stream) return;
        this.closeStream();
        this.setConnection('polling');
      };
      source.addEventListener('error', fallback);
      source.onerror = fallback;
      this.setConnection('live_sse');
    } catch (error) {
      if (generation !== this.#generation) throw error;
      this.closeStream();
      this.setConnection('polling');
    }
  }

  dispose(): void {
    ++this.#generation;
    this.closeStream();
    this.#launchCode = null;
    this.#bearerToken = null;
    this.disconnect('needs_code');
  }
}

export function detectAndCreateTransport(options: DashboardTransportOptions = {}): IDashboardTransport {
  const win = options.win === undefined ? globalThis.window : options.win;
  if (win && win.parent !== win && win.location?.hostname !== '127.0.0.1') {
    return new AgyMcpDashboardTransport();
  }
  return new WebLoopbackDashboardTransport(options);
}
