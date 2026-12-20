import {
  DAEMON_ROUTES,
  DAEMON_TOKEN_HEADER,
  SADOCK_ERROR_CODES,
  SadockError,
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
  type BridgeLeaseRequest,
  type BridgeLeaseResponse,
  type DashboardRequest,
  type DashboardResponse,
  type DaemonInfo,
  type DetailRequest,
  type DetailResponse,
  type DispatchRequest,
  type DispatchResponse,
  type InternalDispatchRequest,
  type InternalWaitRequest,
  type LaunchCodeMintResponse,
  type ListModelsRequest,
  type ListModelsResponse,
  type SadockErrorCode,
  type SseTicketResponse,
  type ValidateRequest,
  type ValidateResponse,
  type WaitRequest,
  type WaitResponse,
} from '../shared/index.js';
import type { IDaemonRpcClient } from './contracts.js';

export interface HttpDaemonClientOptions {
  readonly baseUrl: string;
  readonly token: string;
  readonly info?: DaemonInfo | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
}

export interface ResilientDaemonClientOptions {
  readonly initialClient: IDaemonRpcClient;
  readonly reconnect: () => Promise<IDaemonRpcClient>;
}

interface DaemonErrorBody {
  readonly code?: unknown;
  readonly message?: unknown;
  readonly retryable?: unknown;
  readonly details?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function connectionErrorCode(error: unknown): string | undefined {
  if (!isRecord(error)) return undefined;
  if (typeof error.code === 'string') return error.code;
  return connectionErrorCode(error.cause);
}

function isConnectionFailure(error: unknown): boolean {
  const code = connectionErrorCode(error);
  if (code === 'ECONNREFUSED' || code === 'ECONNRESET' || code === 'UND_ERR_SOCKET') return true;
  return error instanceof TypeError && /fetch failed/i.test(error.message);
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason;
}

export class HttpDaemonClient implements IDaemonRpcClient {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly fetchImpl: typeof fetch;
  private info: DaemonInfo | undefined;

  public constructor(options: HttpDaemonClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.token = options.token;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.info = options.info;
  }

  public async getDaemonInfo(): Promise<DaemonInfo> {
    if (this.info !== undefined) return this.info;
    throw new SadockError('INTERNAL_ERROR', 'Daemon information is not available in this client cache');
  }

  public checkHealth(): Promise<{ ok: boolean; version: string }> {
    return this.request(DAEMON_ROUTES.HEALTHZ, { method: 'GET', authenticated: false });
  }

  public mintLaunchCode(): Promise<LaunchCodeMintResponse> {
    return this.request(DAEMON_ROUTES.AUTH_LAUNCH_CODE, { method: 'POST', body: {} });
  }

  public mintSseTicket(): Promise<SseTicketResponse> {
    return this.request(DAEMON_ROUTES.SSE_TICKET, { method: 'POST', body: {} });
  }

  public renewBridgeLease(req: BridgeLeaseRequest): Promise<BridgeLeaseResponse> {
    return this.request(DAEMON_ROUTES.BRIDGE_LEASE, { method: 'POST', body: req });
  }

  public async releaseBridgeLease(bridgeId: string): Promise<void> {
    await this.request(DAEMON_ROUTES.BRIDGE_LEASE, {
      method: 'DELETE',
      body: { bridge_id: bridgeId },
    });
  }

  public async requestShutdown(): Promise<void> {
    await this.request(DAEMON_ROUTES.SHUTDOWN, { method: 'POST', body: {} });
  }

  public listModels(req?: ListModelsRequest): Promise<ListModelsResponse> {
    return this.request(DAEMON_ROUTES.MODELS, { method: 'POST', body: req ?? {} });
  }

  public validate(req: ValidateRequest): Promise<ValidateResponse> {
    return this.request(DAEMON_ROUTES.VALIDATE, { method: 'POST', body: req });
  }

  public dispatch(req: DispatchRequest, signal?: AbortSignal): Promise<DispatchResponse> {
    return this.request(DAEMON_ROUTES.DISPATCH, { method: 'POST', body: req, signal });
  }

  public dispatchInternal(req: InternalDispatchRequest, signal?: AbortSignal): Promise<DispatchResponse> {
    return this.request(DAEMON_ROUTES.INTERNAL_DISPATCH, { method: 'POST', body: req, signal });
  }

  public wait(req: WaitRequest, signal?: AbortSignal): Promise<WaitResponse> {
    return this.request(DAEMON_ROUTES.WAIT, { method: 'POST', body: req, signal });
  }

  public waitInternal(req: InternalWaitRequest, signal?: AbortSignal): Promise<WaitResponse> {
    return this.request(DAEMON_ROUTES.INTERNAL_WAIT, { method: 'POST', body: req, signal });
  }

  public detail(req: DetailRequest): Promise<DetailResponse> {
    return this.request(DAEMON_ROUTES.DETAIL, { method: 'POST', body: req });
  }

  public dashboard(req?: DashboardRequest): Promise<DashboardResponse> {
    return this.request(DAEMON_ROUTES.DASHBOARD, { method: 'POST', body: req ?? {} });
  }

  public appSnapshot(req?: AppSnapshotRequest): Promise<AppSnapshot> {
    return this.request(DAEMON_ROUTES.APP_SNAPSHOT, { method: 'POST', body: req ?? {} });
  }

  public appJobLogs(req: AppJobLogsRequest): Promise<AppJobLogsResponse> {
    return this.request(DAEMON_ROUTES.APP_JOB_LOGS, { method: 'POST', body: req });
  }

  public appThreadDetail(req: AppThreadDetailRequest): Promise<AppThreadDetailResponse> {
    return this.request(DAEMON_ROUTES.APP_THREAD_DETAIL, { method: 'POST', body: req });
  }

  public appJobAction(req: AppJobActionRequest): Promise<AppJobActionResponse> {
    return this.request(DAEMON_ROUTES.APP_JOB_ACTION, { method: 'POST', body: req });
  }

  public appGetConfig(): Promise<AppConfigView> {
    return this.request(DAEMON_ROUTES.APP_CONFIG, { method: 'GET' });
  }

  public appSaveConfig(req: AppSaveConfigRequest): Promise<AppSaveConfigResponse> {
    return this.request(DAEMON_ROUTES.APP_CONFIG, { method: 'POST', body: req });
  }

  public appProbeEngines(req?: AppProbeEnginesRequest): Promise<AppProbeEnginesResponse> {
    return this.request(DAEMON_ROUTES.APP_PROBE_ENGINES, { method: 'POST', body: req ?? {} });
  }

  private async request<T>(
    route: string,
    options: {
      readonly method: string;
      readonly body?: unknown;
      readonly authenticated?: boolean;
      readonly signal?: AbortSignal | undefined;
    },
  ): Promise<T> {
    const signal = options.signal;
    if (signal?.aborted) throw abortReason(signal);

    const headers = new Headers();
    if (options.authenticated !== false) headers.set(DAEMON_TOKEN_HEADER, this.token);
    const hasBody = Object.prototype.hasOwnProperty.call(options, 'body');
    if (hasBody) headers.set('content-type', 'application/json');

    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${route}`, {
        method: options.method,
        headers,
        ...(hasBody ? { body: JSON.stringify(options.body) } : {}),
        ...(signal !== undefined ? { signal } : {}),
      });
    } catch (error) {
      if (signal?.aborted) throw abortReason(signal);
      if (isConnectionFailure(error)) {
        throw new SadockError('DAEMON_UNAVAILABLE', 'Unable to connect to the local daemon', { cause: error });
      }
      throw error;
    }

    if (!response.ok) {
      let payload: unknown;
      try {
        payload = await response.json();
      } catch {
        payload = undefined;
      }
      const rawError = isRecord(payload) && isRecord(payload.error)
        ? payload.error as DaemonErrorBody
        : undefined;
      const code = rawError?.code;
      const message = typeof rawError?.message === 'string'
        ? rawError.message
        : `Daemon request failed with HTTP ${response.status}`;
      const retryable = typeof rawError?.retryable === 'boolean' ? rawError.retryable : undefined;
      const details = isRecord(rawError?.details) ? rawError.details : undefined;
      if (typeof code === 'string' && SADOCK_ERROR_CODES.includes(code as SadockErrorCode)) {
        throw new SadockError(code as SadockErrorCode, message, {
          statusCode: response.status,
          ...(retryable !== undefined ? { retryable } : {}),
          ...(details !== undefined ? { details } : {}),
        });
      }
      throw new SadockError(response.status === 503 ? 'DAEMON_UNAVAILABLE' : 'INTERNAL_ERROR', message, {
        statusCode: response.status,
        ...(retryable !== undefined ? { retryable } : {}),
        ...(details !== undefined ? { details } : {}),
      });
    }

    if (response.status === 204) return undefined as T;
    try {
      return await response.json() as T;
    } catch (error) {
      throw new SadockError('INTERNAL_ERROR', 'Daemon returned an invalid JSON response', { cause: error });
    }
  }
}

export class ResilientDaemonClient implements IDaemonRpcClient {
  private client: IDaemonRpcClient;
  private readonly reconnect: () => Promise<IDaemonRpcClient>;
  private reconnecting: Promise<IDaemonRpcClient> | undefined;

  public constructor(options: ResilientDaemonClientOptions) {
    this.client = options.initialClient;
    this.reconnect = options.reconnect;
  }

  public getDaemonInfo(): Promise<DaemonInfo> { return this.call((client) => client.getDaemonInfo()); }
  public checkHealth(): Promise<{ ok: boolean; version: string }> { return this.call((client) => client.checkHealth()); }
  public mintLaunchCode(): Promise<LaunchCodeMintResponse> { return this.call((client) => client.mintLaunchCode()); }
  public mintSseTicket(): Promise<SseTicketResponse> { return this.call((client) => client.mintSseTicket()); }
  public renewBridgeLease(req: BridgeLeaseRequest): Promise<BridgeLeaseResponse> {
    return this.call((client) => client.renewBridgeLease(req));
  }
  public releaseBridgeLease(bridgeId: string): Promise<void> {
    return this.call((client) => client.releaseBridgeLease(bridgeId));
  }
  public requestShutdown(): Promise<void> { return this.call((client) => client.requestShutdown()); }
  public listModels(req?: ListModelsRequest): Promise<ListModelsResponse> {
    return this.call((client) => client.listModels(req));
  }
  public validate(req: ValidateRequest): Promise<ValidateResponse> {
    return this.call((client) => client.validate(req));
  }
  public dispatch(req: DispatchRequest, signal?: AbortSignal): Promise<DispatchResponse> {
    return this.call((client) => client.dispatch(req, signal), signal);
  }
  public dispatchInternal(req: InternalDispatchRequest, signal?: AbortSignal): Promise<DispatchResponse> {
    return this.call((client) => client.dispatchInternal(req, signal), signal);
  }
  public wait(req: WaitRequest, signal?: AbortSignal): Promise<WaitResponse> {
    return this.call((client) => client.wait(req, signal), signal);
  }
  public waitInternal(req: InternalWaitRequest, signal?: AbortSignal): Promise<WaitResponse> {
    return this.call((client) => client.waitInternal(req, signal), signal);
  }
  public detail(req: DetailRequest): Promise<DetailResponse> {
    return this.call((client) => client.detail(req));
  }
  public dashboard(req?: DashboardRequest): Promise<DashboardResponse> {
    return this.call((client) => client.dashboard(req));
  }
  public appSnapshot(req?: AppSnapshotRequest): Promise<AppSnapshot> {
    return this.call((client) => client.appSnapshot(req));
  }
  public appJobLogs(req: AppJobLogsRequest): Promise<AppJobLogsResponse> {
    return this.call((client) => client.appJobLogs(req));
  }
  public appThreadDetail(req: AppThreadDetailRequest): Promise<AppThreadDetailResponse> {
    return this.call((client) => client.appThreadDetail(req));
  }
  public appJobAction(req: AppJobActionRequest): Promise<AppJobActionResponse> {
    return this.call((client) => client.appJobAction(req));
  }
  public appGetConfig(): Promise<AppConfigView> { return this.call((client) => client.appGetConfig()); }
  public appSaveConfig(req: AppSaveConfigRequest): Promise<AppSaveConfigResponse> {
    return this.call((client) => client.appSaveConfig(req));
  }
  public appProbeEngines(req?: AppProbeEnginesRequest): Promise<AppProbeEnginesResponse> {
    return this.call((client) => client.appProbeEngines(req));
  }

  private async call<T>(operation: (client: IDaemonRpcClient) => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) throw abortReason(signal);
    try {
      return await operation(this.client);
    } catch (error) {
      if (signal?.aborted) throw abortReason(signal);
      if (!(error instanceof SadockError) || (error.code !== 'DAEMON_UNAVAILABLE' && error.code !== 'UNAUTHORIZED')) throw error;
      const replacement = await this.reconnectOnce();
      if (signal?.aborted) throw abortReason(signal);
      return operation(replacement);
    }
  }

  private reconnectOnce(): Promise<IDaemonRpcClient> {
    if (this.reconnecting !== undefined) return this.reconnecting;
    const reconnecting = this.reconnect().then((client) => {
      this.client = client;
      return client;
    }).finally(() => {
      if (this.reconnecting === reconnecting) this.reconnecting = undefined;
    });
    this.reconnecting = reconnecting;
    return reconnecting;
  }
}
