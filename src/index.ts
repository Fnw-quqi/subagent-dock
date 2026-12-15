import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_DAEMON_HOST,
  DEFAULT_DAEMON_PORT,
  VERSION,
  type DaemonInfo,
  type HomePaths,
  type IAntiRecursionGuard,
  type IChannelCircuitBreaker,
  type IClock,
  type IConfigStore,
  type IEngineDriver,
  type ILedgerStore,
  type IManifestVerifier,
  type ISlotScheduler,
  type InternalEngineKind,
  type ProcessLivenessProbe,
  type RequestFingerprintFn,
} from './shared/index.js';
import {
  JsonlLedgerStore,
  YamlConfigStore,
  computeRequestFingerprint,
  isProcessFingerprintAlive,
  resolveHomePaths,
} from './storage/index.js';
import {
  AntiRecursionGuard,
  ChannelCircuitBreaker,
  CompletionManifestVerifier,
  SadockOrchestrator,
  SystemClock,
  TwoLevelSlotScheduler,
} from './core/index.js';
import { createDefaultEngineDrivers } from './engines/index.js';

export * from './shared/index.js';
export * from './storage/index.js';
export * from './core/index.js';
export * from './engines/index.js';
export * from './daemon/index.js';
export * from './mcp/index.js';
export * from './setup/index.js';

export interface CreateSadockOrchestratorOptions {
  homeDir?: string;
  homePaths?: HomePaths;
  dshHomeDir?: string;
  codexHomeDir?: string;
  runCodexConformanceOnProbe?: boolean;
  clock?: IClock;
  daemonInfo?: DaemonInfo | (() => DaemonInfo);
  drivers?:
    | Partial<Record<InternalEngineKind, IEngineDriver>>
    | ReadonlyMap<string, IEngineDriver>
    | readonly IEngineDriver[];
  configStore?: IConfigStore;
  ledgerStore?: ILedgerStore;
  scheduler?: ISlotScheduler;
  breaker?: IChannelCircuitBreaker;
  antiRecursion?: IAntiRecursionGuard;
  manifestVerifier?: IManifestVerifier;
  manifestPollIntervalMs?: number;
  requestFingerprintFn?: RequestFingerprintFn;
  isProcessAlive?: ProcessLivenessProbe;
  allowMockEngine?: boolean;
  launchStaggerMs?: { readonly min: number; readonly max: number } | false;
  random?: () => number;
}

export function createSadockOrchestrator(
  options: CreateSadockOrchestratorOptions = {},
): { orchestrator: SadockOrchestrator; homePaths: HomePaths } {
  const clock = options.clock ?? new SystemClock();
  const homePaths = options.homePaths ?? resolveHomePaths(options.homeDir);
  const configStore = options.configStore ?? new YamlConfigStore(homePaths);
  const ledgerStore = options.ledgerStore ?? new JsonlLedgerStore(homePaths.ledgerDir);
  const scheduler = options.scheduler ?? new TwoLevelSlotScheduler();
  const breaker = options.breaker ?? new ChannelCircuitBreaker(clock);
  const antiRecursion = options.antiRecursion ?? new AntiRecursionGuard();
  const manifestVerifier =
    options.manifestVerifier ?? new CompletionManifestVerifier(clock, options.manifestPollIntervalMs);
  const defaultDaemonInfo: DaemonInfo = {
    pid: process.pid,
    host: DEFAULT_DAEMON_HOST,
    port: DEFAULT_DAEMON_PORT,
    started_at: clock.nowIso(),
    version: VERSION,
    base_url: `http://${DEFAULT_DAEMON_HOST}:${DEFAULT_DAEMON_PORT}/`,
  };

  const orchestrator = new SadockOrchestrator({
    configStore,
    ledgerStore,
    scheduler,
    breaker,
    antiRecursion,
    manifestVerifier,
    drivers:
      options.drivers ??
      createDefaultEngineDrivers({
        homeDir: homePaths.homeDir,
        dshHomeDir: options.dshHomeDir ?? process.env['DSH_HOME'] ?? join(homedir(), '.dsh'),
        codexHomeDir: options.codexHomeDir ?? process.env['CODEX_HOME'] ?? join(homedir(), '.codex'),
        ...(options.runCodexConformanceOnProbe !== undefined
          ? { runCodexConformanceOnProbe: options.runCodexConformanceOnProbe }
          : {}),
        clock,
      }),
    computeRequestFingerprint: options.requestFingerprintFn ?? computeRequestFingerprint,
    isProcessAlive: options.isProcessAlive ?? ((fp) => isProcessFingerprintAlive(fp)),
    daemonInfo: options.daemonInfo ?? defaultDaemonInfo,
    clock,
    ...(options.allowMockEngine !== undefined ? { allowMockEngine: options.allowMockEngine } : {}),
    ...(options.launchStaggerMs !== undefined ? { launchStaggerMs: options.launchStaggerMs } : {}),
    ...(options.random !== undefined ? { random: options.random } : {}),
  });

  return { orchestrator, homePaths };
}
