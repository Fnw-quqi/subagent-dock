import { z } from 'zod';
import {
  ChannelHealthViewSchema,
  CodexModelSlugSchema,
  DaemonInfoSchema,
  EngineKindSchema,
  EngineProbeInfoSchema,
  JobAttemptRecordSchema,
  JobLogEntrySchema,
  JobSummaryViewSchema,
  NonEmptyStringSchema,
  NonNegativeIntSchema,
  PositiveIntSchema,
  SlotSummarySchema,
  ThreadTurnViewSchema,
  TokenUsageSummarySchema,
} from './common.js';
import { SadockConfigSchema, UiSafeConfigPatchSchema, UiSafeConfigSchema } from './config.js';

export const AppSnapshotInputSchema = z.object({
  since_version: NonNegativeIntSchema.optional(),
}).strict();

export const AppSnapshotOutputSchema = z.object({
  snapshot_version: NonNegativeIntSchema,
  generated_at: z.string().datetime({ offset: true }),
  daemon: DaemonInfoSchema,
  slots: SlotSummarySchema,
  channels: z.array(ChannelHealthViewSchema),
  jobs: z.array(JobSummaryViewSchema),
  totals: z.object({
    total_jobs: NonNegativeIntSchema,
    succeeded: NonNegativeIntSchema,
    failed: NonNegativeIntSchema,
    cancelled: NonNegativeIntSchema,
    running: NonNegativeIntSchema,
  }).strict(),
  tokens: TokenUsageSummarySchema,
}).strict();

export const AppJobLogsInputSchema = z.object({
  job_id: NonEmptyStringSchema,
  cursor: NonNegativeIntSchema.optional(),
  limit_bytes: PositiveIntSchema.optional(),
}).strict();

export const AppJobLogsOutputSchema = z.object({
  job_id: NonEmptyStringSchema,
  entries: z.array(JobLogEntrySchema),
  next_cursor: NonNegativeIntSchema.optional(),
  has_more: z.boolean(),
  modified_files: z.array(z.string()),
  attempts: z.array(JobAttemptRecordSchema),
}).strict();

export const AppThreadDetailInputSchema = z.object({
  job_id: NonEmptyStringSchema,
  turn_offset: NonNegativeIntSchema.optional(),
  max_turns: PositiveIntSchema.max(24).optional(),
}).strict();

export const AppThreadDetailOutputSchema = z.object({
  focus_job_id: NonEmptyStringSchema,
  engine: EngineKindSchema,
  session_id: NonEmptyStringSchema.optional(),
  total_turns: PositiveIntSchema,
  turn_offset: NonNegativeIntSchema,
  has_more_turns: z.boolean(),
  turns: z.array(ThreadTurnViewSchema),
}).strict();

export const AppJobActionInputSchema = z.object({
  action: z.enum(['cancel', 'cancel_all', 'retry', 'reset_breaker']),
  target_id: NonEmptyStringSchema.optional(),
}).strict().superRefine((input, ctx) => {
  if (input.action !== 'cancel_all' && input.target_id === undefined) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['target_id'], message: 'target_id is required for this action' });
  }
});

export const AppJobActionOutputSchema = z.object({
  ok: z.boolean(),
  action: z.enum(['cancel', 'cancel_all', 'retry', 'reset_breaker']),
  affected_ids: z.array(NonEmptyStringSchema),
  message: z.string(),
}).strict();

export const AppGetConfigInputSchema = z.object({}).strict();
export const AppGetConfigOutputSchema = z.object({
  config: UiSafeConfigSchema,
  engines: z.array(EngineProbeInfoSchema),
}).strict();

export const AppSaveConfigInputSchema = z.object({
  config_version: NonNegativeIntSchema,
  patch: UiSafeConfigPatchSchema,
}).strict();

export const AppSaveConfigOutputSchema = z.object({
  config: UiSafeConfigSchema,
  backup_path: z.string().optional(),
}).strict();

export const AppProbeEnginesInputSchema = z.object({
  verify_sandbox: z.boolean().optional(),
  force_refresh: z.boolean().optional(),
  codex_model: CodexModelSlugSchema.optional(),
}).strict();
export const AppProbeEnginesOutputSchema = z.object({ engines: z.array(EngineProbeInfoSchema) }).strict();

export const APP_TOOL_SCHEMAS = {
  app_snapshot: { input: AppSnapshotInputSchema, output: AppSnapshotOutputSchema },
  app_job_logs: { input: AppJobLogsInputSchema, output: AppJobLogsOutputSchema },
  app_thread_detail: { input: AppThreadDetailInputSchema, output: AppThreadDetailOutputSchema },
  app_job_action: { input: AppJobActionInputSchema, output: AppJobActionOutputSchema },
  app_get_config: { input: AppGetConfigInputSchema, output: AppGetConfigOutputSchema },
  app_save_config: { input: AppSaveConfigInputSchema, output: AppSaveConfigOutputSchema },
  app_probe_engines: { input: AppProbeEnginesInputSchema, output: AppProbeEnginesOutputSchema },
} as const;

export const AuthExchangeRequestSchema = z.object({
  code: NonEmptyStringSchema,
}).strict();

export const AuthExchangeResponseSchema = z.object({
  token: NonEmptyStringSchema,
}).strict();

export const HealthzResponseSchema = z.object({
  ok: z.boolean(),
  version: z.string(),
}).strict();

// Full config remains a local persistence shape; UI endpoint contracts intentionally use UiSafeConfigSchema.
export const LocalConfigPersistenceSchema = SadockConfigSchema;
