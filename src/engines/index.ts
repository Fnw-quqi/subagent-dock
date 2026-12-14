import { join } from 'node:path';
import { homedir } from 'node:os';
import type { EngineKind, IClock, IEngineDriver } from '../shared/index.js';
import { DefaultBinaryDiscovery } from './binary-discovery.js';
import { CodexSandboxConformanceProber } from './codex-conformance.js';
import { CodexExecDriver } from './codex-driver.js';
import type { IBinaryDiscovery, IProcessRunner, IZstdArchiveVerifier } from './contracts.js';
import { DshHeadlessDriver } from './dsh-driver.js';
import { CrossPlatformProcessRunner } from './process-runner.js';
import { DshZstdArchiveVerifier } from './zstd-verifier.js';

export * from './contracts.js';
export * from './binary-discovery.js';
export * from './process-runner.js';
export * from './xxh64.js';
export * from './zstd-verifier.js';
export * from './codex-conformance.js';
export * from './codex-driver.js';
export * from './dsh-protocol.js';
export * from './dsh-driver.js';

export interface CreateDefaultEngineDriversOptions {
  readonly homeDir?: string | undefined;
  readonly dshHomeDir?: string | undefined;
  readonly codexHomeDir?: string | undefined;
  readonly clock?: IClock | undefined;
  readonly binaryDiscovery?: IBinaryDiscovery | undefined;
  readonly processRunner?: IProcessRunner | undefined;
  readonly zstdVerifier?: IZstdArchiveVerifier | undefined;
  readonly runCodexConformanceOnProbe?: boolean | undefined;
}

export function createDefaultEngineDrivers(
  options: CreateDefaultEngineDriversOptions = {},
): Record<EngineKind, IEngineDriver> {
  const binaryDiscovery = options.binaryDiscovery ?? new DefaultBinaryDiscovery();
  const processRunner = options.processRunner ?? new CrossPlatformProcessRunner();
  const zstdVerifier = options.zstdVerifier ?? new DshZstdArchiveVerifier();
  const dshHomeDir = options.dshHomeDir ?? process.env['DSH_HOME'] ?? join(homedir(), '.dsh');
  const codexHomeDir = options.codexHomeDir ?? process.env['CODEX_HOME'] ?? join(homedir(), '.codex');
  const conformanceProber = new CodexSandboxConformanceProber({
    processRunner,
    codexHomeDir,
    ...(options.homeDir !== undefined
      ? { cacheFilePath: join(options.homeDir, 'engine-probes.json') }
      : {}),
    clock: options.clock,
  });

  return {
    codex: new CodexExecDriver({
      binaryDiscovery,
      processRunner,
      conformanceProber,
      codexHomeDir,
      runConformanceOnProbe: options.runCodexConformanceOnProbe ?? false,
    }),
    dsh: new DshHeadlessDriver(binaryDiscovery, processRunner, zstdVerifier, dshHomeDir),
  };
}
