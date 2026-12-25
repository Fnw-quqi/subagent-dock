import type {
  AttemptLogPaths,
  EngineKind,
  EngineProbeInfo,
  ProcessFingerprint,
  SideEffectEvidence,
  TokenUsageSummary,
} from '../shared/index.js';

export type { EngineProbeOptions } from '../shared/contracts.js';

export interface DiscoveredBinaryInfo extends EngineProbeInfo {
  readonly binary_mtime_ms?: number | undefined;
}

export interface BinaryDiscoveryOptions {
  readonly binOverride?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly probeVersion?: boolean | undefined;
  readonly forceRefresh?: boolean | undefined;
}

export interface IBinaryDiscovery {
  discover(engine: EngineKind, options?: BinaryDiscoveryOptions): Promise<DiscoveredBinaryInfo>;
}

export type ProcessCleanupStrategy =
  | 'posix-pgid'
  | 'win32-job-object'
  | 'win32-taskkill'
  | 'single-pid';

export interface ManagedProcessSpec {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env?: Readonly<Record<string, string>> | undefined;
  readonly stdinText?: string | undefined;
  readonly logPaths?: AttemptLogPaths | undefined;
  readonly onStdoutLine?: ((line: string, truncated?: boolean) => void) | undefined;
  readonly onStderrLine?: ((line: string, truncated?: boolean) => void) | undefined;
  readonly timeoutMs?: number | undefined;
  readonly killGraceMs?: number | undefined;
}

export interface ManagedProcessExit {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly timedOut: boolean;
  readonly stoppedByCaller: boolean;
  readonly durationMs: number;
  readonly stdoutTail: string;
  readonly stderrTail: string;
  readonly cleanupStrategy: ProcessCleanupStrategy;
}

export interface ManagedProcessHandle {
  readonly pid: number;
  readonly fingerprint: ProcessFingerprint;
  readonly cleanupStrategy: ProcessCleanupStrategy;
  readonly exit: Promise<ManagedProcessExit>;
  stop(reason?: string): Promise<void>;
}

export interface BufferedProcessResult extends ManagedProcessExit {
  readonly stdout: string;
  readonly stderr: string;
}

export interface IProcessRunner {
  spawn(spec: ManagedProcessSpec): Promise<ManagedProcessHandle>;
  runBuffered(
    spec: Omit<ManagedProcessSpec, 'logPaths'> & { readonly maxBytes?: number | undefined },
  ): Promise<BufferedProcessResult>;
}

export interface ZstdVerifyOptions {
  readonly maxUncompressedBytes?: number | undefined;
  readonly maxFrames?: number | undefined;
}

export interface ZstdArchiveVerifyResult {
  readonly verified: boolean;
  readonly reason?: string | undefined;
  readonly frames: number;
  readonly compressed_bytes: number;
  readonly uncompressed_bytes: number;
  readonly checksum_present: boolean;
  readonly checksum_verified: boolean;
  readonly terminator_found: boolean;
  readonly tool_call_count: number;
  readonly session_id?: string | undefined;
  readonly final_answer?: string | undefined;
  readonly modified_files: readonly string[];
  readonly usage?: TokenUsageSummary | undefined;
  readonly side_effect_evidence: SideEffectEvidence;
}

export interface IZstdArchiveVerifier {
  verifyFile(archivePath: string, options?: ZstdVerifyOptions): Promise<ZstdArchiveVerifyResult>;
  verifyBuffer(buffer: Uint8Array, options?: ZstdVerifyOptions): Promise<ZstdArchiveVerifyResult>;
}
