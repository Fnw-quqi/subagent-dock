import { posix, win32 } from 'node:path';
import { z } from 'zod';
import { DEFAULT_DAEMON_HOST, DEFAULT_MAX_BATCH_ITEMS, HOST_KINDS } from '../constants.js';
import { SADOCK_ERROR_CODES } from '../errors.js';
import {
  JOB_STATUSES,
  SIDE_EFFECT_EVIDENCE_KINDS,
  type ArchiveCheckSummary,
  type SideEffectEvidenceInput,
} from '../state-machine.js';

export const NonEmptyStringSchema = z.string().regex(/\S/, 'Expected non-blank text');
// 限制 Codex 模型标识：非空、不含控制字符且有效值不以 `-` 开头（防 CLI 参数注入）。
export const CodexModelSlugSchema = NonEmptyStringSchema
  .max(256, 'Model slug must be at most 256 characters')
  .refine((value) => !/[\r\n\0]/.test(value), 'Model slug must not contain control characters')
  .refine((value) => !value.trim().startsWith('-'), 'Model slug must not start with "-"');
export const NonNegativeIntSchema = z.number().int().safe().nonnegative();
export const PositiveIntSchema = z.number().int().safe().positive();
export const TimestampSchema = z.string().datetime({ offset: true });
export const PortSchema = PositiveIntSchema.max(65535);
export const HostKindSchema = z.enum(HOST_KINDS);
export const EngineKindSchema = z.enum(['dsh', 'codex']);
export const InternalEngineKindSchema = z.enum([...EngineKindSchema.options, 'mock']);
export const PermissionModeSchema = z.enum(['read-only', 'workspace-write', 'danger-full-access']);
export const ReadonlyTierSchema = z.union([z.literal(1), z.literal(2), z.literal(3)]);
export const BreakerStateSchema = z.enum(['closed', 'open', 'half_open']);
export const JobStatusSchema = z.enum(JOB_STATUSES);
export const SadockErrorCodeSchema = z.enum(SADOCK_ERROR_CODES);
export const RetryClassSchema = z.enum(['backoff_r', 'track_a', 'track_b', 'contention']);

// A single leading backslash is drive-relative on Windows. UNC needs both a server and a share.
const winDevicePrefix = /^[\\/]{2}[?.](?:[\\/]|$)/;
const winDriveRoot = /^[a-z]:[\\/]/i;
const winUncRoot = /^\\\\[^\\/]+\\[^\\/]+/;
const slashUncRoot = /^\/\/[^\\/]+\/[^\\/]+/;

function isAbsolutePath(value: string): boolean {
  if (value.includes('\0') || winDevicePrefix.test(value)) return false;
  return posix.isAbsolute(value) || winDriveRoot.test(value) || winUncRoot.test(value);
}

export const AbsolutePathSchema = z.string().refine(isAbsolutePath, 'Expected an absolute path');

type PathOptions = { caseInsensitive?: boolean };

// Lexical only: //server/share can name both a POSIX path and a Windows UNC share.
function pathKeys(path: string, options: PathOptions = {}): string[] {
  if (!isAbsolutePath(path)) return [];
  const keys: string[] = [];
  const isPosix = posix.isAbsolute(path);
  if (isPosix) keys.push(`posix:${posix.normalize(path)}`);
  if (!isPosix || slashUncRoot.test(path)) {
    keys.push(`win:${win32.normalize(path).replaceAll('\\', '/')}`);
  }
  return keys.map((raw) => {
    const normalized = raw.normalize('NFC');
    const key = options.caseInsensitive === false ? normalized : normalized.toLowerCase();
    // Terminate the last component so /work/a is not a prefix of /work/ab.
    return key.endsWith('/') ? key : `${key}/`;
  });
}

export function arePathsOverlapping(pathA: string, pathB: string, options: PathOptions = {}): boolean {
  const a = pathKeys(pathA, options);
  const b = pathKeys(pathB, options);
  return a.some((ka) => b.some((kb) => ka.startsWith(kb) || kb.startsWith(ka)));
}

export function findOverlappingWritePaths<T extends {
  permission_mode: string;
  write_paths?: readonly string[] | undefined;
}>(tasks: readonly T[], options: PathOptions = {}) {
  const conflicts: { taskA: number; taskB: number; pathA: string; pathB: string }[] = [];
  const previous: { index: number; path: string }[] = [];
  for (const [index, task] of tasks.entries()) {
    if (task.permission_mode === 'read-only') continue;
    const paths = task.write_paths ?? [];
    for (const path of paths) {
      for (const other of previous) {
        if (arePathsOverlapping(other.path, path, options)) {
          conflicts.push({ taskA: other.index, taskB: index, pathA: other.path, pathB: path });
        }
      }
    }
    for (const path of paths) previous.push({ index, path });
  }
  return conflicts;
}

export const ProcessFingerprintSchema = z.object({
  pid: PositiveIntSchema,
  // Native start-time identifiers can be opaque strings (e.g. high-precision OS ticks).
  process_start_time: z.union([NonEmptyStringSchema, NonNegativeIntSchema]),
  boot_id: NonEmptyStringSchema.optional(),
}).strict();

export const ArchiveCheckSummarySchema = z.object({
  frames: NonNegativeIntSchema,
  bytes: NonNegativeIntSchema,
  checksum_verified: z.boolean(),
  terminator_found: z.boolean(),
}).strict() satisfies z.ZodType<ArchiveCheckSummary>;

export const SideEffectEvidenceSchema = z.object({
  kind: z.enum(SIDE_EFFECT_EVIDENCE_KINDS),
  tool_call_count: NonNegativeIntSchema,
  archive_check: ArchiveCheckSummarySchema.optional(),
  stream_complete: z.boolean(),
}).strict() satisfies z.ZodType<SideEffectEvidenceInput>;

export const AttemptLogPathsSchema = z.object({
  stdout: AbsolutePathSchema,
  stderr: AbsolutePathSchema,
}).strict();

const executionFields = {
  status: JobStatusSchema,
  error_code: SadockErrorCodeSchema.optional(),
  error_message: z.string().optional(),
  session_id: NonEmptyStringSchema.optional(),
};

export const JobAttemptRecordSchema = z.object({
  ...executionFields,
  attempt: PositiveIntSchema,
  started_at: TimestampSchema,
  ended_at: TimestampSchema.optional(),
  reason: NonEmptyStringSchema,
  progress_made: z.boolean(),
  duration_ms: NonNegativeIntSchema.optional(),
  retry_class: RetryClassSchema.optional(),
  overload_exhausted_reason: NonEmptyStringSchema.optional(),
  side_effect_evidence: SideEffectEvidenceSchema,
  process_fingerprint: ProcessFingerprintSchema.optional(),
  log_paths: AttemptLogPathsSchema.optional(),
}).strict();

export const JobLogEntrySchema = z.object({
  seq: NonNegativeIntSchema,
  ts: TimestampSchema,
  stream: z.enum(['stdout', 'stderr', 'event']),
  text: z.string(),
}).strict();

export const TokenUsageSummarySchema = z.object({
  input_tokens: NonNegativeIntSchema.optional(),
  output_tokens: NonNegativeIntSchema.optional(),
  total_tokens: NonNegativeIntSchema.optional(),
}).strict();

export const CompletionManifestSpecSchema = z.object({
  path: AbsolutePathSchema,
  expected_files: z.array(NonEmptyStringSchema).optional(),
}).strict();

export const FallbackPolicySchema = z.object({
  enabled: z.boolean(),
  allowed_models: z.array(NonEmptyStringSchema).optional(),
}).strict();

const jobFields = {
  ...executionFields,
  job_id: NonEmptyStringSchema,
  batch_id: NonEmptyStringSchema,
  idempotency_key: NonEmptyStringSchema,
  name: NonEmptyStringSchema,
  channel: NonEmptyStringSchema,
  model: NonEmptyStringSchema,
  provider: NonEmptyStringSchema.optional(),
  permission_mode: PermissionModeSchema,
  readonly_tier: ReadonlyTierSchema,
  state_version: NonNegativeIntSchema,
  final_answer: z.string().optional(),
};

export const JobSummaryViewSchema = z.object({
  ...jobFields,
  engine: EngineKindSchema,
  attempts_count: NonNegativeIntSchema,
  duration_ms: NonNegativeIntSchema.optional(),
  created_at: TimestampSchema.optional(),
  started_at: TimestampSchema.optional(),
  ended_at: TimestampSchema.optional(),
  usage: TokenUsageSummarySchema.optional(),
  replayed_from_idempotency: z.boolean().optional(),
  preview_lines: z.array(z.string()).max(3).optional(),
}).strict();

export const JobRecordSchema = z.object({
  ...jobFields,
  engine: InternalEngineKindSchema,
  request_fingerprint: NonEmptyStringSchema,
  prompt: NonEmptyStringSchema,
  cwd: AbsolutePathSchema,
  cancel_tombstone: z.boolean(),
  active_fingerprint: ProcessFingerprintSchema.optional(),
  parent_job_id: NonEmptyStringSchema.optional(),
  nesting_depth: NonNegativeIntSchema,
  created_at: TimestampSchema,
  updated_at: TimestampSchema,
  started_at: TimestampSchema.optional(),
  ended_at: TimestampSchema.optional(),
  modified_files: z.array(NonEmptyStringSchema),
  write_paths: z.array(AbsolutePathSchema),
  attempts: z.array(JobAttemptRecordSchema),
  usage: TokenUsageSummarySchema.optional(),
  reasoning_effort: NonEmptyStringSchema.optional(),
  timeout_sec: PositiveIntSchema.optional(),
  auto_resume: z.boolean().optional(),
  completion_manifest: CompletionManifestSpecSchema.optional(),
  fallback_policy: FallbackPolicySchema.optional(),
  fallback_from_model: NonEmptyStringSchema.optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
}).strict();

export const BatchRecordSchema = z.object({
  batch_id: NonEmptyStringSchema,
  created_at: TimestampSchema,
  host: HostKindSchema,
  job_ids: z.array(NonEmptyStringSchema).min(1).max(DEFAULT_MAX_BATCH_ITEMS),
}).strict();

// Exact round-trip rejects credentials, launch codes, query parameters and fragments.
export const DashboardUrlSchema = z.string().refine((value) => {
  const prefix = `http://${DEFAULT_DAEMON_HOST}:`;
  const port = Number(value.slice(prefix.length, -1));
  return PortSchema.safeParse(port).success && value === `${prefix}${port}/`;
}, 'Expected a bare loopback dashboard URL');

export const DaemonInfoSchema = z.object({
  pid: PositiveIntSchema,
  host: z.literal(DEFAULT_DAEMON_HOST),
  port: PortSchema,
  started_at: TimestampSchema,
  version: NonEmptyStringSchema,
  base_url: DashboardUrlSchema,
}).strict();

export const EngineProbeInfoSchema = z.object({
  engine: EngineKindSchema,
  available: z.boolean(),
  version: NonEmptyStringSchema.optional(),
  resolved_bin: NonEmptyStringSchema.optional(),
  source: z.enum(['env', 'config', 'path', 'bundle', 'builtin', 'missing']),
  readonly_tier: ReadonlyTierSchema,
  sandbox_verified: z.boolean().optional(),
  sandbox_cached: z.boolean().optional(),
  sandbox_probed_at: TimestampSchema.optional(),
  sandbox_probe_model: CodexModelSlugSchema.optional(),
  sandbox_warning: z.string().optional(),
  error: z.string().optional(),
}).strict();

export const SlotSummarySchema = z.object({
  active: NonNegativeIntSchema,
  queued: NonNegativeIntSchema,
  max: PositiveIntSchema,
}).strict();

export const ChannelHealthViewSchema = z.object({
  channel: NonEmptyStringSchema,
  state: BreakerStateSchema,
  active: NonNegativeIntSchema,
  queued: NonNegativeIntSchema,
  max_concurrent: PositiveIntSchema,
  recent_hard_errors: NonNegativeIntSchema,
}).strict();

export const TranscriptStepKindSchema = z.enum(['thinking', 'tool_call', 'attempt_switch']);
export const TranscriptStepStatusSchema = z.enum(['running', 'completed', 'failed', 'info']);

export const TranscriptStepSchema = z.object({
  id: NonEmptyStringSchema,
  kind: TranscriptStepKindSchema,
  attempt: PositiveIntSchema.optional(),
  ts: TimestampSchema.optional(),
  title: NonEmptyStringSchema,
  summary: z.string().optional(),
  tool_name: NonEmptyStringSchema.optional(),
  tool_input: z.string().optional(),
  tool_output: z.string().optional(),
  status: TranscriptStepStatusSchema.optional(),
  truncated: z.boolean().optional(),
}).strict();

export const ThreadTurnViewSchema = z.object({
  turn_index: PositiveIntSchema,
  job_id: NonEmptyStringSchema,
  batch_id: NonEmptyStringSchema,
  name: NonEmptyStringSchema,
  engine: EngineKindSchema,
  provider: NonEmptyStringSchema.optional(),
  model: NonEmptyStringSchema,
  channel: NonEmptyStringSchema,
  status: JobStatusSchema,
  session_id: NonEmptyStringSchema.optional(),
  parent_job_id: NonEmptyStringSchema.optional(),
  cwd: AbsolutePathSchema,
  permission_mode: PermissionModeSchema,
  readonly_tier: ReadonlyTierSchema,
  write_paths: z.array(AbsolutePathSchema),
  reasoning_effort: NonEmptyStringSchema.optional(),
  prompt: z.string(),
  prompt_truncated: z.boolean().optional(),
  steps: z.array(TranscriptStepSchema),
  steps_truncated: z.boolean().optional(),
  final_answer: z.string().optional(),
  final_answer_truncated: z.boolean().optional(),
  error_code: SadockErrorCodeSchema.optional(),
  error_message: z.string().optional(),
  attempts_count: NonNegativeIntSchema,
  duration_ms: NonNegativeIntSchema.optional(),
  created_at: TimestampSchema,
  started_at: TimestampSchema.optional(),
  ended_at: TimestampSchema.optional(),
  usage: TokenUsageSummarySchema.optional(),
  modified_files: z.array(z.string()),
}).strict();

export const HomePathsSchema = z.object({
  homeDir: AbsolutePathSchema,
  configPath: AbsolutePathSchema,
  daemonStatePath: AbsolutePathSchema,
  daemonLockPath: AbsolutePathSchema,
  daemonTokenPath: AbsolutePathSchema,
  ledgerDir: AbsolutePathSchema,
  backupsDir: AbsolutePathSchema,
}).strict();
