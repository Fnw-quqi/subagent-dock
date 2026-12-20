import type { z } from 'zod';
import {
  AppGetConfigInputSchema,
  AppGetConfigOutputSchema,
  AppJobActionInputSchema,
  AppJobActionOutputSchema,
  AppJobLogsInputSchema,
  AppJobLogsOutputSchema,
  AppProbeEnginesInputSchema,
  AppProbeEnginesOutputSchema,
  AppSaveConfigInputSchema,
  AppSaveConfigOutputSchema,
  AppSnapshotInputSchema,
  AppSnapshotOutputSchema,
  AppThreadDetailInputSchema,
  AppThreadDetailOutputSchema,
  AuthExchangeRequestSchema,
  AuthExchangeResponseSchema,
  BridgeTrustContextSchema,
  ChannelHealthViewSchema,
  ChannelRuleSchema,
  CompletionManifestSpecSchema,
  CodexTransportModeSchema,
  DashboardInputSchema,
  DashboardOutputSchema,
  DaemonInfoSchema,
  DetailInputSchema,
  DetailOutputSchema,
  DispatchInputSchema,
  DispatchOutputSchema,
  EngineBinOverridesSchema,
  EngineKindSchema,
  EngineProbeInfoSchema,
  FallbackPolicySchema,
  HealthzResponseSchema,
  HomePathsSchema,
  InternalDispatchRequestSchema,
  InternalDispatchTaskInputSchema,
  InternalEngineKindSchema,
  InternalWaitRequestSchema,
  JobAttemptRecordSchema,
  JobLogEntrySchema,
  JobRecordSchema,
  JobStatusSchema,
  JobSummaryViewSchema,
  ListModelsInputSchema,
  ListModelsOutputSchema,
  ModelAllowlistEntrySchema,
  ModelInfoSchema,
  PermissionModeSchema,
  ProcessFingerprintSchema,
  PublicDispatchTaskInputSchema,
  ReadonlyTierSchema,
  RetryClassSchema,
  SadockConfigSchema,
  SideEffectEvidenceSchema,
  SlotSummarySchema,
  ThreadTurnViewSchema,
  TokenUsageSummarySchema,
  TranscriptStepKindSchema,
  TranscriptStepSchema,
  TranscriptStepStatusSchema,
  UiBeamPaletteSchema,
  UiLanguageSchema,
  UiPreferencesPatchSchema,
  UiPreferencesSchema,
  UiSafeConfigPatchSchema,
  UiSafeConfigSchema,
  UiThemePreferenceSchema,
  ValidateInputSchema,
  ValidateOutputSchema,
  ValidateTaskVerdictSchema,
  WaitInputSchema,
  WaitOutputSchema,
  BatchRecordSchema,
  BreakerStateSchema,
} from './schemas/index.js';

export { isTerminalStatus, TERMINAL_JOB_STATUSES } from './state-machine.js';
export type { JobStatus } from './state-machine.js';

type Infer<S extends z.ZodType> = z.infer<S>;

export type EngineKind = Infer<typeof EngineKindSchema>;
export type InternalEngineKind = Infer<typeof InternalEngineKindSchema>;
export type CodexTransportMode = Infer<typeof CodexTransportModeSchema>;
export type PermissionMode = Infer<typeof PermissionModeSchema>;
export type ReadonlyTier = Infer<typeof ReadonlyTierSchema>;
export type BreakerState = Infer<typeof BreakerStateSchema>;
export type UiLanguage = Infer<typeof UiLanguageSchema>;
export type UiThemePreference = Infer<typeof UiThemePreferenceSchema>;
export type UiBeamPalette = Infer<typeof UiBeamPaletteSchema>;
export type UiPreferences = Infer<typeof UiPreferencesSchema>;
export type UiPreferencesPatch = Infer<typeof UiPreferencesPatchSchema>;
export type RetryClass = Infer<typeof RetryClassSchema>;
export type ProcessFingerprint = Infer<typeof ProcessFingerprintSchema>;
export type SideEffectEvidence = Infer<typeof SideEffectEvidenceSchema>;
export type AttemptLogPaths = Infer<typeof import('./schemas/common.js').AttemptLogPathsSchema>;

export type ChannelRule = Infer<typeof ChannelRuleSchema>;
export type ModelAllowlistEntry = Infer<typeof ModelAllowlistEntrySchema>;
export type EngineBinOverrides = Infer<typeof EngineBinOverridesSchema>;
export type SadockConfig = Infer<typeof SadockConfigSchema>;
export type UiSafeConfig = Infer<typeof UiSafeConfigSchema>;
export type UiSafeConfigPatch = Infer<typeof UiSafeConfigPatchSchema>;
export type ModelInfo = Infer<typeof ModelInfoSchema>;
export type ListModelsRequest = Infer<typeof ListModelsInputSchema>;
export type ListModelsResponse = Infer<typeof ListModelsOutputSchema>;
export type CompletionManifestSpec = Infer<typeof CompletionManifestSpecSchema>;
export type DispatchTaskInput = Infer<typeof PublicDispatchTaskInputSchema>;
export type InternalDispatchTaskInput = Infer<typeof InternalDispatchTaskInputSchema>;
/** Admission and fingerprinting use the captured text, never a path to re-read. */
export type ResolvedDispatchTaskInput = Omit<InternalDispatchTaskInput, 'prompt' | 'prompt_file'> & { prompt: string };
export type ValidateRequest = Infer<typeof ValidateInputSchema>;
export type ValidateTaskVerdict = Infer<typeof ValidateTaskVerdictSchema>;
export type ValidateResponse = Infer<typeof ValidateOutputSchema>;
export type FallbackPolicy = Infer<typeof FallbackPolicySchema>;
export type DispatchRequest = Infer<typeof DispatchInputSchema>;
export type InternalDispatchRequest = Infer<typeof InternalDispatchRequestSchema>;
export type JobSummaryView = Infer<typeof JobSummaryViewSchema>;
export type DispatchResponse = Infer<typeof DispatchOutputSchema>;
export type WaitRequest = Infer<typeof WaitInputSchema>;
export type InternalWaitRequest = Infer<typeof InternalWaitRequestSchema>;
export type WaitResponse = Infer<typeof WaitOutputSchema>;
export type DetailRequest = Infer<typeof DetailInputSchema>;
export type JobAttemptRecord = Infer<typeof JobAttemptRecordSchema>;
export type JobLogEntry = Infer<typeof JobLogEntrySchema>;
export type DetailResponse = Infer<typeof DetailOutputSchema>;
export type DashboardRequest = Infer<typeof DashboardInputSchema>;
export type DashboardResponse = Infer<typeof DashboardOutputSchema>;
export type TokenUsageSummary = Infer<typeof TokenUsageSummarySchema>;
export type JobRecord = Infer<typeof JobRecordSchema>;
export type BatchRecord = Infer<typeof BatchRecordSchema>;
export type DaemonInfo = Infer<typeof DaemonInfoSchema>;
export type EngineProbeInfo = Infer<typeof EngineProbeInfoSchema>;
export type SlotSummary = Infer<typeof SlotSummarySchema>;
export type ChannelHealthView = Infer<typeof ChannelHealthViewSchema>;
export type AppSnapshotRequest = Infer<typeof AppSnapshotInputSchema>;
export type AppSnapshot = Infer<typeof AppSnapshotOutputSchema>;
export type AppJobLogsRequest = Infer<typeof AppJobLogsInputSchema>;
export type AppJobLogsResponse = Infer<typeof AppJobLogsOutputSchema>;
export type AppThreadDetailRequest = Infer<typeof AppThreadDetailInputSchema>;
export type AppThreadDetailResponse = Infer<typeof AppThreadDetailOutputSchema>;
export type TranscriptStepKind = Infer<typeof TranscriptStepKindSchema>;
export type TranscriptStepStatus = Infer<typeof TranscriptStepStatusSchema>;
export type TranscriptStep = Infer<typeof TranscriptStepSchema>;
export type ThreadTurnView = Infer<typeof ThreadTurnViewSchema>;
export type AppJobActionRequest = Infer<typeof AppJobActionInputSchema>;
export type AppJobActionResponse = Infer<typeof AppJobActionOutputSchema>;
export type AppJobActionType = AppJobActionRequest['action'];
export type AppConfigView = Infer<typeof AppGetConfigOutputSchema>;
export type AppSaveConfigRequest = Infer<typeof AppSaveConfigInputSchema>;
export type AppSaveConfigResponse = Infer<typeof AppSaveConfigOutputSchema>;
export type AppProbeEnginesRequest = Infer<typeof AppProbeEnginesInputSchema>;
export type AppProbeEnginesResponse = Infer<typeof AppProbeEnginesOutputSchema>;
export type BridgeTrustContext = Infer<typeof BridgeTrustContextSchema>;
export type AuthExchangeRequest = Infer<typeof AuthExchangeRequestSchema>;
export type AuthExchangeResponse = Infer<typeof AuthExchangeResponseSchema>;
export type HealthzResponse = Infer<typeof HealthzResponseSchema>;
export type HomePaths = Infer<typeof HomePathsSchema>;
