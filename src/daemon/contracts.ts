import type { IncomingHttpHeaders, ServerResponse } from 'node:http';
import type { SadockOrchestrator } from '../core/orchestrator.js';
import type { CreateSadockOrchestratorOptions } from '../index.js';
import type {
  BridgeLeaseRequest,
  BridgeLeaseResponse,
  DaemonInfo,
  HomePaths,
  IClock,
  IDaemonClient,
  LaunchCodeMintResponse,
  ProcessLivenessProbe,
  RunningDaemonHandle,
  SseTicketResponse,
} from '../shared/index.js';

export const DEFAULT_BRIDGE_HEARTBEAT_MS = 60_000;
export const DEFAULT_BRIDGE_LEASE_TTL_MS = 180_000;
export const DEFAULT_SSE_TICKET_TTL_MS = 30_000;
export const DEFAULT_SSE_KEEPALIVE_MS = 15_000;
export const MAX_DAEMON_JSON_BODY_BYTES = 1024 * 1024;
export const MAX_ACTIVE_SINGLE_USE_CODES = 64;

export interface SingleUseCodeMintResult {
  readonly code: string;
  readonly expires_at_ms: number;
}

export interface ITicketStore {
  mintLaunchCode(): SingleUseCodeMintResult;
  consumeLaunchCode(code: string): void;
  mintSseTicket(): SingleUseCodeMintResult;
  consumeSseTicket(ticket: string): void;
}

export interface IDaemonSecurityPolicy {
  assertLoopbackHost(headers: IncomingHttpHeaders, expectedPort: number): void;
  assertLoopbackOrigin(
    headers: IncomingHttpHeaders,
    expectedPort: number,
    options?: { requireOrigin?: boolean },
  ): void;
  assertBearerToken(headers: IncomingHttpHeaders, expectedToken: string): void;
  applyHardenedHeaders(res: ServerResponse, options?: { isHtmlDocument?: boolean }): void;
}

export type DashboardHtmlLoader = (overridePath?: string) => Promise<string>;

export interface IDaemonRpcClient extends IDaemonClient {
  checkHealth(): Promise<{ ok: boolean; version: string }>;
  mintLaunchCode(): Promise<LaunchCodeMintResponse>;
  mintSseTicket(): Promise<SseTicketResponse>;
  renewBridgeLease(req: BridgeLeaseRequest): Promise<BridgeLeaseResponse>;
  releaseBridgeLease(bridgeId: string): Promise<void>;
  requestShutdown(): Promise<void>;
}

export interface StartDaemonServerOptions {
  readonly homeDir?: string | undefined;
  readonly homePaths?: HomePaths | undefined;
  readonly preferredPort?: number | undefined;
  readonly idleShutdownMs?: number | undefined;
  readonly clock?: IClock | undefined;
  readonly orchestrator?: SadockOrchestrator | undefined;
  readonly drivers?: CreateSadockOrchestratorOptions['drivers'] | undefined;
  readonly allowMockEngine?: boolean | undefined;
  readonly isProcessAlive?: ProcessLivenessProbe | undefined;
  readonly dashboardHtmlPath?: string | undefined;
  readonly bridgeLeaseTtlMs?: number | undefined;
  readonly sseKeepaliveMs?: number | undefined;
  readonly securityPolicy?: IDaemonSecurityPolicy | undefined;
  readonly ticketStore?: ITicketStore | undefined;
  readonly loadDashboardHtml?: DashboardHtmlLoader | undefined;
  readonly onStopped?: (() => void) | undefined;
}

export interface RunningDaemonServerHandle extends RunningDaemonHandle {
  readonly info: DaemonInfo;
  readonly token: string;
  readonly homePaths: HomePaths;
  readonly orchestrator: SadockOrchestrator;
  mintLaunchCode(): LaunchCodeMintResponse;
  waitForStop(): Promise<void>;
}

export interface EnsureDaemonOptions {
  readonly homeDir?: string | undefined;
  readonly homePaths?: HomePaths | undefined;
  readonly preferredPort?: number | undefined;
  readonly idleShutdownMs?: number | undefined;
  readonly cliEntryPath?: string | undefined;
  readonly spawnTimeoutMs?: number | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly isProcessAlive?: ProcessLivenessProbe | undefined;
  /** Optional custom spawner hook for deterministic tests. */
  readonly spawnDaemonProcess?: ((args: {
    homePaths: HomePaths;
    preferredPort?: number | undefined;
    idleShutdownMs?: number | undefined;
  }) => Promise<void>) | undefined;
}

export interface CliDaemonBindings {
  ensureDaemonRunning(options?: EnsureDaemonOptions): Promise<IDaemonRpcClient>;
  startSadockDaemon(options?: StartDaemonServerOptions): Promise<RunningDaemonServerHandle>;
  loadDashboardHtml?: DashboardHtmlLoader | undefined;
  openExternalUrl?: ((url: string) => Promise<void>) | undefined;
}
