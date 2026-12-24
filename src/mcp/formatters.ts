import {
  DashboardUrlSchema,
  MAX_DASHBOARD_PAYLOAD_BYTES,
  MAX_STRUCTURED_CONTENT_BYTES,
  createSadockError,
  type AppConfigView,
  type AppJobActionResponse,
  type AppJobLogsResponse,
  type AppProbeEnginesResponse,
  type AppSaveConfigResponse,
  type AppSnapshot,
  type AppThreadDetailResponse,
  type DashboardResponse,
  type DetailResponse,
  type DispatchResponse,
  type EngineProbeInfo,
  type JobSummaryView,
  type ListModelsResponse,
  type ValidateResponse,
  type WaitResponse,
} from '../shared/index.js';

export interface FormattedToolResult<T extends Record<string, unknown> = Record<string, unknown>> {
  [key: string]: unknown;
  content: [{ type: 'text'; text: string }];
  structuredContent: T;
}

const FORBIDDEN_SECRET_KEYS: ReadonlySet<string> = new Set([
  'token',
  'code',
  'auth_token',
  'daemon_token',
  'bearer_token',
  'capability_token',
  'launch_code',
  'x-sadock-token',
  'authorization',
  'engines_bin',
]);

const URL_FIELD_KEYS: ReadonlySet<string> = new Set(['dashboard_url', 'base_url']);

const LOOPBACK_URL_PATTERN = /https?:\/\/(?:127\.0\.0\.1|localhost):\d+[^\s"'<>]*/gi;
const STRICT_URL_FRAGMENT_PATTERN = /[?#]|(?:^|[?&#])(?:token|code)=/i;
const AUTH_URL_FRAGMENT_PATTERN = /[?#](?:[^\s"'<>]*&)?(?:token|code)=/i;

const MAX_TEXT_SNIPPET_CHARS = 240;
const MAX_TEXT_LIST_ITEMS = 12;

export function measureStructuredContentBytes(value: unknown): number {
  const serialized = JSON.stringify(value);
  return Buffer.byteLength(serialized ?? '', 'utf8');
}

export function assertBareDashboardUrl(url: string, fieldName = 'dashboard_url'): void {
  if (
    !DashboardUrlSchema.safeParse(url).success ||
    url.includes('?') ||
    url.includes('#') ||
    url.includes('@') ||
    /token|code/i.test(url)
  ) {
    throw createSadockError(
      'INTERNAL_ERROR',
      `Refusing to emit non-bare ${fieldName} in MCP output: expected bare http://127.0.0.1:<port>/.`,
      { details: { field: fieldName } },
    );
  }
}

function assertLoopbackUrlsClean(text: string, contextLabel: string, strict = false): void {
  LOOPBACK_URL_PATTERN.lastIndex = 0;
  const pattern = strict ? STRICT_URL_FRAGMENT_PATTERN : AUTH_URL_FRAGMENT_PATTERN;
  let match: RegExpExecArray | null;
  while ((match = LOOPBACK_URL_PATTERN.exec(text)) !== null) {
    const candidate = match[0];
    if (pattern.test(candidate)) {
      throw createSadockError(
        'INTERNAL_ERROR',
        `Refusing to emit loopback URL with query, hash, token, or launch code in ${contextLabel}.`,
        { details: { context: contextLabel } },
      );
    }
  }
}

function assertNoForbiddenFields(
  value: unknown,
  toolName: string,
  path: string[] = [],
): void {
  if (value === null || value === undefined || typeof value !== 'object') {
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      assertNoForbiddenFields(value[i], toolName, [...path, String(i)]);
    }
    return;
  }

  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    const lowerKey = key.toLowerCase();
    // Channel names are user-defined map keys. They are already validated by
    // ChannelKeySchema, so a channel named `code` or `token` must not be
    // mistaken for a secret field. The channel rule object is still checked
    // recursively below.
    const isDynamicChannelKey = path.at(-1) === 'channels';
    if (!isDynamicChannelKey && FORBIDDEN_SECRET_KEYS.has(lowerKey)) {
      throw createSadockError(
        'INTERNAL_ERROR',
        `Refusing to emit forbidden field "${key}" in ${toolName} structuredContent.`,
        { details: { tool: toolName, path: [...path, key].join('.') } },
      );
    }
    if (URL_FIELD_KEYS.has(lowerKey)) {
      if (typeof entry !== 'string') {
        throw createSadockError(
          'INTERNAL_ERROR',
          `Field "${key}" in ${toolName} structuredContent must be a bare loopback URL string.`,
          { details: { tool: toolName, field: key } },
        );
      }
      assertBareDashboardUrl(entry, `${toolName}.${key}`);
    } else if (typeof entry === 'string' && toolName === 'sadock_dashboard') {
      assertLoopbackUrlsClean(entry, `${toolName}.${[...path, key].join('.')}`, true);
    } else {
      assertNoForbiddenFields(entry, toolName, [...path, key]);
    }
  }
}

export function assertSafeStructuredContent(
  toolName: string,
  structuredContent: Record<string, unknown>,
  maxBytes: number = MAX_STRUCTURED_CONTENT_BYTES,
): number {
  const bytes = measureStructuredContentBytes(structuredContent);
  if (bytes >= maxBytes) {
    throw createSadockError(
      'INTERNAL_ERROR',
      `${toolName} structuredContent (${bytes} bytes) exceeds limit (< ${maxBytes} bytes).`,
      { details: { tool: toolName, bytes, max_bytes: maxBytes } },
    );
  }
  assertNoForbiddenFields(structuredContent, toolName);
  return bytes;
}

export function buildFormattedToolResult<T extends Record<string, unknown>>(
  toolName: string,
  text: string,
  structuredContent: T,
  maxBytes: number = MAX_STRUCTURED_CONTENT_BYTES,
): FormattedToolResult<T> {
  assertSafeStructuredContent(toolName, structuredContent, maxBytes);
  assertLoopbackUrlsClean(text, `${toolName}.content`, toolName === 'sadock_dashboard');
  return {
    content: [{ type: 'text' as const, text }],
    structuredContent,
  };
}

function truncateInline(value: string, maxChars: number = MAX_TEXT_SNIPPET_CHARS): string {
  const singleLine = value.replace(/\s+/g, ' ').trim();
  if (singleLine.length <= maxChars) return singleLine;
  return `${singleLine.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function boundedBlock(value: string, maxChars: number, suffix = '\n… [truncated]'): string {
  if (value.length <= maxChars) return value;
  return `${value.slice(0, Math.max(0, maxChars - suffix.length))}${suffix}`;
}

function formatEngineProbeLine(engine: EngineProbeInfo): string {
  const status = engine.available ? 'available' : 'unavailable';
  const version = engine.version ? ` ${/^\d/.test(engine.version) ? `v${engine.version}` : engine.version}` : '';
  const err = engine.error ? ` (${truncateInline(engine.error, 120)})` : '';
  return `- ${engine.engine}: ${status}${version} [${engine.source}, T${engine.readonly_tier}]${err}`;
}

function formatJobSummaryLine(job: JobSummaryView): string {
  const parts = [
    `${job.job_id}`,
    job.name,
    `[${job.status}]`,
    `${job.engine}/${job.model}`,
    `attempts=${job.attempts_count}`,
  ];
  if (job.duration_ms !== undefined) {
    parts.push(`${(job.duration_ms / 1000).toFixed(1)}s`);
  }
  if (job.replayed_from_idempotency) {
    parts.push('replayed');
  }
  if (job.error_code) {
    const errMsg = job.error_message ? `: ${truncateInline(job.error_message, 120)}` : '';
    parts.push(`err=${job.error_code}${errMsg}`);
  } else if (job.final_answer) {
    parts.push(`answer="${truncateInline(job.final_answer, 140)}"`);
  }
  return `- ${parts.join(' ')}`;
}

export function formatListModelsResult(
  data: ListModelsResponse,
): FormattedToolResult<ListModelsResponse> {
  const lines: string[] = [
    `Subagent Dock v${data.server_version} | max_batch=${data.max_batch_items}, global_max_concurrent=${data.global_max_concurrent}`,
    `Engines (${data.engines.length}):`,
    ...data.engines.map(formatEngineProbeLine),
    `Models (${data.models.length}):`,
  ];

  const shownModels = data.models.slice(0, MAX_TEXT_LIST_ITEMS);
  for (const m of shownModels) {
    const quota = m.quota ? ` quota=${truncateInline(m.quota, 40)}` : '';
    const state = m.enabled ? 'enabled' : 'disabled';
    lines.push(
      `- ${m.engine}/${m.model} (${m.display_name}) [${m.channel}] ${state} T${m.readonly_tier} effort=${m.max_effort} breaker=${m.breaker_state}${quota}`,
    );
  }
  if (data.models.length > shownModels.length) {
    lines.push(`... +${data.models.length - shownModels.length} more models in structuredContent`);
  }
  if (data.non_allowlisted_summary.length > 0) {
    lines.push(
      `Non-allowlisted: ${data.non_allowlisted_summary.slice(0, 5).map((s) => truncateInline(s, 80)).join('; ')}`,
    );
  }

  return buildFormattedToolResult('sadock_list_models', lines.join('\n'), data);
}

export function formatValidateResult(
  data: ValidateResponse,
): FormattedToolResult<ValidateResponse> {
  const validCount = data.verdicts.filter((v) => v.valid).length;
  const lines: string[] = [
    `Validation: ${data.valid ? 'VALID' : 'INVALID'} (${validCount}/${data.verdicts.length} tasks valid)`,
  ];

  if (data.batch_errors.length > 0) {
    lines.push(`Batch errors: ${data.batch_errors.map((e) => truncateInline(e, 140)).join('; ')}`);
  }
  if (data.warnings.length > 0) {
    lines.push(`Warnings: ${data.warnings.map((w) => truncateInline(w, 140)).join('; ')}`);
  }

  for (const verdict of data.verdicts.slice(0, MAX_TEXT_LIST_ITEMS)) {
    const status = verdict.valid ? 'ok' : `invalid (${verdict.errors.join('; ')})`;
    const existing = verdict.existing_job_id ? ` existing=${verdict.existing_job_id}` : '';
    lines.push(
      `- #${verdict.index} ${verdict.name} [${verdict.idempotency_state}${existing}] channel=${verdict.resolved_channel} T${verdict.readonly_tier}: ${truncateInline(status, 180)}`,
    );
  }

  return buildFormattedToolResult('sadock_validate', lines.join('\n'), data);
}

export function formatDispatchResult(
  data: DispatchResponse,
): FormattedToolResult<DispatchResponse> {
  assertBareDashboardUrl(data.dashboard_url, 'sadock_dispatch.dashboard_url');

  const lines: string[] = [
    `Batch ${data.batch_id}: ${data.jobs.length} job(s) | all_terminal=${data.all_terminal} | all_succeeded=${data.all_succeeded} | running=${data.running_job_ids.length} | wait_clamp=${data.clamped_wait_timeout_sec}s`,
    `Dashboard: ${data.dashboard_url}`,
    ...data.jobs.slice(0, MAX_TEXT_LIST_ITEMS).map(formatJobSummaryLine),
  ];
  if (data.jobs.length > MAX_TEXT_LIST_ITEMS) {
    lines.push(`... +${data.jobs.length - MAX_TEXT_LIST_ITEMS} more jobs in structuredContent`);
  }

  return buildFormattedToolResult('sadock_dispatch', lines.join('\n'), data);
}

export function formatWaitResult(data: WaitResponse): FormattedToolResult<WaitResponse> {
  const lines: string[] = [
    `Wait result: ${data.jobs.length} job(s) | all_terminal=${data.all_terminal} | all_succeeded=${data.all_succeeded} | running=${data.running_job_ids.length} | wait_clamp=${data.clamped_wait_timeout_sec}s`,
    ...data.jobs.slice(0, MAX_TEXT_LIST_ITEMS).map(formatJobSummaryLine),
  ];
  if (data.jobs.length > MAX_TEXT_LIST_ITEMS) {
    lines.push(`... +${data.jobs.length - MAX_TEXT_LIST_ITEMS} more jobs in structuredContent`);
  }

  return buildFormattedToolResult('sadock_wait', lines.join('\n'), data);
}

export function formatDetailResult(data: DetailResponse): FormattedToolResult<DetailResponse> {
  const lines: string[] = [
    `Job ${data.job.job_id} (${data.job.name}) [${data.job.status}] ${data.job.engine}/${data.job.model} channel=${data.job.channel} attempts=${data.job.attempts_count}`,
  ];
  if (data.job.error_code) {
    lines.push(
      `Error: ${data.job.error_code}${data.job.error_message ? ` - ${truncateInline(data.job.error_message, 200)}` : ''}`,
    );
  }
  if (data.prompt !== undefined) lines.push(`Prompt:\n${data.prompt}`);
  if (data.final_answer !== undefined) lines.push(`Final answer:\n${boundedBlock(data.final_answer, 48_000)}`);
  if (data.attempts !== undefined) {
    lines.push(`Attempts returned: ${data.attempts.length}`);
  }
  if (data.modified_files !== undefined) {
    const preview = data.modified_files.slice(0, 8).join(', ');
    lines.push(
      `Modified files (${data.modified_files.length})${preview ? `: ${truncateInline(preview, 200)}` : ''}`,
    );
  }
  if (data.logs !== undefined) {
    const cursorPart = data.next_cursor !== undefined ? ` next_cursor=${data.next_cursor}` : '';
    lines.push(`Logs: ${data.logs.length} entries (has_more=${data.has_more}${cursorPart})`);
    const logText = data.logs.map((entry) => `[#${entry.seq} ${entry.stream}] ${entry.text}`).join('\n');
    if (logText) lines.push(boundedBlock(logText, 32_000));
  }

  return buildFormattedToolResult('sadock_detail', lines.join('\n'), data);
}

export function formatAppThreadDetailResult(
  data: AppThreadDetailResponse,
): FormattedToolResult<AppThreadDetailResponse> {
  const lines = [
    `Thread ${data.focus_job_id} (${data.engine}) | turns=${data.total_turns} offset=${data.turn_offset} has_more=${data.has_more_turns}`,
  ];
  for (const turn of data.turns) {
    lines.push(`Turn #${turn.turn_index} ${turn.job_id} (${turn.name}) [${turn.status}] ${turn.model} attempts=${turn.attempts_count}`);
    lines.push(`Prompt: ${truncateInline(turn.prompt, 320)}`);
    for (const step of turn.steps) {
      const status = step.status ? ` [${step.status}]` : '';
      const detail = step.summary ?? step.tool_output ?? step.tool_input;
      lines.push(`- ${step.title}${status}${detail ? `: ${truncateInline(detail, 240)}` : ''}`);
    }
    if (turn.final_answer !== undefined) lines.push(`Final answer: ${truncateInline(turn.final_answer, 320)}`);
    if (turn.steps_truncated) lines.push('… transcript steps truncated');
  }
  if (data.turns.length === 0) lines.push('No turns returned for this offset.');
  return buildFormattedToolResult('app_thread_detail', lines.join('\n'), data);
}

export function formatDashboardResult(
  data: DashboardResponse,
): FormattedToolResult<DashboardResponse> {
  assertBareDashboardUrl(data.dashboard_url, 'sadock_dashboard.dashboard_url');

  const batchPart = data.batch_id ? ` | batch=${data.batch_id}` : '';
  const lines: string[] = [
    `Subagent Dock Dashboard v${data.daemon_version}${batchPart}`,
    `URL: ${data.dashboard_url}`,
    `Slots: ${data.slots.active}/${data.slots.max} active, ${data.slots.queued} queued`,
    `Recent jobs (${data.summary_jobs.length}):`,
  ];

  for (const job of data.summary_jobs.slice(0, MAX_TEXT_LIST_ITEMS)) {
    lines.push(
      `- ${job.job_id} ${job.name} [${job.status}] ${job.engine}/${job.model} attempts=${job.attempts_count}`,
    );
  }
  if (data.summary_jobs.length > MAX_TEXT_LIST_ITEMS) {
    lines.push(`... +${data.summary_jobs.length - MAX_TEXT_LIST_ITEMS} more jobs in structuredContent`);
  }

  return buildFormattedToolResult(
    'sadock_dashboard',
    lines.join('\n'),
    data,
    MAX_DASHBOARD_PAYLOAD_BYTES,
  );
}

export function formatAppSnapshotResult(data: AppSnapshot): FormattedToolResult<AppSnapshot> {
  assertBareDashboardUrl(data.daemon.base_url, 'app_snapshot.daemon.base_url');

  const lines: string[] = [
    `Snapshot v${data.snapshot_version} (${data.generated_at}) | daemon v${data.daemon.version} @ ${data.daemon.base_url}`,
    `Slots: ${data.slots.active}/${data.slots.max} active, ${data.slots.queued} queued`,
    `Totals: total=${data.totals.total_jobs} running=${data.totals.running} succeeded=${data.totals.succeeded} failed=${data.totals.failed} cancelled=${data.totals.cancelled}`,
    `Channels: ${data.channels.length} | Jobs included: ${data.jobs.length}`,
  ];
  if (data.tokens.total_tokens !== undefined) {
    lines.push(`Tokens: total=${data.tokens.total_tokens}`);
  }

  return buildFormattedToolResult('app_snapshot', lines.join('\n'), data);
}

export function formatAppJobLogsResult(
  data: AppJobLogsResponse,
): FormattedToolResult<AppJobLogsResponse> {
  const cursorPart = data.next_cursor !== undefined ? ` next_cursor=${data.next_cursor}` : '';
  const text = [
    `Logs for ${data.job_id}: ${data.entries.length} entries (has_more=${data.has_more}${cursorPart})`,
    `Attempts: ${data.attempts.length} | Modified files: ${data.modified_files.length}`,
  ].join('\n');

  return buildFormattedToolResult('app_job_logs', text, data);
}

export function formatAppJobActionResult(
  data: AppJobActionResponse,
): FormattedToolResult<AppJobActionResponse> {
  const affected = data.affected_ids.length > 0 ? data.affected_ids.join(', ') : 'none';
  const text = `Action ${data.action}: ${data.ok ? 'ok' : 'failed'} | affected=${affected} | ${truncateInline(data.message, 200)}`;
  return buildFormattedToolResult('app_job_action', text, data);
}

export function formatAppGetConfigResult(
  data: AppConfigView,
): FormattedToolResult<AppConfigView> {
  const lines: string[] = [
    `Config v${data.config.config_version} | lang=${data.config.language} | global_max_concurrent=${data.config.global_max_concurrent} | max_nesting_depth=${data.config.max_nesting_depth} | strict_hard_sandbox=${data.config.strict_hard_sandbox}`,
    `Engines (${data.engines.length}):`,
    ...data.engines.map(formatEngineProbeLine),
  ];
  return buildFormattedToolResult('app_get_config', lines.join('\n'), data);
}

export function formatAppSaveConfigResult(
  data: AppSaveConfigResponse,
): FormattedToolResult<AppSaveConfigResponse> {
  const backup = data.backup_path ? ` | backup=${data.backup_path}` : '';
  const text = `Saved config v${data.config.config_version}${backup}`;
  return buildFormattedToolResult('app_save_config', text, data);
}

export function formatAppProbeEnginesResult(
  data: AppProbeEnginesResponse,
): FormattedToolResult<AppProbeEnginesResponse> {
  const lines: string[] = [
    `Probed ${data.engines.length} engine(s):`,
    ...data.engines.map(formatEngineProbeLine),
  ];
  return buildFormattedToolResult('app_probe_engines', lines.join('\n'), data);
}
