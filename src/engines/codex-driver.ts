/**
 * sadock-owned `codex exec` driver (PRD §2.3 Engine A, §3.1.1, §4.3).
 * Sandbox, approval, `--json`, and model overrides are always placed before `resume`.
 */
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { clearTimeout, setTimeout } from 'node:timers';
import { parse as parseToml } from 'smol-toml';
import { SADOCK_ERROR_CODES, SadockError, type SadockErrorCode } from '../shared/errors.js';
import type {
  EngineAttemptContext,
  EngineAttemptOutcome,
  EngineModelCatalog,
  IEngineDriver,
  RunningAttemptHandle,
  DiscoveredModelDescriptor,
} from '../shared/contracts.js';
import type { EngineProbeInfo, ReadonlyTier, SideEffectEvidence, TokenUsageSummary } from '../shared/types.js';
import type {
  DiscoveredBinaryInfo,
  EngineProbeOptions,
  IBinaryDiscovery,
  IProcessRunner,
  ManagedProcessExit,
  ManagedProcessHandle,
} from './contracts.js';
import {
  CodexSandboxConformanceProber,
  buildCodexIsolationOverrides,
  readCodexMcpServerNames,
} from './codex-conformance.js';

export const DEFAULT_CODEX_CAPACITY_RECONNECT_LIMIT = 2;
export const DEFAULT_CODEX_CAPACITY_STALL_MS = 60_000;

export interface CodexExecDriverDeps {
  readonly platform?: NodeJS.Platform;
  readonly binaryDiscovery: IBinaryDiscovery;
  readonly processRunner: IProcessRunner;
  readonly conformanceProber?: CodexSandboxConformanceProber | undefined;
  /** Optional Codex home used only for local model/config discovery. */
  readonly codexHomeDir?: string | undefined;
  /** Default false so a normal probe does not spend a Codex turn. */
  readonly runConformanceOnProbe?: boolean | undefined;
  /** Max capacity/overload reconnect attempts observed in-stream before aborting (default 2). */
  readonly capacityReconnectLimit?: number | undefined;
  /** Max no-progress grace window in ms after the first capacity/overload reconnect event (default 60_000). */
  readonly capacityReconnectGraceMs?: number | undefined;
}

export interface BuildCodexExecArgsOptions {
  /** Resolved Codex binary. Win32 `.cmd` / `.bat` shims send the prompt on stdin. */
  readonly binaryPath?: string | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  /** `auto`: stdin for shims, long/multiline prompts and unsafe argv values. */
  readonly promptVia?: 'auto' | 'stdin' | 'argv' | undefined;
  /** Add per-invocation overrides that disable desktop notifications and nested MCP. */
  readonly isolateConfig?: boolean | undefined;
  /** Explicit MCP server names from config.toml to disable via `mcp_servers.<name>.enabled=false`. */
  readonly disabledMcpServers?: readonly string[] | undefined;
}

export interface CodexExecArgPlan {
  readonly args: readonly string[];
  /** Set only when argv ends with `-` and the prompt is written to stdin. */
  readonly stdinText?: string | undefined;
}

export interface ClassifyCodexErrorInput {
  readonly timedOut?: boolean | undefined;
  readonly stoppedByCaller?: boolean | undefined;
  readonly exitCode?: number | null | undefined;
  readonly signal?: NodeJS.Signals | null | undefined;
  readonly stdout?: string | undefined;
  readonly stderr?: string | undefined;
  readonly message?: string | undefined;
  readonly engineCode?: string | undefined;
  readonly turnStarted?: boolean | undefined;
  readonly streamComplete?: boolean | undefined;
  readonly toolCallCount?: number | undefined;
  readonly sessionMismatch?: boolean | undefined;
  readonly requestedSessionId?: string | undefined;
  readonly observedSessionId?: string | undefined;
  readonly stopReason?: string | undefined;
}

export interface CodexErrorClassification {
  readonly error_code: SadockErrorCode;
  readonly error_message: string;
  readonly engine_code?: string | undefined;
  readonly overload_exhausted_reason?: string | undefined;
  readonly side_effect_evidence: SideEffectEvidence;
}

interface Rule {
  readonly code: SadockErrorCode;
  readonly token: string;
  readonly pattern: RegExp;
}

const RULES: readonly Rule[] = [
  { code: 'QUOTA', token: 'insufficient_quota', pattern: /insufficient[_ -]?quota|\bquota\b|quota_exceeded|\bbilling(?:\b|_)|payment required|credit balance|insufficient credits/i },
  { code: 'AUTH', token: 'unauthorized', pattern: /\b401\b|unauthori[sz]ed|invalid[_ -]?api[_ -]?key|authentication (?:failed|error|required)|not logged in|please log in|login required|missing api key|incorrect api key/i },
  { code: 'RATE_LIMIT', token: 'rate_limit', pattern: /\b429\b|rate[_ -]?limit|too many requests|tokens per min(?:ute)?|rpm exceeded/i },
  { code: 'SESSION_BUSY', token: 'session_busy', pattern: /session (?:is )?(?:locked|busy)|session[_ -]locked|already running|another (?:codex|process|session) (?:is )?(?:running|holding)|resource busy|database is locked|thread is locked/i },
  { code: 'OVERLOAD', token: 'overloaded', pattern: /\b503\b|overloaded|service unavailable|at capacity|server is busy/i },
  { code: 'NOT_ADOPTABLE', token: 'not_adoptable', pattern: /not adoptable|session id mismatch|thread id mismatch|thread_id mismatch/i },
  { code: 'CWD_MISMATCH', token: 'cwd_mismatch', pattern: /cwd mismatch|working directory (?:mismatch|does not match)|not (?:a |inside a )?trusted directory|outside the (?:trusted )?workspace|directory is not trusted/i },
  { code: 'IMAGE_OFFLOAD_REQUIRED', token: 'image_offload_required', pattern: /image offload|image(?:s)? (?:is |are )?too large|cannot process image|payload too large|\b413\b/i },
  { code: 'PI_AI_ERROR', token: 'pi_ai_error', pattern: /pi[_ -]?ai|reasoning truncated|output truncated|incomplete (?:reasoning|output)|context length|maximum context length|context window exceeded|max(?:imum)? tokens exceeded/i },
  { code: 'INVALID_REQUEST', token: 'invalid_request', pattern: /invalid model|unknown model|model ['"]?[\w.:-]+['"]? (?:is )?not (?:found|available|supported)|unsupported model|unexpected argument|unrecognized (?:option|argument|flag)|invalid argument|invalid request|unknown option|invalid value|\b400\b|bad request/i },
  { code: 'RECURSION_BLOCKED', token: 'recursion_blocked', pattern: /recursion[_ -]?blocked|max(?:imum)? nesting depth|subagent[_ -]?depth/i },
  { code: 'ENGINE_UNAVAILABLE', token: 'engine_unavailable', pattern: /spawn[^\n]{0,80}ENOENT|ENOENT[^\n]{0,80}codex|codex[^\n]{0,80}ENOENT|command not found|not found in PATH/i },
  { code: 'TRANSPORT', token: 'transport', pattern: /connection timed out|\bETIMEDOUT\b|\bECONNRESET\b|\bECONNREFUSED\b|\bENOTFOUND\b|\bEAI_AGAIN\b|\bEPIPE\b|\bENETUNREACH\b|\bEHOSTUNREACH\b|socket hang ?up|network (?:error|failure|unreachable)|unexpected eof|\bEOF\b|fetch failed|tls handshake|certificate (?:verify|error)/i },
  { code: 'EMPTY_RESPONSE', token: 'empty_response', pattern: /empty response|no completion|blank (?:response|output)/i },
  { code: 'SERVER', token: 'server_error', pattern: /\b500\b|internal server error|\b502\b|bad gateway|\b504\b|gateway timeout/i },
  { code: 'ORPHAN_LOST', token: 'orphan_lost', pattern: /orphan[_ -]?lost|orphaned (?:child|process)/i },
  { code: 'JOB_TIMEOUT', token: 'timeout', pattern: /\b(?:job timed out|attempt timed out|deadline exceeded|timed out)\b/i },
];

const NATIVE_CODE = /\b(insufficient_quota|insufficient_credit|rate_limit_exceeded|rate_limit|invalid_api_key|invalid_request_error|model_not_found|context_length_exceeded|server_overloaded|overloaded|session_locked|session_busy)\b/i;
const JSON_CODE = /"(?:code|error_code|engine_code)"\s*:\s*"([A-Za-z0-9_.:-]{1,80})"/;
const HTTP_CODE = /\b(?:status|http)\s*[:= ]\s*(401|402|403|413|429|500|502|503|504)\b/i;
const BARE_HTTP = /(?:^|[^\d])(401|402|403|413|429|500|502|503|504)(?=[^\d]|$)/;

const TOOL_TYPES = new Set([
  'command_execution',
  'local_shell',
  'local_shell_call',
  'function_call',
  'custom_tool_call',
  'tool_call',
  'tool_use',
  'file_change',
  'file_change_request',
  'mcp_tool_call',
  'mcp_tool_call_request',
  'web_search',
  'web_search_call',
  'exec_command_begin',
  'exec_command_end',
  'patch_apply_begin',
  'patch_apply_end',
  'mcp_tool_call_begin',
  'mcp_tool_call_end',
]);

type Phase = 'running' | 'mismatch' | 'idle' | 'capacity-overload' | 'caller-stop';

const CAPACITY_RECONNECT_RE = /\breconnecting\b/i;
const CAPACITY_RECONNECT_INDEX_RE = /\breconnecting[^\d\n]{0,24}(\d+)\s*\/\s*(\d+)/i;
const CAPACITY_OVERLOAD_RE =
  /\b503\b|overloaded|service (?:temporarily )?unavailable|temporarily unavailable|at capacity|server (?:is )?busy/i;

function parseCapacityReconnect(message: string | undefined): { attemptNumber?: number | undefined } | undefined {
  if (!message || !CAPACITY_RECONNECT_RE.test(message) || !CAPACITY_OVERLOAD_RE.test(message)) {
    return undefined;
  }
  const idxMatch = CAPACITY_RECONNECT_INDEX_RE.exec(message);
  const parsed = idxMatch?.[1] ? Number(idxMatch[1]) : Number.NaN;
  return Number.isSafeInteger(parsed) && parsed > 0 ? { attemptNumber: parsed } : {};
}

interface CodexTurnSnapshot {
  readonly turnStarted: boolean;
  readonly streamComplete: boolean;
  readonly toolCallCount: number;
  readonly sessionMismatch: boolean;
  readonly modifiedFiles: readonly string[];
  readonly errorMessages: readonly string[];
  readonly sawErrorEvent: boolean;
  readonly nonJson: string;
  readonly sessionId?: string;
  readonly mismatchedSessionId?: string;
  readonly finalAnswer?: string;
  readonly usage?: TokenUsageSummary;
  readonly engineCode?: string;
  readonly protocolTruncated: boolean;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return undefined;
}

function sideEffect(turnStarted: boolean, streamComplete: boolean, toolCallCount: number): SideEffectEvidence {
  if (!turnStarted && toolCallCount === 0) {
    return { kind: 'rejected_before_turn', tool_call_count: 0, stream_complete: false };
  }
  if (streamComplete) {
    return { kind: 'stream_terminated', tool_call_count: toolCallCount, stream_complete: true };
  }
  return { kind: 'none', tool_call_count: toolCallCount, stream_complete: false };
}

function finiteInt(value: unknown): number | undefined {
  const numeric = typeof value === 'number'
    ? value
    : typeof value === 'string' && value.trim()
      ? Number(value)
      : Number.NaN;
  if (!Number.isFinite(numeric) || numeric < 0) return undefined;
  return Math.min(Math.floor(numeric), Number.MAX_SAFE_INTEGER);
}

function readUsage(value: unknown): TokenUsageSummary | undefined {
  const rec = asRecord(value);
  if (!rec) return undefined;
  const input = finiteInt(rec.input_tokens ?? rec.prompt_tokens);
  const output = finiteInt(rec.output_tokens ?? rec.completion_tokens);
  const totalDirect = finiteInt(rec.total_tokens);
  const total = totalDirect ?? (input !== undefined || output !== undefined ? (input ?? 0) + (output ?? 0) : undefined);
  if (input === undefined && output === undefined && total === undefined) return undefined;
  return {
    ...(input !== undefined ? { input_tokens: input } : {}),
    ...(output !== undefined ? { output_tokens: output } : {}),
    ...(total !== undefined ? { total_tokens: total } : {}),
  };
}

function readText(rec: Record<string, unknown>): string | undefined {
  if (typeof rec.text === 'string') return rec.text;
  if (typeof rec.message === 'string') return rec.message;
  if (typeof rec.last_agent_message === 'string') return rec.last_agent_message;
  if (typeof rec.final_answer === 'string') return rec.final_answer;
  if (typeof rec.content === 'string') return rec.content;
  if (!Array.isArray(rec.content)) return undefined;
  const parts: string[] = [];
  for (const part of rec.content) {
    if (typeof part === 'string') parts.push(part);
    else {
      const obj = asRecord(part);
      if (obj && typeof obj.text === 'string') parts.push(obj.text);
    }
  }
  return parts.length > 0 ? parts.join('') : undefined;
}

function canonicalType(raw: string): string {
  return raw.trim().toLowerCase().replace(/[.\s-]/g, '_');
}

function isToolType(raw: string): boolean {
  const norm = canonicalType(raw);
  if (TOOL_TYPES.has(norm)) return true;
  return norm.includes('mcp_tool')
    || norm.includes('command_execution')
    || norm.includes('file_change')
    || norm.includes('web_search')
    || norm.includes('exec_command')
    || norm.includes('patch_apply');
}

function isAgentMessage(raw: string): boolean {
  const norm = canonicalType(raw);
  return norm === 'agent_message' || norm === 'assistant_message' || norm === 'message';
}

function eventAliases(raw: string): string[] {
  const lower = raw.trim().toLowerCase();
  const dotted = lower.includes('_') && !lower.includes('.') ? lower.replace(/_/g, '.') : lower;
  const pascal = !lower.includes('.') && !lower.includes('_')
    ? lower.replace(/([a-z\d])([A-Z])/g, '$1.$2').toLowerCase()
    : dotted;
  return [...new Set([lower, dotted, pascal])];
}

function hasAlias(aliases: readonly string[], expected: readonly string[]): boolean {
  return aliases.some((alias) => expected.includes(alias));
}

function isFatalError(aliases: readonly string[]): boolean {
  return hasAlias(aliases, ['error', 'turn.failed', 'turn.failure', 'thread.failed', 'task.failed', 'task.error']);
}

function itemPhase(aliases: readonly string[]): 'start' | 'end' | 'update' | undefined {
  const type = aliases[0] ?? '';
  if (!type.startsWith('item.') && !type.startsWith('item_')) return undefined;
  if (type.endsWith('.started') || type.endsWith('.start') || type.endsWith('_started')) return 'start';
  if (type.endsWith('.completed') || type.endsWith('.complete') || type.endsWith('.failed') || type.endsWith('.done')) {
    return 'end';
  }
  return 'update';
}

function legacyPhase(norm: string): 'start' | 'end' {
  if (/_(?:begin|started|start|call)$/.test(norm)) return 'start';
  return 'end';
}

function cleanEngineCode(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed || /^error$/i.test(trimmed)) return undefined;
  return trimmed.slice(0, 120);
}

function nativeEngineCode(text: string): string | undefined {
  const json = JSON_CODE.exec(text);
  const jsonCode = cleanEngineCode(json?.[1]);
  if (jsonCode) return jsonCode;
  const known = NATIVE_CODE.exec(text);
  if (known?.[1]) return known[1];
  const http = HTTP_CODE.exec(text) ?? BARE_HTTP.exec(text);
  return http?.[1];
}

function codeFromNative(native: string | undefined): SadockErrorCode | undefined {
  if (!native) return undefined;
  const token = native.toLowerCase();
  if (token === '401' || token === '403' || token.includes('unauthor') || token.includes('api_key') || token.includes('authentication')) {
    return 'AUTH';
  }
  if (token === '402' || token.includes('quota') || token.includes('billing') || token.includes('credit')) return 'QUOTA';
  if (token === '429' || token.includes('rate_limit') || token.includes('rate-limit')) return 'RATE_LIMIT';
  if (token === '503' || token.includes('overload')) return 'OVERLOAD';
  if (token.includes('session_lock') || token.includes('session_busy')) return 'SESSION_BUSY';
  if (token.includes('context_length') || token.includes('pi_ai')) return 'PI_AI_ERROR';
  if (token === '413' || token.includes('image_offload')) return 'IMAGE_OFFLOAD_REQUIRED';
  if (token.includes('invalid_request') || token.includes('model_not_found')) return 'INVALID_REQUEST';
  if (token === '500' || token === '502' || token === '504') return 'SERVER';
  return undefined;
}

function isSadockErrorCode(value: string): value is SadockErrorCode {
  return (SADOCK_ERROR_CODES as readonly string[]).includes(value);
}

function literalCode(message: string | undefined): SadockErrorCode | undefined {
  if (!message) return undefined;
  const match = new RegExp(`\\b(${SADOCK_ERROR_CODES.join('|')})\\b`).exec(message);
  const code = match?.[1];
  return code !== undefined && isSadockErrorCode(code) ? code : undefined;
}

function exitFallback(input: ClassifyCodexErrorInput): SadockErrorCode {
  if (input.exitCode === 127 || input.exitCode === 126) return 'ENGINE_UNAVAILABLE';
  if (input.signal === 'SIGINT') return 'CANCELLED';
  if (input.signal === 'SIGPIPE' || input.signal === 'SIGHUP') return 'TRANSPORT';
  if (input.exitCode === 0) return 'EMPTY_RESPONSE';
  if (input.signal) return 'TRANSPORT';
  return 'INTERNAL_ERROR';
}

function firstLine(text: string): string {
  const line = text.split(/\r?\n/).map((part) => part.trim()).find((part) => part.length > 0) ?? '';
  return line.length > 400 ? `${line.slice(0, 400)}…` : line;
}

function classifyMessage(code: SadockErrorCode, text: string, input: ClassifyCodexErrorInput): string {
  const line = firstLine(text);
  if (line) return `Codex ${code}: ${line}`;
  const bits = [`Codex ${code}`];
  if (typeof input.exitCode === 'number') bits.push(`exit ${input.exitCode}`);
  if (input.signal) bits.push(`signal ${input.signal}`);
  return bits.join(', ');
}

function makeClassification(
  code: SadockErrorCode,
  errorMessage: string,
  evidence: SideEffectEvidence,
  engineCode: string | undefined,
  overload: string | undefined,
): CodexErrorClassification {
  return {
    error_code: code,
    error_message: errorMessage,
    side_effect_evidence: evidence,
    ...(engineCode !== undefined ? { engine_code: engineCode } : {}),
    ...(overload !== undefined ? { overload_exhausted_reason: overload } : {}),
  };
}

/**
 * Map a Codex process failure onto the canonical taxonomy.
 * `401` / unauthorized → AUTH, quota/billing → QUOTA, `429` → RATE_LIMIT,
 * `503` / overloaded → OVERLOAD, session lock → SESSION_BUSY, and so on.
 * Native engine codes are preserved on `engine_code` and are not used as retry keys.
 */
export function classifyCodexError(input: ClassifyCodexErrorInput = {}): CodexErrorClassification {
  const evidence = sideEffect(input.turnStarted === true, input.streamComplete === true, input.toolCallCount ?? 0);
  const text = [input.message, input.stderr, input.stdout].filter((part): part is string => Boolean(part && part.trim())).join('\n');
  const native = cleanEngineCode(input.engineCode) ?? nativeEngineCode(text);
  if (input.sessionMismatch) {
    const observed = input.observedSessionId?.trim() || 'unknown';
    const requested = input.requestedSessionId?.trim() || 'unknown';
    return makeClassification(
      'NOT_ADOPTABLE',
      `Codex resume returned session/thread "${observed}" instead of requested "${requested}". Fail-closed NOT_ADOPTABLE.`,
      evidence,
      native ?? 'session_id_mismatch',
      undefined,
    );
  }
  if (input.timedOut) {
    const idle = input.stopReason?.toLowerCase().includes('idle') === true;
    return makeClassification(
      'JOB_TIMEOUT',
      idle ? 'Codex stream went idle past the idle timeout.' : 'Codex process exceeded the attempt timeout.',
      evidence,
      native ?? 'timeout',
      undefined,
    );
  }
  if (input.stoppedByCaller) {
    const reason = input.stopReason?.trim();
    return makeClassification(
      'CANCELLED',
      reason ? `Codex attempt cancelled: ${reason}` : 'Codex attempt cancelled.',
      evidence,
      native ?? 'cancelled',
      undefined,
    );
  }
  const nativeCode = codeFromNative(native);
  // A provider may return an exhausted balance under the generic HTTP 429 status.
  const hit = nativeCode === 'QUOTA' ? undefined : RULES.find((rule) => rule.pattern.test(text));
  const code = hit?.code ?? nativeCode ?? literalCode(input.message) ?? exitFallback(input);
  const engineCode = native ?? hit?.token;
  const overload = code === 'OVERLOAD' && /exhaust|retry budget|retries exceeded/i.test(text)
    ? 'codex_overload_exhausted'
    : undefined;
  return makeClassification(code, classifyMessage(code, text, input), evidence, engineCode, overload);
}

function promptUsesStdin(prompt: string, options: BuildCodexExecArgsOptions | undefined): boolean {
  const mode = options?.promptVia ?? 'auto';
  if (mode === 'stdin') return true;
  if (mode === 'argv') return false;
  const binary = options?.binaryPath?.trim();
  if (binary && /\.(cmd|bat)$/i.test(binary)) return true;
  const platform = options?.platform ?? process.platform;
  if (platform === 'win32' && !binary) return true;
  return prompt.length > 8_192 || prompt.startsWith('-') || /[\r\n\0]/.test(prompt);
}

type CodexModelCatalog = EngineModelCatalog & {
  /** Hidden descriptors are retained for explicit allow_non_whitelisted dispatch. */
  readonly non_allowlisted_models: readonly DiscoveredModelDescriptor[];
};

const CODEX_EFFORT_PRIORITY = ['max', 'ultra', 'xhigh', 'high', 'medium', 'low', 'minimal', 'none'] as const;

function nonEmptyModelText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  if (!text || /[\r\n\0]/.test(text)) return undefined;
  return text;
}

function modelEffort(value: unknown, fallback: unknown): string {
  const supported: string[] = [];
  if (Array.isArray(value)) {
    for (const item of value) {
      const raw = typeof item === 'string' ? item : asRecord(item)?.effort;
      const effort = nonEmptyModelText(raw)?.toLowerCase();
      if (effort && !supported.includes(effort)) supported.push(effort);
    }
  }
  for (const preferred of CODEX_EFFORT_PRIORITY) {
    if (supported.includes(preferred)) return preferred;
  }
  return nonEmptyModelText(fallback) ?? supported[0] ?? 'default';
}

function codexModelDescriptor(
  raw: Record<string, unknown> | undefined,
  slug: string,
  readonlyTier: ReadonlyTier,
): DiscoveredModelDescriptor {
  const displayName = nonEmptyModelText(raw?.display_name) ?? slug;
  return {
    engine: 'codex',
    model: slug,
    channel: `codex/${slug}`,
    display_name: displayName,
    max_effort: modelEffort(raw?.supported_reasoning_levels, raw?.default_reasoning_level),
    readonly_tier: readonlyTier,
  };
}

async function parseCodexModelCatalog(
  home: string | undefined,
  readonlyTier: ReadonlyTier,
): Promise<CodexModelCatalog> {
  const summaries: string[] = [];
  const entries = new Map<string, { descriptor: DiscoveredModelDescriptor; visibility: string | undefined }>();
  if (!home) return { models: [], non_allowlisted_summary: [], non_allowlisted_models: [] };

  const readSource = async (path: string, label: string, optional: boolean): Promise<string | undefined> => {
    try {
      return (await readFile(path, 'utf8')).replace(/^\uFEFF/, '');
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!optional || code !== 'ENOENT') summaries.push(label + ' read error: ' + (code ?? 'unreadable'));
      return undefined;
    }
  };
  const [configText, cacheText] = await Promise.all([
    readSource(join(home, 'config.toml'), 'config.toml', true),
    readSource(join(home, 'models_cache.json'), 'models_cache.json', true),
  ]);
  let config: Record<string, unknown> | undefined;
  if (configText !== undefined) {
    try {
      config = asRecord(parseToml(configText));
    } catch {
      summaries.push('config.toml parse error');
    }
  }
  const defaultModel = nonEmptyModelText(config?.model);
  const catalogPath = nonEmptyModelText(config?.model_catalog_json);
  const merge = (text: string | undefined, source: 'models_cache.json' | 'model_catalog_json'): void => {
    if (text === undefined) return;
    try {
      const models = asRecord(JSON.parse(text))?.models;
      if (!Array.isArray(models)) {
        summaries.push(source + ' does not contain a models array');
        return;
      }
      for (const item of models) {
        const model = asRecord(item);
        const slug = nonEmptyModelText(model?.slug);
        if (!model || !slug || entries.has(slug)) continue;
        const visibility = nonEmptyModelText(model.visibility)?.toLowerCase() ??
          (source === 'model_catalog_json' && model.visibility === undefined ? 'list' : undefined);
        entries.set(slug, { descriptor: codexModelDescriptor(model, slug, readonlyTier), visibility });
      }
    } catch {
      summaries.push(source + ' parse error');
    }
  };
  // 先收录显式目录，缓存只补缺，避免过期的可见性与推理强度覆盖配置。
  if (catalogPath) {
    const path = /^~[\\/]/.test(catalogPath) ? join(homedir(), catalogPath.slice(2)) : resolve(home, catalogPath);
    merge(await readSource(path, 'model_catalog_json', false), 'model_catalog_json');
  } else if (config?.model_catalog_json !== undefined) {
    summaries.push('model_catalog_json must be a non-empty path');
  }
  merge(cacheText, 'models_cache.json');

  if (defaultModel && !entries.has(defaultModel)) {
    entries.set(defaultModel, {
      descriptor: codexModelDescriptor(undefined, defaultModel, readonlyTier),
      visibility: 'list',
    });
  }

  const models: DiscoveredModelDescriptor[] = [];
  const nonAllowlisted: DiscoveredModelDescriptor[] = [];
  for (const [slug, entry] of entries) {
    const hidden = entry.visibility === 'hide';
    if (!hidden && (entry.visibility === 'list' || slug === defaultModel)) models.push(entry.descriptor);
    if (hidden) {
      nonAllowlisted.push(entry.descriptor);
      summaries.push(`${entry.descriptor.channel}: not allowlisted`);
    }
  }
  return { models, non_allowlisted_summary: summaries, non_allowlisted_models: nonAllowlisted };
}

/**
 * Argument order is part of the sandbox contract: `codex exec resume <id> --sandbox …`
 * is rejected (`unexpected argument`). Every override listed below stays before `resume`.
 */
export function buildCodexExecArgs(
  ctx: EngineAttemptContext,
  options?: BuildCodexExecArgsOptions,
): CodexExecArgPlan {
  const mode = ctx.permissionMode;
  const args: string[] = [
    'exec',
    '--sandbox',
    mode,
    '-c',
    `sandbox_mode="${mode}"`,
    '-c',
    'approval_policy="never"',
  ];
  if (options?.isolateConfig) {
    // These overrides are intentionally before `resume`. They preserve auth, providers,
    // service_tier, and project trust while preventing nested MCP/desktop callbacks.
    args.push(...buildCodexIsolationOverrides(options.disabledMcpServers));
  }
  args.push('--json', '--model', ctx.model);
  const effort = ctx.reasoningEffort?.replace(/["\r\n]/g, '').trim();
  if (effort) args.push('-c', `model_reasoning_effort="${effort}"`);
  const session = ctx.sessionId?.trim();
  if (session) args.push('resume', session);
  if (promptUsesStdin(ctx.prompt, options)) {
    args.push('-');
    return { args, stdinText: ctx.prompt };
  }
  args.push(ctx.prompt);
  return { args };
}

/** Inserted before `resume` so non-git workspaces still start. Not part of the pure flag prefix. */
function withSkipGitRepoCheck(args: readonly string[]): string[] {
  if (args.includes('--skip-git-repo-check')) return [...args];
  const next = [...args];
  // Directly after `exec`, so a model id of "resume" cannot split a flag/value pair.
  const execAt = next.indexOf('exec');
  next.splice(execAt >= 0 ? execAt + 1 : 0, 0, '--skip-git-repo-check');
  return next;
}

function mergeEnv(extra: Readonly<Record<string, string>>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === 'string') env[key] = value;
  }
  for (const [key, value] of Object.entries(extra)) env[key] = value;
  return env;
}

function adoptableSession(requested: string | undefined, observed: string | undefined): string | undefined {
  if (!observed) return undefined;
  if (requested && observed !== requested) return undefined;
  return observed;
}

function madeProgress(requested: string | undefined, snap: CodexTurnSnapshot): boolean {
  if (requested && snap.sessionId !== requested) return false;
  if (snap.sessionMismatch) return false;
  return snap.toolCallCount > 0 || snap.streamComplete || Boolean(snap.finalAnswer?.trim());
}

function successOutcome(snap: CodexTurnSnapshot, sessionId: string | undefined): EngineAttemptOutcome {
  const answer = snap.finalAnswer && snap.finalAnswer.trim() ? snap.finalAnswer : undefined;
  return {
    ok: true,
    modified_files: snap.modifiedFiles,
    progress_made: true,
    side_effect_evidence: sideEffect(true, true, snap.toolCallCount),
    ...(sessionId !== undefined ? { session_id: sessionId } : {}),
    ...(answer !== undefined ? { final_answer: answer } : {}),
    ...(snap.usage !== undefined ? { usage: snap.usage } : {}),
  };
}

function failureOutcome(
  classified: CodexErrorClassification,
  snap: CodexTurnSnapshot,
  sessionId: string | undefined,
  progressMade: boolean,
): EngineAttemptOutcome {
  const answer = snap.finalAnswer && snap.finalAnswer.trim() ? snap.finalAnswer : undefined;
  return {
    ok: false,
    error_code: classified.error_code,
    error_message: classified.error_message,
    modified_files: snap.modifiedFiles,
    progress_made: progressMade,
    side_effect_evidence: classified.side_effect_evidence,
    ...(classified.engine_code !== undefined ? { engine_code: classified.engine_code } : {}),
    ...(classified.overload_exhausted_reason !== undefined
      ? { overload_exhausted_reason: classified.overload_exhausted_reason }
      : {}),
    ...(sessionId !== undefined ? { session_id: sessionId } : {}),
    ...(answer !== undefined ? { final_answer: answer } : {}),
    ...(snap.usage !== undefined ? { usage: snap.usage } : {}),
  };
}

class CodexTurnParser {
  private turnStarted = false;
  private streamComplete = false;
  private toolCallCount = 0;
  private sessionMismatch = false;
  private sawErrorEvent = false;
  private capacityReconnectCount = 0;
  private nonJson = '';
  private sessionId: string | undefined = undefined;
  private mismatchedSessionId: string | undefined = undefined;
  private finalAnswer: string | undefined = undefined;
  private usage: TokenUsageSummary | undefined = undefined;
  private engineCode: string | undefined = undefined;
  private readonly files = new Set<string>();
  private readonly errors: string[] = [];
  private readonly toolIds = new Set<string>();
  private readonly anonPending = new Map<string, number>();
  private mismatchNotified = false;
  private protocolTruncated = false;

  constructor(private readonly opts: {
    readonly cwd: string;
    readonly requestedSessionId?: string | undefined;
    readonly onSessionMismatch?: ((observed: string) => void) | undefined;
    readonly onCapacityReconnect?: ((info: {
      readonly count: number;
      readonly attemptNumber?: number | undefined;
      readonly message: string;
    }) => void) | undefined;
    readonly onGenuineProgress?: (() => void) | undefined;
  }) {}

  push(line: string, truncated = false): void {
    if (truncated) this.protocolTruncated = true;
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      this.pushNonJson(trimmed);
      return;
    }
    const event = asRecord(parsed);
    if (!event) return;
    this.consume(this.unwrap(event));
  }

  snapshot(): CodexTurnSnapshot {
    return {
      turnStarted: this.turnStarted,
      streamComplete: this.streamComplete,
      toolCallCount: this.toolCallCount,
      sessionMismatch: this.sessionMismatch,
      modifiedFiles: [...this.files].sort(),
      errorMessages: [...this.errors],
      sawErrorEvent: this.sawErrorEvent,
      nonJson: this.nonJson,
      ...(this.sessionId !== undefined ? { sessionId: this.sessionId } : {}),
      ...(this.mismatchedSessionId !== undefined ? { mismatchedSessionId: this.mismatchedSessionId } : {}),
      ...(this.finalAnswer !== undefined ? { finalAnswer: this.finalAnswer } : {}),
      ...(this.usage !== undefined ? { usage: this.usage } : {}),
      ...(this.engineCode !== undefined ? { engineCode: this.engineCode } : {}),
      protocolTruncated: this.protocolTruncated,
    };
  }

  private unwrap(event: Record<string, unknown>): Record<string, unknown> {
    const msg = asRecord(event.msg);
    if (!msg) return event;
    const type = msg.type ?? event.type;
    return { ...event, ...msg, ...(type !== undefined ? { type } : {}) };
  }

  private consume(event: Record<string, unknown>): void {
    const rawType = typeof event.type === 'string' ? event.type : '';
    const aliases = rawType ? eventAliases(rawType) : [];
    const session = this.findSessionId(event);
    if (hasAlias(aliases, ['turn.started', 'turn.start'])) this.turnStarted = true;
    if (hasAlias(aliases, ['turn.completed', 'turn.complete', 'task.complete', 'task_complete'])) {
      this.turnStarted = true;
      this.streamComplete = true;
      if (this.capacityReconnectCount > 0) {
        this.capacityReconnectCount = 0;
        this.sawErrorEvent = false;
      }
      this.opts.onGenuineProgress?.();
      const usage = readUsage(event.usage ?? event.token_usage);
      if (usage) this.usage = usage;
      const text = readText(event);
      if (text?.trim()) this.finalAnswer = text;
    }
    if (isFatalError(aliases)) this.noteError(event);
    const item = asRecord(event.item);
    if (item) {
      this.turnStarted = true;
      if (this.capacityReconnectCount > 0) {
        this.capacityReconnectCount = 0;
        this.sawErrorEvent = false;
      }
      this.opts.onGenuineProgress?.();
      const itemType = typeof item.type === 'string' ? item.type : '';
      const phase = itemPhase(aliases) ?? 'end';
      if (isToolType(itemType)) this.noteTool(canonicalType(itemType), this.itemId(item, event), phase);
      if (isAgentMessage(itemType)) this.noteAnswer(item, phase);
      this.collectFiles(item);
    } else if (rawType && isToolType(rawType)) {
      this.turnStarted = true;
      if (this.capacityReconnectCount > 0) {
        this.capacityReconnectCount = 0;
        this.sawErrorEvent = false;
      }
      this.opts.onGenuineProgress?.();
      this.noteTool(canonicalType(rawType), this.itemId(event, event), legacyPhase(canonicalType(rawType)));
      this.collectFiles(event);
    }
    if (session) this.observeSession(session);
  }

  private findSessionId(event: Record<string, unknown>, depth = 0): string | undefined {
    for (const key of ['thread_id', 'session_id', 'threadId', 'sessionId']) {
      const value = event[key];
      if (typeof value === 'string' && value.trim()) return value.trim();
    }
    const thread = asRecord(event.thread) ?? asRecord(event.session);
    if (thread) {
      for (const key of ['id', 'thread_id', 'session_id']) {
        const value = thread[key];
        if (typeof value === 'string' && value.trim()) return value.trim();
      }
    }
    if (depth < 2) {
      const msg = asRecord(event.msg);
      if (msg) return this.findSessionId(msg, depth + 1);
    }
    return undefined;
  }

  private observeSession(id: string): void {
    const requested = this.opts.requestedSessionId?.trim();
    if (requested && id !== requested) {
      this.sessionMismatch = true;
      this.mismatchedSessionId ??= id;
      if (!this.mismatchNotified) {
        this.mismatchNotified = true;
        this.opts.onSessionMismatch?.(id);
      }
      return;
    }
    this.sessionId ??= id;
  }

  private itemId(item: Record<string, unknown>, event: Record<string, unknown>): string | undefined {
    for (const source of [item, event]) {
      for (const key of ['id', 'item_id', 'call_id', 'tool_call_id']) {
        const value = source[key];
        if (typeof value === 'string' && value.trim()) return value.trim();
      }
    }
    return undefined;
  }

  private noteTool(type: string, id: string | undefined, phase: 'start' | 'end' | 'update'): void {
    if (phase === 'update') {
      if (!id || this.toolIds.has(id)) return;
      this.toolIds.add(id);
      this.toolCallCount += 1;
      return;
    }
    if (id) {
      if (this.toolIds.has(id)) return;
      this.toolIds.add(id);
      this.toolCallCount += 1;
      return;
    }
    if (phase === 'start') {
      this.anonPending.set(type, (this.anonPending.get(type) ?? 0) + 1);
      this.toolCallCount += 1;
      return;
    }
    const pending = this.anonPending.get(type) ?? 0;
    if (pending > 0) {
      this.anonPending.set(type, pending - 1);
      return;
    }
    this.toolCallCount += 1;
  }

  private noteAnswer(item: Record<string, unknown>, phase: 'start' | 'end' | 'update'): void {
    const text = readText(item);
    if (!text?.trim()) return;
    if (phase === 'update' && this.finalAnswer && text.length < this.finalAnswer.length) return;
    if (phase === 'start' && this.finalAnswer) return;
    this.finalAnswer = text;
  }

  private noteError(event: Record<string, unknown>): void {
    this.sawErrorEvent = true;
    const nested = asRecord(event.error);
    const message = typeof event.message === 'string'
      ? event.message
      : typeof event.error === 'string'
        ? event.error
        : nested && typeof nested.message === 'string'
          ? nested.message
          : undefined;
    const trimmedMessage = message?.trim();
    if (trimmedMessage && this.errors.length < 20) this.errors.push(trimmedMessage.slice(0, 2_000));
    const capacityReconnect = parseCapacityReconnect(trimmedMessage);
    if (capacityReconnect !== undefined && trimmedMessage) {
      this.capacityReconnectCount += 1;
      this.opts.onCapacityReconnect?.({
        count: this.capacityReconnectCount,
        ...(capacityReconnect.attemptNumber !== undefined ? { attemptNumber: capacityReconnect.attemptNumber } : {}),
        message: trimmedMessage,
      });
    }
    if (this.engineCode) return;
    for (const source of [nested, event]) {
      if (!source) continue;
      for (const key of ['code', 'error_code', 'engine_code']) {
        const value = source[key];
        const code = typeof value === 'string'
          ? cleanEngineCode(value)
          : typeof value === 'number' && Number.isInteger(value)
            ? String(value)
            : undefined;
        if (code) {
          this.engineCode = code;
          return;
        }
      }
    }
  }

  private collectFiles(rec: Record<string, unknown>): void {
    const changes = rec.changes ?? rec.files ?? rec.paths;
    if (Array.isArray(changes)) {
      for (const change of changes) {
        if (typeof change === 'string') this.addFile(change);
        else {
          const obj = asRecord(change);
          if (!obj) continue;
          this.addFile(obj.path ?? obj.file ?? obj.filename);
        }
      }
    }
    const type = typeof rec.type === 'string' ? canonicalType(rec.type) : '';
    if (type.includes('file_change') || type.includes('patch_apply')) this.addFile(rec.path);
  }

  private addFile(value: unknown): void {
    if (typeof value !== 'string') return;
    const trimmed = value.trim();
    if (!trimmed || trimmed === '.') return;
    this.files.add(isAbsolute(trimmed) ? trimmed : resolve(this.opts.cwd, trimmed));
  }

  private pushNonJson(line: string): void {
    if (this.nonJson.length >= 8_192) return;
    this.nonJson = `${this.nonJson}${line}\n`.slice(0, 8_192);
  }
}

export class CodexExecDriver implements IEngineDriver {
  readonly engine = 'codex' as const;
  private readonly runConformanceOnProbe: boolean;
  private readonly codexHomeDir: string | undefined;
  private ownedProber: CodexSandboxConformanceProber | undefined;

  constructor(private readonly deps: CodexExecDriverDeps) {
    this.runConformanceOnProbe = deps.runConformanceOnProbe ?? false;
    const home = deps.codexHomeDir?.trim();
    this.codexHomeDir = home ? home : undefined;
  }

  async probe(options?: EngineProbeOptions): Promise<EngineProbeInfo> {
    let discovered: DiscoveredBinaryInfo;
    try {
      discovered = await this.deps.binaryDiscovery.discover('codex', options);
    } catch (error) {
      return {
        engine: 'codex',
        available: false,
        source: 'missing',
        readonly_tier: 3,
        error: messageOf(error),
      };
    }
    if (!discovered.available || !discovered.resolved_bin) {
      return this.toProbe(discovered, 3, discovered.error ?? 'Codex binary is unavailable.');
    }
    // 显式复检绕过缓存，旧版 CLI 的构造选项仍要求同时传入 forceRefresh。
    const executeConformance = options?.verifySandbox ?? (this.runConformanceOnProbe && options?.forceRefresh === true);
    try {
      const result = await this.getProber().probe({
        resolvedBin: discovered.resolved_bin,
        ...(discovered.version !== undefined ? { version: discovered.version } : {}),
        ...(discovered.binary_mtime_ms !== undefined ? { binaryMtimeMs: discovered.binary_mtime_ms } : {}),
        ...(executeConformance ? { forceRefresh: true, model: options?.codexModel } : {}),
        cacheOnly: !executeConformance,
      });
      const tier = executeConformance || result.cached ? result.readonlyTier : discovered.readonly_tier;
      const warning = executeConformance || result.cached ? result.warning ?? discovered.error : discovered.error;
      return {
        ...this.toProbe(discovered, tier, warning),
        sandbox_verified: (executeConformance || result.cached) && result.readonlyTier === 1,
        sandbox_cached: result.cached,
        sandbox_probed_at: result.probedAt,
        sandbox_probe_model: result.probeModel,
        sandbox_warning: result.warning,
      };
    } catch (error) {
      const warning = 'Codex sandbox conformance probe failed: ' + messageOf(error);
      return { ...this.toProbe(discovered, 3, warning), sandbox_cached: false, sandbox_verified: false, sandbox_warning: warning };
    }
  }

  async listModels(options?: { forceRefresh?: boolean; binOverride?: string | undefined }): Promise<EngineModelCatalog> {
    try {
      const discovered = await this.deps.binaryDiscovery.discover('codex', options);
      if (!discovered.available) {
        return {
          models: [],
          non_allowlisted_summary: [discovered.error ?? 'codex: unavailable'],
          non_allowlisted_models: [],
        } as CodexModelCatalog;
      }
      if (!discovered.resolved_bin) {
        return { models: [], non_allowlisted_summary: ['codex: binary path unavailable'], non_allowlisted_models: [] } as CodexModelCatalog;
      }
      let readonlyTier = discovered.readonly_tier;
      try {
        const cached = await this.getProber().probe({
          resolvedBin: discovered.resolved_bin,
          ...(discovered.version !== undefined ? { version: discovered.version } : {}),
          ...(discovered.binary_mtime_ms !== undefined ? { binaryMtimeMs: discovered.binary_mtime_ms } : {}),
          cacheOnly: true,
        });
        if (cached.cached) readonlyTier = cached.readonlyTier;
      } catch {
        // Model metadata remains useful when the optional local probe cache is unreadable.
      }
      return await parseCodexModelCatalog(this.codexHomeDir, readonlyTier);
    } catch (error) {
      return { models: [], non_allowlisted_summary: [messageOf(error)], non_allowlisted_models: [] } as CodexModelCatalog;
    }
  }

  async spawnAttempt(ctx: EngineAttemptContext): Promise<RunningAttemptHandle> {
    if (ctx.strictHardSandbox && ctx.permissionMode === 'read-only' && ctx.readonlyTier !== 1) {
      throw new SadockError('INVALID_REQUEST', 'Strict read-only execution requires a Tier 1 hard sandbox.');
    }
    const discovered = await this.deps.binaryDiscovery.discover('codex', {
      ...(ctx.engineBinOverride !== undefined ? { binOverride: ctx.engineBinOverride } : {}),
    });
    if (!discovered.available || !discovered.resolved_bin) {
      throw new SadockError('ENGINE_UNAVAILABLE', discovered.error ?? 'Codex binary is unavailable.');
    }
    const binaryPath = discovered.resolved_bin;
    const disabledMcpServers = await readCodexMcpServerNames(this.codexHomeDir);
    const platform = this.deps.platform ?? process.platform;
    const plan = buildCodexExecArgs(ctx, {
      binaryPath,
      platform,
      isolateConfig: true,
      disabledMcpServers,
    });
    const requested = ctx.sessionId?.trim() || undefined;
    let phase: Phase = 'running';
    let settled = false;
    let proc: ManagedProcessHandle | undefined;
    let pendingStop: string | undefined;
    let stderrTail = '';
    const checkAccess = platform === 'win32' && ctx.permissionMode === 'read-only';
    const denied = /Access (?:to the path [^\r\n]*? )?(?:is )?denied|UnauthorizedAccessException|\bEACCES\b/i;
    let sawAccessDenied = false;
    const accessHint = 'Retry the read-only task in a local directory outside cloud sync folders and reparse points.';
    let idle: ReturnType<typeof setTimeout> | undefined;
    let capacityStallTimer: ReturnType<typeof setTimeout> | undefined;
    let capacityAbortMessage: string | undefined;
    const reconnectLimit = Math.max(1, Math.trunc(this.deps.capacityReconnectLimit ?? DEFAULT_CODEX_CAPACITY_RECONNECT_LIMIT));
    const reconnectGraceMs = Math.max(1, Math.trunc(this.deps.capacityReconnectGraceMs ?? DEFAULT_CODEX_CAPACITY_STALL_MS));
    let resolveResult: ((outcome: EngineAttemptOutcome) => void) = () => undefined;
    const result = new Promise<EngineAttemptOutcome>((resolve) => {
      resolveResult = resolve;
    });
    const clearIdle = (): void => {
      if (idle !== undefined) clearTimeout(idle);
      idle = undefined;
    };
    const clearCapacityTimer = (): void => {
      if (capacityStallTimer !== undefined) clearTimeout(capacityStallTimer);
      capacityStallTimer = undefined;
    };
    // Either deadline can be the only event keeping a pending attempt alive.
    const clearTimers = (): void => {
      clearIdle();
      clearCapacityTimer();
    };
    const resolveOnce = (outcome: EngineAttemptOutcome): void => {
      if (settled) return;
      settled = true;
      clearTimers();
      if (!outcome.ok && checkAccess && (sawAccessDenied || denied.test(outcome.error_message ?? ''))) {
        resolveResult({ ...outcome, error_message: [outcome.error_message, accessHint].filter(Boolean).join(' ') });
      } else {
        resolveResult(outcome);
      }
    };
    const triggerCapacityOverloadAbort = (reasonMessage: string): void => {
      if (phase !== 'running') return;
      phase = 'capacity-overload';
      capacityAbortMessage = reasonMessage;
      clearTimers();
      if (proc) {
        void proc.stop('codex capacity reconnect limit').catch(() => undefined);
      } else {
        pendingStop = 'codex capacity reconnect limit';
      }
    };
    const parser = new CodexTurnParser({
      cwd: ctx.cwd,
      ...(requested !== undefined ? { requestedSessionId: requested } : {}),
      onSessionMismatch: (observed) => {
        phase = 'mismatch';
        resolveOnce(this.mismatchOutcome(parser.snapshot(), requested, observed, stderrTail));
        if (proc) void proc.stop('session id mismatch').catch(() => undefined);
        else pendingStop = 'session id mismatch';
      },
      onCapacityReconnect: ({ count, attemptNumber, message }) => {
        if (phase !== 'running') return;
        if (count >= reconnectLimit || (attemptNumber !== undefined && attemptNumber >= reconnectLimit)) {
          triggerCapacityOverloadAbort(message);
          return;
        }
        if (capacityStallTimer === undefined) {
          capacityStallTimer = setTimeout(() => {
            triggerCapacityOverloadAbort(message);
          }, reconnectGraceMs);
        }
      },
      onGenuineProgress: () => {
        clearCapacityTimer();
      },
    });
    const classifyFrom = (
      exit: ManagedProcessExit | undefined,
      overrides: ClassifyCodexErrorInput,
    ): EngineAttemptOutcome => {
      const snap = parser.snapshot();
      const classified = classifyCodexError({
        stdout: snap.nonJson,
        stderr: stderrTail,
        message: snap.errorMessages.join('\n'),
        ...(snap.engineCode !== undefined ? { engineCode: snap.engineCode } : {}),
        turnStarted: snap.turnStarted,
        streamComplete: snap.streamComplete,
        toolCallCount: snap.toolCallCount,
        ...(exit
          ? { exitCode: exit.exitCode, signal: exit.signal }
          : {}),
        ...overrides,
      });
      return failureOutcome(classified, snap, adoptableSession(requested, snap.sessionId), madeProgress(requested, snap));
    };
    const armIdle = (): void => {
      const timeout = ctx.streamIdleTimeoutMs;
      const active = proc;
      if (!active || timeout === undefined || timeout <= 0) return;
      clearIdle();
      idle = setTimeout(() => {
        if (phase !== 'running') return;
        phase = 'idle';
        clearTimers();
        void active.stop('stream idle timeout').catch((error: unknown) => {
          resolveOnce(classifyFrom(undefined, {
            timedOut: true,
            stopReason: 'stream idle timeout',
            message: messageOf(error),
          }));
        });
      }, timeout);
    };
    const onExit = (exit: ManagedProcessExit): void => {
      if (checkAccess) sawAccessDenied ||= denied.test(exit.stdoutTail) || denied.test(exit.stderrTail);
      clearTimers();
      const snap = parser.snapshot();
      if (phase === 'mismatch' || snap.sessionMismatch) {
        resolveOnce(this.mismatchOutcome(snap, requested, snap.mismatchedSessionId ?? 'unknown', stderrTail));
        return;
      }
      if (phase === 'capacity-overload') {
        const zeroSideEffects =
          !snap.protocolTruncated && snap.toolCallCount === 0 && snap.modifiedFiles.length === 0 && !snap.finalAnswer?.trim();
        const evidence: SideEffectEvidence = zeroSideEffects
          ? { kind: 'rejected_before_turn', tool_call_count: 0, stream_complete: false }
          : sideEffect(snap.turnStarted, snap.streamComplete, snap.toolCallCount);
        const detailLine = firstLine(capacityAbortMessage ?? snap.errorMessages.join('\n'));
        const classified = makeClassification(
          'OVERLOAD',
          detailLine ? `Codex OVERLOAD: ${detailLine}` : 'Codex OVERLOAD: model is at capacity.',
          evidence,
          snap.engineCode ?? 'overloaded',
          undefined,
        );
        resolveOnce(
          failureOutcome(
            classified,
            snap,
            adoptableSession(requested, snap.sessionId),
            zeroSideEffects ? false : madeProgress(requested, snap),
          ),
        );
        return;
      }
      if (
        requested &&
        !snap.sessionId &&
        (snap.turnStarted || snap.streamComplete || (exit.exitCode === 0 && !snap.sawErrorEvent))
      ) {
        resolveOnce(this.mismatchOutcome(snap, requested, 'missing', stderrTail));
        return;
      }
      const timedOut = phase === 'idle' || exit.timedOut;
      const callerStop = !timedOut && (phase === 'caller-stop' || exit.stoppedByCaller);
      if (!timedOut && !callerStop && exit.exitCode === 0 && !snap.sawErrorEvent && (snap.streamComplete || snap.finalAnswer?.trim())) {
        resolveOnce(successOutcome(snap, adoptableSession(requested, snap.sessionId)));
        return;
      }
      resolveOnce(classifyFrom(exit, {
        timedOut,
        stoppedByCaller: callerStop,
        ...(phase === 'idle' ? { stopReason: 'stream idle timeout' } : {}),
      }));
    };
    try {
      proc = await this.deps.processRunner.spawn({
        command: binaryPath,
        args: withSkipGitRepoCheck(plan.args),
        cwd: ctx.cwd,
        env: mergeEnv(ctx.env),
        logPaths: ctx.logPaths,
        ...(plan.stdinText !== undefined ? { stdinText: plan.stdinText } : {}),
        ...(ctx.timeoutMs !== undefined ? { timeoutMs: ctx.timeoutMs } : {}),
        killGraceMs: 2_000,
        onStdoutLine: (line, truncated) => {
          if (settled) return;
          if (checkAccess) sawAccessDenied ||= denied.test(line);
          parser.push(line, truncated);
          this.observe(ctx, 'stdout', line);
          if (phase === 'running' && !CAPACITY_RECONNECT_RE.test(line)) armIdle();
        },
        onStderrLine: (line) => {
          if (settled) return;
          if (checkAccess) sawAccessDenied ||= denied.test(line);
          stderrTail = `${stderrTail}${line}\n`.slice(-16_384);
          this.observe(ctx, 'stderr', line);
          if (phase === 'running') armIdle();
        },
      });
    } catch (error) {
      // Buffered output may already have armed the capacity deadline during spawn.
      settled = true;
      clearTimers();
      if (error instanceof SadockError) throw error;
      const missing = error instanceof Error && 'code' in error && (error as NodeJS.ErrnoException).code === 'ENOENT';
      throw new SadockError(missing ? 'ENGINE_UNAVAILABLE' : 'TRANSPORT', messageOf(error), { cause: error });
    }
    if (pendingStop) void proc.stop(pendingStop).catch(() => undefined);
    else armIdle();
    proc.exit.then(onExit, (error: unknown) => {
      resolveOnce(classifyFrom(undefined, { message: messageOf(error), exitCode: null }));
    });
    const active = proc;
    return {
      fingerprint: active.fingerprint,
      logPaths: ctx.logPaths,
      result,
      stop: async (reason?: string): Promise<void> => {
        if (phase === 'running') phase = 'caller-stop';
        clearTimers();
        try {
          await active.stop(reason);
        } catch (error) {
          resolveOnce(classifyFrom(undefined, {
            stoppedByCaller: phase !== 'mismatch' && phase !== 'idle' && phase !== 'capacity-overload',
            timedOut: phase === 'idle',
            ...(reason !== undefined ? { stopReason: reason } : {}),
            message: messageOf(error),
          }));
        }
      },
    };
  }

  private mismatchOutcome(
    snap: CodexTurnSnapshot,
    requested: string | undefined,
    observed: string,
    stderrTail: string,
  ): EngineAttemptOutcome {
    const classified = classifyCodexError({
      sessionMismatch: true,
      ...(requested !== undefined ? { requestedSessionId: requested } : {}),
      observedSessionId: observed,
      stderr: stderrTail,
      message: snap.errorMessages.join('\n'),
      ...(snap.engineCode !== undefined ? { engineCode: snap.engineCode } : {}),
      turnStarted: snap.turnStarted,
      streamComplete: snap.streamComplete,
      toolCallCount: snap.toolCallCount,
    });
    return failureOutcome(classified, snap, undefined, false);
  }

  private getProber(): CodexSandboxConformanceProber {
    if (this.deps.conformanceProber) return this.deps.conformanceProber;
    this.ownedProber ??= new CodexSandboxConformanceProber({ processRunner: this.deps.processRunner, codexHomeDir: this.codexHomeDir });
    return this.ownedProber;
  }

  private toProbe(info: DiscoveredBinaryInfo, tier: ReadonlyTier, error?: string): EngineProbeInfo {
    return {
      engine: 'codex',
      available: info.available,
      source: info.source,
      readonly_tier: tier,
      ...(info.version ? { version: info.version } : {}),
      ...(info.resolved_bin ? { resolved_bin: info.resolved_bin } : {}),
      ...(error ? { error } : {}),
    };
  }

  private observe(ctx: EngineAttemptContext, stream: 'stdout' | 'stderr', line: string): void {
    if (!ctx.onLog) return;
    try {
      ctx.onLog({ ts: new Date().toISOString(), stream, text: line });
    } catch {
      // A log observer must not change the attempt result.
    }
  }
}
