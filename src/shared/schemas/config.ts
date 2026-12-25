import { z } from 'zod';
import { MAX_BREAKER_COOLDOWN_MS } from '../constants.js';
import { createSadockError } from '../errors.js';
import {
  AbsolutePathSchema,
  CodexModelSlugSchema,
  EngineKindSchema,
  NonEmptyStringSchema,
  NonNegativeIntSchema,
  PortSchema,
  PositiveIntSchema,
} from './common.js';

export const UiLanguageSchema = z.enum(['zh-CN', 'en']);
export const CodexTransportModeSchema = z.enum(['exec', 'app-server']);
export const UiThemePreferenceSchema = z.enum(['system', 'light', 'dark']);
export const UiBeamPaletteSchema = z.enum(['gemini', 'aurora', 'vivid', 'neon', 'theme', 'amber']);

export const DEFAULT_UI_PREFERENCES = {
  theme: 'system' as const,
  beam_enabled: true,
  beam_palette: 'gemini' as const,
  beam_speed: 1,
};

export const UiPreferencesSchema = z.object({
  theme: UiThemePreferenceSchema,
  beam_enabled: z.boolean(),
  beam_palette: UiBeamPaletteSchema,
  beam_speed: z.number().min(0.5).max(2),
}).strict();

export const UiPreferencesPatchSchema = z.object({
  theme: UiThemePreferenceSchema.optional(),
  beam_enabled: z.boolean().optional(),
  beam_palette: UiBeamPaletteSchema.optional(),
  beam_speed: z.number().min(0.5).max(2).optional(),
}).strict();

export const ChannelKeySchema = NonEmptyStringSchema.refine(
  (k) => k !== '__proto__' && k !== 'constructor' && k !== 'prototype',
  'Reserved property name is not allowed as channel key',
);

export const ChannelRuleSchema = z.object({
  max_concurrent: PositiveIntSchema.optional(),
  stream_idle_timeout_sec: PositiveIntSchema.optional(),
  breaker_threshold: PositiveIntSchema.optional(),
  breaker_window_sec: PositiveIntSchema.optional(),
  breaker_cooldown_sec: PositiveIntSchema.max(MAX_BREAKER_COOLDOWN_MS / 1000).optional(),
  fallback_models: z.array(NonEmptyStringSchema).optional(),
}).strict();

const ChannelRulesSchema = z.preprocess((raw, ctx) => {
  // Check the raw object before Zod 4 materializes a record. Assigning a
  // `__proto__` key to a normal object can otherwise mutate its prototype and
  // make the forbidden key disappear before the record validator sees it.
  if (typeof raw === 'object' && raw !== null) {
    for (const key of Object.keys(raw)) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [key],
          message: 'Reserved property name is not allowed as channel key',
        });
      }
    }
  }
  return raw;
}, z.record(ChannelKeySchema, ChannelRuleSchema));

export const ModelAllowlistEntrySchema = z.object({
  engine: EngineKindSchema,
  provider: NonEmptyStringSchema.optional(),
  model: NonEmptyStringSchema,
  display_name: NonEmptyStringSchema.optional(),
  channel: NonEmptyStringSchema.optional(),
  enabled: z.boolean(),
  max_effort: NonEmptyStringSchema.optional(),
}).strict();

export const EngineBinOverridesSchema = z.object({
  dsh: AbsolutePathSchema.optional(),
  codex: AbsolutePathSchema.optional(),
}).strict();

// Only the local config store adds executable overrides. Neither UI reads nor UI writes
// inherit new CLI-only fields when the on-disk schema is extended.
export const UiSafeConfigSchema = z.object({
  config_version: NonNegativeIntSchema,
  language: UiLanguageSchema,
  global_max_concurrent: PositiveIntSchema,
  max_nesting_depth: NonNegativeIntSchema,
  strict_hard_sandbox: z.boolean(),
  ledger_retention_days: PositiveIntSchema,
  default_timeout_sec: PositiveIntSchema.max(86_400).optional(),
  default_stream_idle_timeout_sec: PositiveIntSchema.min(10).max(3_600).optional(),
  daemon: z.object({
    preferred_port: PortSchema,
    idle_shutdown_ms: PositiveIntSchema,
  }).strict(),
  codex: z.object({
    default_mode: CodexTransportModeSchema,
    probe_model: CodexModelSlugSchema.optional(),
  }).strict(),
  auto_resume: z.object({
    enabled: z.boolean(),
    max_track_a_rounds: NonNegativeIntSchema,
    max_track_b_retries: NonNegativeIntSchema,
  }).strict(),
  channels: ChannelRulesSchema,
  allowlist: z.array(ModelAllowlistEntrySchema),
  ui: UiPreferencesSchema.optional(),
}).strict();

export const SadockConfigSchema = UiSafeConfigSchema.extend({
  engines_bin: EngineBinOverridesSchema,
}).strict();

// Nested settings may be patched independently; replacement allowlist entries stay complete.
export const UiSafeConfigPatchSchema = UiSafeConfigSchema.omit({ config_version: true })
  .partial()
  .extend({
    daemon: UiSafeConfigSchema.shape.daemon.partial().optional(),
    codex: UiSafeConfigSchema.shape.codex.partial().extend({
      probe_model: CodexModelSlugSchema.nullable().optional(),
    }).optional(),
    auto_resume: UiSafeConfigSchema.shape.auto_resume.partial().optional(),
    ui: UiPreferencesPatchSchema.optional(),
  })
  .strict();

export function parseUiSafeConfigPatch(rawPatch: unknown): z.infer<typeof UiSafeConfigPatchSchema> {
  if (typeof rawPatch === 'object' && rawPatch !== null && 'engines_bin' in rawPatch) {
    throw createSadockError(
      'FORBIDDEN_UI_BINARY_EDIT',
      'Engine binaries can only be configured via CLI or environment variables.',
    );
  }
  // Reject the raw key before record parsing can discard it.
  if (typeof rawPatch === 'object' && rawPatch !== null && 'channels' in rawPatch) {
    const { channels } = rawPatch;
    if (typeof channels === 'object' && channels !== null && Object.hasOwn(channels, '__proto__')) {
      throw createSadockError('INVALID_ARGUMENT', 'Reserved property name is not allowed as channel key: __proto__');
    }
  }
  return UiSafeConfigPatchSchema.parse(rawPatch);
}
