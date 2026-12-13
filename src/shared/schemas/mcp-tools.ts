import { z } from 'zod';
import { DEFAULT_MAX_BATCH_ITEMS, DASHBOARD_RESOURCE_URI, VERSION } from '../constants.js';
import {
  AbsolutePathSchema,
  arePathsOverlapping,
  BreakerStateSchema,
  DashboardUrlSchema,
  EngineKindSchema,
  EngineProbeInfoSchema,
  findOverlappingWritePaths,
  HostKindSchema,
  InternalEngineKindSchema,
  JobAttemptRecordSchema,
  JobLogEntrySchema,
  JobStatusSchema,
  JobSummaryViewSchema,
  NonEmptyStringSchema,
  NonNegativeIntSchema,
  PermissionModeSchema,
  PositiveIntSchema,
  ReadonlyTierSchema,
  SlotSummarySchema,
} from './common.js';

export const CompletionManifestSpecSchema = z.object({
  path: AbsolutePathSchema,
  expected_files: z.array(NonEmptyStringSchema).optional(),
}).strict();

export const PublicDispatchTaskInputSchema = z.object({
  name: NonEmptyStringSchema,
  engine: EngineKindSchema,
  model: NonEmptyStringSchema,
  provider: NonEmptyStringSchema.optional(),
  prompt: NonEmptyStringSchema,
  cwd: AbsolutePathSchema,
  permission_mode: PermissionModeSchema,
  idempotency_key: NonEmptyStringSchema,
  session_id: NonEmptyStringSchema.optional(),
  reasoning_effort: NonEmptyStringSchema.optional(),
  timeout_sec: PositiveIntSchema.optional(),
  auto_resume: z.boolean().optional(),
  write_paths: z.array(AbsolutePathSchema).min(1).optional(),
  completion_manifest: CompletionManifestSpecSchema.optional(),
}).strict();

type BatchTask = Pick<
  z.infer<typeof PublicDispatchTaskInputSchema>,
  'idempotency_key' | 'permission_mode' | 'write_paths'
>;

function refineTaskBatch(tasks: readonly BatchTask[], ctx: z.RefinementCtx): void {
  const seen = new Set<string>();
  const writerCount = tasks.filter((task) => task.permission_mode !== 'read-only').length;
  for (const [index, task] of tasks.entries()) {
    if (seen.has(task.idempotency_key)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [index, 'idempotency_key'],
        message: 'idempotency_key must be unique within a batch',
      });
    }
    seen.add(task.idempotency_key);
    if (writerCount >= 2 && task.permission_mode !== 'read-only' && !task.write_paths?.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [index, 'write_paths'],
        message: 'Each writable task must declare non-empty write_paths when a batch has multiple writers',
      });
    }
  }
  for (const conflict of findOverlappingWritePaths(tasks)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: [conflict.taskB, 'write_paths'],
      message: `Writable tasks ${conflict.taskA} and ${conflict.taskB} overlap: ${conflict.pathA} ↔ ${conflict.pathB}`,
    });
  }
}

export const PublicTasksSchema = z.array(PublicDispatchTaskInputSchema)
  .min(1)
  .max(DEFAULT_MAX_BATCH_ITEMS)
  .superRefine(refineTaskBatch);

export const ListModelsInputSchema = z.object({
  force_refresh: z.boolean().optional(),
  include_disabled: z.boolean().optional(),
}).strict();

export const ModelInfoSchema = z.object({
  engine: EngineKindSchema,
  provider: NonEmptyStringSchema.optional(),
  model: NonEmptyStringSchema,
  display_name: NonEmptyStringSchema,
  channel: NonEmptyStringSchema,
  max_effort: NonEmptyStringSchema,
  readonly_tier: ReadonlyTierSchema,
  enabled: z.boolean(),
  quota: z.string().optional(),
  breaker_state: BreakerStateSchema,
}).strict();

export const ListModelsOutputSchema = z.object({
  models: z.array(ModelInfoSchema),
  non_allowlisted_summary: z.array(z.string()),
  engines: z.array(EngineProbeInfoSchema),
  server_version: NonEmptyStringSchema,
  max_batch_items: PositiveIntSchema,
  global_max_concurrent: PositiveIntSchema,
}).strict();

export const ValidateInputSchema = z.object({ tasks: PublicTasksSchema }).strict();

export const ValidateTaskVerdictSchema = z.object({
  index: NonNegativeIntSchema,
  name: NonEmptyStringSchema,
  idempotency_key: NonEmptyStringSchema,
  valid: z.boolean(),
  idempotency_state: z.enum(['new', 'existing_match', 'existing_conflict']),
  existing_job_id: NonEmptyStringSchema.optional(),
  resolved_channel: NonEmptyStringSchema,
  readonly_tier: ReadonlyTierSchema,
  errors: z.array(z.string()),
  warnings: z.array(z.string()),
}).strict();

export const ValidateOutputSchema = z.object({
  valid: z.boolean(),
  verdicts: z.array(ValidateTaskVerdictSchema),
  batch_errors: z.array(z.string()),
  warnings: z.array(z.string()),
}).strict();

export const FallbackPolicySchema = z.object({
  enabled: z.boolean(),
  allowed_models: z.array(NonEmptyStringSchema).optional(),
}).strict();

export const DispatchInputSchema = z.object({
  tasks: PublicTasksSchema,
  wait_timeout_sec: NonNegativeIntSchema.optional(),
  auto_resume: z.boolean().optional(),
  fallback_policy: FallbackPolicySchema.optional(),
}).strict();

export const DispatchOutputSchema = z.object({
  batch_id: NonEmptyStringSchema,
  all_terminal: z.boolean(),
  all_succeeded: z.boolean(),
  running_job_ids: z.array(NonEmptyStringSchema),
  jobs: z.array(JobSummaryViewSchema),
  dashboard_url: DashboardUrlSchema,
  clamped_wait_timeout_sec: NonNegativeIntSchema,
}).strict();

export const WaitInputSchema = z.object({
  job_ids: z.array(NonEmptyStringSchema).min(1),
  wait_timeout_sec: NonNegativeIntSchema.optional(),
  cancel: z.boolean().optional(),
}).strict();

export const WaitOutputSchema = z.object({
  all_terminal: z.boolean(),
  all_succeeded: z.boolean(),
  running_job_ids: z.array(NonEmptyStringSchema),
  jobs: z.array(JobSummaryViewSchema),
  clamped_wait_timeout_sec: NonNegativeIntSchema,
}).strict();

export const DetailInputSchema = z.object({
  job_id: NonEmptyStringSchema.optional(),
  session_id: NonEmptyStringSchema.optional(),
  sections: z.array(z.enum(['summary', 'final_answer', 'attempts', 'logs', 'modified_files'])).optional(),
  cursor: NonNegativeIntSchema.optional(),
  limit: PositiveIntSchema.optional(),
}).strict().refine((input) => input.job_id !== undefined || input.session_id !== undefined, {
  message: 'At least one of job_id or session_id is required',
  path: ['job_id'],
});

export const DetailOutputSchema = z.object({
  job: JobSummaryViewSchema,
  final_answer: z.string().optional(),
  attempts: z.array(JobAttemptRecordSchema).optional(),
  logs: z.array(JobLogEntrySchema).optional(),
  modified_files: z.array(z.string()).optional(),
  next_cursor: NonNegativeIntSchema.optional(),
  has_more: z.boolean(),
}).strict();

export const DashboardInputSchema = z.object({ batch_id: NonEmptyStringSchema.optional() }).strict();
export const DashboardOutputSchema = z.object({
  dashboard_url: DashboardUrlSchema,
  resource_uri: z.literal(DASHBOARD_RESOURCE_URI),
  daemon_version: NonEmptyStringSchema,
  slots: SlotSummarySchema,
  batch_id: NonEmptyStringSchema.optional(),
  summary_jobs: z.array(z.object({
    job_id: NonEmptyStringSchema,
    name: NonEmptyStringSchema,
    engine: EngineKindSchema,
    model: NonEmptyStringSchema,
    status: JobStatusSchema,
    attempts_count: NonNegativeIntSchema,
  }).strict()),
}).strict();

export const MCP_TOOL_SCHEMAS = {
  sadock_list_models: { input: ListModelsInputSchema, output: ListModelsOutputSchema },
  sadock_validate: { input: ValidateInputSchema, output: ValidateOutputSchema },
  sadock_dispatch: { input: DispatchInputSchema, output: DispatchOutputSchema },
  sadock_wait: { input: WaitInputSchema, output: WaitOutputSchema },
  sadock_detail: { input: DetailInputSchema, output: DetailOutputSchema },
  sadock_dashboard: { input: DashboardInputSchema, output: DashboardOutputSchema },
} as const;

// Bridge-only trust envelope. None of these values are public tool arguments.
export const BridgeTrustContextSchema = z.object({
  host: HostKindSchema,
  env_depth: NonNegativeIntSchema,
  env_parent_job_id: NonEmptyStringSchema.optional(),
  capability_token: NonEmptyStringSchema.optional(),
}).strict();

export const InternalDispatchTaskInputSchema = z.object({
  name: NonEmptyStringSchema,
  engine: InternalEngineKindSchema,
  model: NonEmptyStringSchema,
  provider: NonEmptyStringSchema.optional(),
  prompt: NonEmptyStringSchema,
  cwd: AbsolutePathSchema,
  permission_mode: PermissionModeSchema,
  idempotency_key: NonEmptyStringSchema,
  session_id: NonEmptyStringSchema.optional(),
  reasoning_effort: NonEmptyStringSchema.optional(),
  timeout_sec: PositiveIntSchema.optional(),
  auto_resume: z.boolean().optional(),
  write_paths: z.array(AbsolutePathSchema).min(1).optional(),
  completion_manifest: CompletionManifestSpecSchema.optional(),
  metadata: z.record(z.unknown()).optional(),
}).strict();

export const InternalTasksSchema = z.array(InternalDispatchTaskInputSchema)
  .min(1)
  .max(DEFAULT_MAX_BATCH_ITEMS)
  .superRefine(refineTaskBatch);

export const InternalDispatchRequestSchema = z.object({
  tasks: InternalTasksSchema,
  wait_timeout_sec: NonNegativeIntSchema.optional(),
  auto_resume: z.boolean().optional(),
  fallback_policy: FallbackPolicySchema.optional(),
  trust: BridgeTrustContextSchema,
}).strict();

export const InternalWaitRequestSchema = z.object({
  job_ids: z.array(NonEmptyStringSchema).min(1),
  wait_timeout_sec: NonNegativeIntSchema.optional(),
  cancel: z.boolean().optional(),
  trust: BridgeTrustContextSchema,
}).strict();

// Keep these imports exercised as exported helpers for consumers building specialized validators.
export { arePathsOverlapping };
export const MCP_SCHEMA_VERSION = VERSION;
