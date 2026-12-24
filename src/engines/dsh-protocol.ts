import { posix, win32 } from 'node:path';
import { parseDocument } from 'yaml';
import type { DiscoveredModelDescriptor, EngineModelCatalog } from '../shared/contracts.js';
import type { SadockErrorCode } from '../shared/errors.js';
import type { TokenUsageSummary } from '../shared/index.js';

type Rec = Record<string, unknown>;
interface Ctx { allowlisted: boolean; recommended: boolean; providerKey: string | undefined; inModels: boolean }
interface Candidate { provider: string | undefined; model: string; display_name: string | undefined; max_effort: string; allowlisted: boolean; recommended: boolean }

function isRec(value: unknown): value is Rec { return typeof value === 'object' && value !== null && !Array.isArray(value); }
/** Lowercases and drops separators: `sessionId`, `session-id` and `session_id` all become `sessionid`. */
function norm(value: unknown): string { return typeof value === 'string' ? value.toLowerCase().replace(/[^a-z0-9]/g, '') : ''; }
function str(value: unknown): string | undefined { return (typeof value === 'string' ? value.trim() : '') || undefined; }
/** First value whose key matches any alias (case/separator-insensitive). */
function pick(obj: Rec, ...aliases: string[]): unknown {
  for (const [key, value] of Object.entries(obj)) {
    if (aliases.some((alias) => norm(alias) === norm(key))) return value;
  }
  return undefined;
}
function flag(value: unknown, fallback: boolean): boolean { return value === true ? true : value === false ? false : fallback; }

const ALLOW = new Set(['whitelist', 'allowlist', 'allowed', 'allowedmodels', 'allowlistedmodels', 'enabledmodels']);
const RECOMMEND = new Set(['recommended', 'recommendedmodels', 'recommendations', 'defaultmodels', 'defaults', 'featured']);
const DENY = new Set(['nonallowlisted', 'nonallowlist', 'blocklist', 'denylist', 'blacklist', 'disallowed', 'disabledmodels']);
const SECTIONS = new Set(['models', 'model', 'catalog', 'allmodels', 'availablemodels', 'supportedmodels', 'llm', 'ai']);
const NON_IDENT = new Set([...ALLOW, ...RECOMMEND, ...DENY, ...SECTIONS, 'engines', 'engine', 'providers', 'channels', 'channel',
  'profile', 'profiles', 'headless', 'settings', 'config', 'dsh', 'reasoning', 'modelid', 'modelname', 'slug', 'provider',
  'providerid', 'vendor', 'backend', 'displayname', 'label', 'title', 'name', 'alias', 'allowlisted', 'whitelisted',
  'enabled', 'default', 'reason', 'note', 'quota', 'maxeffort', 'effort', 'efforts']);
const MODEL_METADATA = new Set(['maxeffort', 'maxreasoningeffort', 'reasoningeffort', 'reasoningefforts', 'supportedefforts', 'supportedreasoningefforts', 'efforts', 'effort', 'reasoning',
  'displayname', 'label', 'title', 'name', 'alias', 'quota', 'reason', 'note', 'enabled', 'allowlisted', 'whitelisted', 'default']);
const EFFORT_RANK: Readonly<Record<string, number>> = { none: 0, minimal: 0, low: 1, medium: 2, high: 3, xhigh: 4, max: 5 };
const CHANNEL = /^[A-Za-z0-9][\w.:-]*\/[\w.:-]+$/;
function maxEffortOf(obj: Rec): string {
  const raw = obj.reasoningEfforts ?? pick(obj, 'maxeffort', 'maxreasoningeffort', 'reasoningeffort', 'reasoningefforts', 'supportedefforts', 'supportedreasoningefforts', 'efforts', 'effort', 'reasoning');
  const list: unknown[] = isRec(raw)
    ? Object.keys(raw).filter((k) => raw[k] != null && !/^(?:none|off|false|)$/i.test(String(raw[k]).trim()))
    : Array.isArray(raw)
      ? raw
      : [raw];
  const options = list.filter((option): option is string => typeof option === 'string' && Object.hasOwn(EFFORT_RANK, norm(option)));
  return options.reduce((best, option) => ((EFFORT_RANK[norm(option)] ?? -1) >= (EFFORT_RANK[norm(best)] ?? -1) ? option.trim() : best), '') || 'high';
}

/** Depth-limited walk: any map that identifies a model becomes a candidate; enclosing group keys supply the flags. */
function collect(node: unknown, ctx: Ctx, ownKey: string | undefined, out: Candidate[], depth: number): void {
  if (depth > 6) return;
  if (Array.isArray(node)) {
    for (const item of node) {
      if (typeof item === 'string' && ((ctx.inModels && !/\s/.test(item)) || CHANNEL.test(item))) {
        collect({ model: item }, ctx, undefined, out, depth + 1);
      } else collect(item, ctx, undefined, out, depth + 1);
    }
    return;
  }
  if (!isRec(node)) return;
  const keyed = ownKey !== undefined && !NON_IDENT.has(norm(ownKey)) ? ownKey.trim() : undefined;
  const model = str(pick(node, 'model', 'modelid', 'modelname', 'slug'));
  const descriptive = pick(node, 'displayname', 'label', 'title', 'name', 'allowlisted', 'recommended', 'maxeffort', 'quota') !== undefined;
  const modelId = model ?? (descriptive || (keyed !== undefined && ctx.inModels && CHANNEL.test(keyed)) ? keyed : undefined);
  if (modelId !== undefined) {
    const slash = modelId.indexOf('/');
    const cut = slash > 0 && slash < modelId.length - 1 ? slash : -1;
    out.push({
      provider: str(pick(node, 'provider', 'providerid', 'vendor')) ?? (cut > 0 ? modelId.slice(0, cut) : undefined) ?? (model === undefined ? ctx.providerKey : keyed),
      model: cut > 0 ? modelId.slice(cut + 1) : modelId,
      display_name: str(pick(node, 'displayname', 'label', 'title', 'name', 'alias')),
      max_effort: maxEffortOf(node),
      allowlisted: flag(pick(node, 'allowlisted', 'whitelisted', 'enabled'), ctx.allowlisted),
      recommended: flag(pick(node, 'recommended', 'default'), ctx.recommended),
    });
  }
  for (const [key, value] of Object.entries(node)) {
    const nk = norm(key);
    const inAllow = ALLOW.has(nk);
    const child: Ctx = { ...ctx,
      allowlisted: inAllow || DENY.has(nk) ? inAllow : ctx.allowlisted, recommended: RECOMMEND.has(nk) || ctx.recommended,
      providerKey: NON_IDENT.has(nk) ? ctx.providerKey : key,
      inModels: !MODEL_METADATA.has(nk) && (ctx.inModels || inAllow || DENY.has(nk) || RECOMMEND.has(nk) || SECTIONS.has(nk)) };
    const scalar = typeof value === 'string' ? ((child.inModels && !/\s/.test(value)) || CHANNEL.test(value) ? value : undefined) : undefined;
    if (scalar !== undefined && !NON_IDENT.has(nk)) collect({ model: scalar }, child, key, out, depth + 1);
    else if (typeof value === 'object' && value !== null) collect(value, child, key, out, depth + 1);
  }
}

function cordisPlugins(node: unknown, id: string, out: Rec[] = [], depth = 0): Rec[] {
  if (depth > 12) return out;
  if (Array.isArray(node)) {
    for (const item of node) cordisPlugins(item, id, out, depth + 1);
  } else if (isRec(node)) {
    if (node.id === id || node.name === `@deepseek-ai/dsh-${id}`) out.push(node);
    else if (node.id === undefined) {
      for (const value of Object.values(node)) cordisPlugins(value, id, out, depth + 1);
    }
  }
  return out;
}

function addCordisModels(plugin: Rec, out: Candidate[]): void {
  const config = pick(plugin, 'config');
  if (!isRec(config)) return;
  const providers = pick(config, 'providers');
  if (!isRec(providers)) return;
  for (const [key, providerConfig] of Object.entries(providers)) {
    const providerId = key.trim();
    if (!providerId || !isRec(providerConfig)) continue;
    const models = pick(providerConfig, 'models');
    if (Array.isArray(models)) {
      for (const item of models) addModel(item, undefined, providerId, out);
    } else if (isRec(models)) {
      for (const [modelKey, item] of Object.entries(models)) addModel(item, modelKey, providerId, out);
    }
  }
}

function addModel(value: unknown, key: string | undefined, providerId: string, out: Candidate[]): void {
  if (typeof value !== 'string' && !isRec(value)) return;
  const model = typeof value === 'string'
    ? str(key ?? value)
    : str(value.id) ?? str(pick(value, 'model', 'modelid', 'slug')) ?? str(key);
  if (!model) return;
  const prefix = `${providerId}/`;
  out.push({
    provider: providerId,
    model: model.startsWith(prefix) ? model.slice(prefix.length) : model,
    display_name: isRec(value) ? str(pick(value, 'displayname', 'label', 'title', 'name')) : undefined,
    max_effort: isRec(value) ? maxEffortOf(value) : 'high',
    allowlisted: isRec(value) ? flag(pick(value, 'allowlisted', 'whitelisted', 'enabled'), true) : true,
    recommended: isRec(value) ? flag(pick(value, 'recommended', 'default'), false) : false,
  });
}

function parseConfig(text: string): unknown {
  const doc = parseDocument(text, {
    logLevel: 'silent',
    customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (source: string) => source }],
  });
  if (doc.errors.length) throw doc.errors[0];
  return doc.toJS();
}

/** A desktop patch grants access only to exact provider/model pairs, never to a provider as a whole. */
function allowedChannels(settings: Rec[]): Set<string> {
  const allowed = new Set<string>();
  for (const { config } of settings) {
    if (!isRec(config) || !Array.isArray(config.allowedModels)) return new Set();
    for (const item of config.allowedModels) {
      if (!isRec(item)) return new Set();
      const provider = str(item.provider);
      const model = str(item.model);
      if (!provider || !model) return new Set();
      allowed.add(`${provider}/${model}`);
    }
  }
  return allowed;
}

type DshModelCatalog = EngineModelCatalog & { readonly non_allowlisted_models: readonly DiscoveredModelDescriptor[] };

/** Only the effective headless config supplies models; desktop supplies policy, not additional models. */
export function parseDshDumpConfig(yamlText: string, desktopPatchYaml?: string): DshModelCatalog {
  const found: Candidate[] = [];
  let allowed: Set<string> | undefined;
  try {
    const parsed = parseConfig(yamlText);
    const plugins = cordisPlugins(parsed, 'llm-pi-ai');
    if (plugins.length) {
      for (const plugin of plugins) addCordisModels(plugin, found);
      const settings = cordisPlugins(parsed, 'subagent-model-selection-settings');
      if (settings.length) allowed = allowedChannels(settings);
    } else {
      collect(parsed, { allowlisted: false, recommended: false, providerKey: undefined, inModels: false }, undefined, found, 0);
    }
  } catch (err) {
    return { models: [], non_allowlisted_models: [], non_allowlisted_summary: [`yaml_parse_error: ${err instanceof Error ? err.message : String(err)}`] };
  }
  if (desktopPatchYaml !== undefined) {
    try {
      const settings = cordisPlugins(parseConfig(desktopPatchYaml), 'subagent-model-selection-settings');
      if (settings.length) allowed = allowedChannels(settings);
    } catch {
      // A broken desktop policy cannot expose the whole headless catalog.
      allowed = new Set();
    }
  }
  const channelOf = (candidate: Candidate): string => (candidate.provider === undefined ? candidate.model : `${candidate.provider}/${candidate.model}`);
  const exposed = allowed ?? new Set(found.filter((candidate) => candidate.allowlisted || candidate.recommended).map(channelOf));
  const unique = [...new Map<string, Candidate>(found.map((candidate) => [channelOf(candidate), candidate] as const)).values()];
  const models: DiscoveredModelDescriptor[] = [];
  const nonAllowlisted: DiscoveredModelDescriptor[] = [];
  for (const candidate of unique) {
    const channel = channelOf(candidate);
    const target = exposed.has(channel) ? models : nonAllowlisted;
    target.push({
      engine: 'dsh', model: candidate.model, display_name: candidate.display_name ?? candidate.model, channel,
      max_effort: candidate.max_effort, readonly_tier: 1, ...(candidate.provider !== undefined ? { provider: candidate.provider } : {}),
    });
  }
  return {
    models, non_allowlisted_models: nonAllowlisted,
    non_allowlisted_summary: nonAllowlisted.map(({ channel }) => `${channel}: not allowlisted`),
  };
}

export interface DshErrorClassification { code: SadockErrorCode; engine_code?: string; overload_exhausted_reason?: string }
/** Most specific cause first; the named group captures the engine's own error token.
 * Note: DSH wraps provider/adapter failures under outer code `PI_AI_ERROR` without retrying internally,
 * so transient stream drops, 503/capacity overloads, and upstream_error messages must be matched BEFORE
 * the fallback `pi_ai_error` hard-stop rule. */
const ERROR_RULES: readonly (readonly [SadockErrorCode, RegExp])[] = [
  ['INVALID_REQUEST', /\b(?<ec>(?:unknown|unrecogni[sz]ed|unexpected|unsupported)[ _-]+(?:option|argument|flag)s?|invalid_request|too many arguments|missing required argument)\b/i],
  ['QUOTA', /(?<ec>余额|额度|\b(?:insufficient[ _-](?:quota|balance|credits?)|quota[ _-]exceeded|exceeded (?:your |the )?(?:current )?quota|out of quota|credit balance|payment required|quota|balance|billing)\b)/i],
  ['AUTH', /\b(?<ec>401|auth|auth_unavailable|invalid_api_key|invalid api key|unauthori[sz]ed|unauthenticated|authentication_error|authentication required|not logged in|login required)\b/i],
  ['PI_AI_ERROR', /\b(?<ec>spent on reasoning|thinking exhausted|max[_-]tokens|max output tokens|context[_ -]length[_ -]exceeded|maximum context length|output (?:was )?truncated)\b/i],
  ['JOB_TIMEOUT', /\b(?<ec>stream[ _-]idle[ _-]timeout|job_timeout|timed?[ _-]out|timeout)\b/i],
  ['RATE_LIMIT', /\b(?<ec>429|rate_limit_exceeded|rate_limit(?:ed)?|rate limit(?:ed)?|ratelimit(?:ed)?|too many requests)\b/i],
  ['OVERLOAD', /\b(?<ec>503|overload(?:ed|ing)?|server_is_overloaded|service (?:temporarily )?unavailable|temporarily unavailable|at capacity|model is currently overloaded|server (?:is )?busy)\b/i],
  ['TRANSPORT', /\b(?<ec>transport|(?:upstream )?(?:response )?stream (?:was )?interrupted|connection (?:was )?(?:lost|closed|reset|aborted|dropped)|malformed server-sent event|sse (?:stream )?(?:error|interrupted)|econnreset|unexpected eof|unexpected end of (?:json|stream|input)|socket hang up|epipe|econnrefused|enotfound|enetunreach|ehostunreach|fetch failed|network error)\b/i],
  ['SERVER', /\b(?<ec>upstream_error|server_error|internal server error|bad gateway|gateway timeout|500|502|504)\b/i],
  ['CWD_MISMATCH', /\b(?<ec>cwd_mismatch|cwd mismatch|working directory mismatch|directory mismatch)\b/i],
  ['IMAGE_OFFLOAD_REQUIRED', /\b(?<ec>image_offload_required|image offload(?: required)?|offload required|image not supported)\b/i],
  ['SESSION_BUSY', /\b(?<ec>session_busy|session (?:is )?busy|session_locked|session (?:is )?locked|locked by another|session in use)\b/i],
  ['EMPTY_RESPONSE', /\b(?<ec>empty_response|empty response|empty_stream)\b/i],
  ['INVALID_REQUEST', /\b(?<ec>invalid[a-z_]*)/i],
  ['PI_AI_ERROR', /\b(?<ec>pi_ai_error)\b/i],
];

export function classifyDshError(rawText: string, exitCode: number | null, timedOut: boolean): DshErrorClassification {
  if (timedOut) return { code: 'JOB_TIMEOUT' };
  for (const [code, pattern] of ERROR_RULES) {
    const match = pattern.exec(rawText);
    if (match === null) continue;
    const token = match.groups?.ec?.trim();
    const result: DshErrorClassification = { code };
    if (token !== undefined) result.engine_code = /^\d+$/.test(token) ? `http_${token}` : token.toLowerCase().split(/[\s-]+/).slice(0, 3).join('_');
    if (code === 'OVERLOAD' && /(?:overload(?:ed)?[^\n]{0,100}(?:retries? exhausted|retry budget exhausted)|(?:retries? exhausted|retry budget exhausted)[^\n]{0,100}overload)/i.test(rawText)) {
      result.overload_exhausted_reason = rawText.slice(rawText.lastIndexOf('\n', match.index) + 1, rawText.indexOf('\n', match.index) === -1 ? undefined : rawText.indexOf('\n', match.index)).trim().slice(0, 200);
    }
    return result;
  }
  return { code: exitCode === 0 ? 'EMPTY_RESPONSE' : 'SERVER' };
}

const TERMINAL = new Set(['final', 'streamcomplete', 'streamend', 'endofstream', 'eos', 'done', 'complete', 'completed', 'finish', 'finished', 'end', 'ended', 'result', 'turnend', 'turncomplete', 'sessionend', 'sessioncomplete', 'closed', 'exit']);
const TOOL_START = /^(?:toolcall|toolcallstart|toolcallstarted|toolstart|tooluse|functioncall|toolinvocation)$/;
const TOOL_DONE = /^(?:completed?|done|finished|ended|result|output)$/;
const FAILED = /^(?:(?:stream|session|run|turn|fatal|engine|pi)?(?:error|failed|failure|aborted)|fatal)$/;
const EDIT_TOOLS = new Set(['edit', 'write', 'multiedit', 'notebookedit', 'applypatch', 'patch', 'createfile', 'updatefile', 'editfile', 'writefile']);
const PATH_KEYS = ['archivepath', 'archive', 'zstdpath', 'sessionarchive', 'archivefile', 'eventspath', 'eventsfile', 'eventlog', 'transcriptpath', 'sessionpath', 'jsonlpath'];
const APPLY_PATCH_HEADER_RE = /^\*\*\*\s+(?:(?:Add|Update|Delete)\s+File|Move\s+to):\s+(.+?)\s*$/gm;
const APPLY_PATCH_RESULT_BANNER = 'Updated the following files:';
const APPLY_PATCH_RESULT_LINE_RE = /^[MADRCU]\s+(.+?)\s*$/;

export function isDshEditToolName(rawName: unknown): boolean {
  return EDIT_TOOLS.has(norm(rawName));
}

// A session or archive can come from a different OS than the reader.
function isWindowsPath(path: string): boolean {
  return win32.isAbsolute(path) && (!path.startsWith('/') || path.startsWith('//'));
}

export function isCrossPlatformAbsolutePath(path: string): boolean {
  return posix.isAbsolute(path) || win32.isAbsolute(path);
}

const WINDOWS_DRIVE_RELATIVE_RE = /^([A-Za-z]):(?![\\/])/;

export function normalizeModifiedPath(rawPath: string | undefined, cwd?: string | undefined): string | undefined {
  const trimmed = str(rawPath);
  if (trimmed === undefined || trimmed === '.') return undefined;
  const driveRelative = WINDOWS_DRIVE_RELATIVE_RE.exec(trimmed);
  if (driveRelative) {
    if (cwd && isWindowsPath(cwd) && cwd[0]?.toLowerCase() === driveRelative[1]?.toLowerCase() && cwd[1] === ':') {
      return win32.resolve(cwd, trimmed.slice(2));
    }
    return win32.normalize(trimmed);
  }
  if (posix.isAbsolute(trimmed) && !isWindowsPath(trimmed)) return posix.normalize(trimmed);
  if (cwd && isWindowsPath(cwd)) return win32.resolve(cwd, trimmed);
  if (isWindowsPath(trimmed)) return win32.normalize(trimmed);
  return cwd ? posix.resolve(cwd, trimmed) : trimmed;
}

/** Extracts target paths from DSH `apply_patch` input (`*** Update File: ...`) or its completion summary banner. */
export function extractApplyPatchPaths(rawText: unknown, cwd?: string | undefined): string[] {
  if (typeof rawText !== 'string' || rawText.length === 0) return [];
  const out: string[] = [];
  const push = (candidate: string | undefined): void => {
    const normalized = normalizeModifiedPath(candidate, cwd);
    if (normalized !== undefined && !out.includes(normalized)) out.push(normalized);
  };
  if (rawText.includes('*** ')) {
    for (const match of rawText.matchAll(APPLY_PATCH_HEADER_RE)) push(match[1]);
  }
  const bannerIdx = rawText.indexOf(APPLY_PATCH_RESULT_BANNER);
  if (bannerIdx >= 0) {
    const tail = rawText.slice(bannerIdx + APPLY_PATCH_RESULT_BANNER.length);
    for (const rawLine of tail.split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      const lineMatch = APPLY_PATCH_RESULT_LINE_RE.exec(trimmed);
      if (!lineMatch) break;
      push(lineMatch[1]);
    }
  }
  return out;
}

/** Mutable accumulator for one `dsh --json` attempt. */
export interface DshStreamState {
  session_id?: string; cwd?: string; archive_path?: string; events_path?: string;
  tool_call_count: number; final_answer?: string; draft_answer: string; modified_files: string[];
  usage?: TokenUsageSummary; progress_made: boolean; stream_complete: boolean; turn_started?: boolean;
  final_reason?: string; error_code?: string; error_text?: string;
  protocol_truncated?: boolean;
}

export function createDshStreamState(): DshStreamState {
  return { tool_call_count: 0, draft_answer: '', modified_files: [], progress_made: false, stream_complete: false };
}

export function isValidDshSessionId(id: unknown): id is string {
  return typeof id === 'string' && /^[A-Za-z0-9._][A-Za-z0-9._-]{0,127}$/.test(id) && id !== '.' && !id.includes('..');
}

function addStepUsage(state: DshStreamState, usage: Rec): void {
  for (const key of ['input_tokens', 'output_tokens', 'total_tokens'] as const) {
    const value = pick(usage, key);
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) continue;
    const sum = (state.usage?.[key] ?? 0) + value;
    if (Number.isSafeInteger(sum)) (state.usage ??= {})[key] = sum;
  }
}

/** Text from a plain scalar or from OpenAI-style content blocks. */
function textOf(value: unknown): string | undefined {
  return str(Array.isArray(value) ? value.map((block) => (isRec(block) ? pick(block, 'text') : block)).join('') : value);
}

/** Accumulates one stream line (stdout or stderr); non-JSON lines are ignored. */
export function parseDshJsonLine(state: DshStreamState, line: string, truncated = false): DshStreamState {
  if (truncated) state.protocol_truncated = true;
  const text = line.trim();
  let event: unknown;
  try { event = text.startsWith('{') ? JSON.parse(text) : undefined; } catch { return state; }
  if (!isRec(event)) return state;
  const nested = [pick(event, 'toolcall', 'data', 'payload')].find(isRec);
  const view: Rec = nested === undefined ? event : { ...nested, ...event };
  const type = norm(view.type ?? pick(view, 'event', 'kind', 'eventtype'));
  const phase = type === 'status' ? norm(view.phase) : type;
  const terminal = TERMINAL.has(type) || (type === 'status' && phase === 'turnend') || pick(view, 'streamcomplete') === true;
  const sessionId = pick(view, 'sessionid', 'session') || (type === 'session' ? view.id : undefined);
  if (isValidDshSessionId(sessionId)) state.session_id ??= sessionId;
  if (type === 'session') {
    const sessionCwd = str(pick(view, 'cwd', 'workdir', 'workingdirectory'));
    if (sessionCwd !== undefined && isCrossPlatformAbsolutePath(sessionCwd)) state.cwd ??= sessionCwd;
  }
  if (phase === 'turnstart' || phase === 'stepstart') state.turn_started = true;
  for (const key of PATH_KEYS) {
    const value = str(pick(view, key));
    if (value?.endsWith('.zstd') && state.archive_path === undefined) state.archive_path = value;
    else if (value !== undefined && state.events_path === undefined) state.events_path = value;
  }
  const reported = pick(view, 'toolcallcount');
  if (typeof reported === 'number' && reported > state.tool_call_count) state.tool_call_count = reported;
  if (TOOL_START.test(type) && !TOOL_DONE.test(norm(pick(view, 'status', 'state', 'phase')))) state.tool_call_count += 1;
  const args = pick(view, 'arguments', 'input', 'args');
  const parsedArgs: unknown = typeof args === 'string' && args.trim().startsWith('{')
    ? (() => { try { return JSON.parse(args); } catch { return args; } })()
    : args;
  const filePath = str(pick(view, 'path', 'filepath', 'filename', 'target'))
    ?? (isRec(parsedArgs) ? str(pick(parsedArgs, 'path', 'filepath', 'filename', 'target')) : undefined);
  const tool = norm(pick(view, 'toolname', 'tool', 'name'));
  const edited = EDIT_TOOLS.has(tool) || EDIT_TOOLS.has(type) || (/file|path/.test(type) && /modif|chang|edit|writ|creat|delet|sav|updat/.test(type));
  const patchTexts: unknown[] = [];
  if (edited) {
    if (typeof parsedArgs === 'string') patchTexts.push(parsedArgs);
    else if (isRec(parsedArgs)) patchTexts.push(pick(parsedArgs, 'patchtext', 'patch', 'diff', 'input', 'edits'));
  }
  if (type === 'toolresult') patchTexts.push(pick(view, 'result', 'output', 'text', 'content'));
  const patchFiles = patchTexts.flatMap((raw) => extractApplyPatchPaths(raw, state.cwd));
  const listed = pick(view, 'modifiedfiles', 'modifiedpaths', 'changedfiles', 'editedfiles', 'writtenfiles');
  for (const file of [
    ...(Array.isArray(listed) ? listed : []),
    ...(edited && filePath !== undefined ? [filePath] : []),
    ...patchFiles,
  ]) {
    const rawStr = typeof file === 'string' ? file : isRec(file) ? str(pick(file, 'path', 'filepath')) : undefined;
    const path = normalizeModifiedPath(rawStr, state.cwd);
    if (path !== undefined && !state.modified_files.includes(path)) state.modified_files.push(path);
  }
  if (state.tool_call_count > 0 || state.modified_files.length > 0 || phase === 'stepend') state.progress_made = true;
  if (terminal) state.stream_complete = true;
  const usage = pick(view, 'usage');
  if (isRec(usage) && (phase === 'stepend' || (type !== 'status' && !state.usage))) addStepUsage(state, usage);

  // A turn_end can carry the only detailed error. A final is terminal even when it failed.
  const ending = type === 'final' || phase === 'turnend';
  const reason = ending && isRec(view.reason) ? view.reason : undefined;
  const kind = str(reason?.kind) ?? (type === 'final' && view.reason === null ? 'missing_turn' : undefined);
  const error = isRec(reason?.error) ? reason.error : undefined;
  if (kind !== undefined) state.final_reason = kind;
  if (FAILED.test(type) || error || (kind !== undefined && kind !== 'completed')) {
    const code = str(error?.code ?? view.code);
    const message = str(error?.message ?? view.message) ?? str(view.error) ?? str(view.reason);
    if (code) state.error_code = code;
    const diagnostic = [code, message].filter(Boolean).join(': ') || `dsh: ${kind ?? type}`;
    if (!state.error_text || (state.error_text !== diagnostic && (code || message))) {
      state.error_text = [state.error_text, diagnostic].filter(Boolean).join('\n');
    }
    return state;
  }
  if (type === 'status' || type === 'session' || /^(?:thinking|reasoning)/.test(type)) return state;
  if (type === 'text') {
    const delta = typeof view.delta === 'string' ? view.delta : view.text;
    if (typeof delta === 'string' && delta.length > 0) {
      state.draft_answer += delta;
      state.progress_made = true;
    }
    return state;
  }
  if (type === 'final' && kind === 'completed' && !state.error_code) delete state.error_text;
  const body = type === 'final' && typeof view.text === 'string' ? view.text
    : textOf(pick(view, 'finalanswer', 'answer', 'finaltext', 'finalmessage', 'text', 'content', 'message', 'output'));
  if (body !== undefined && (terminal || pick(view, 'finalanswer', 'answer', 'finaltext', 'finalmessage') !== undefined || pick(view, 'isfinal') === true)) state.final_answer = body;
  else if (body !== undefined && !/user|tool|system/.test(`${type} ${norm(pick(view, 'role'))}`)) state.draft_answer += (state.draft_answer ? '\n' : '') + body;
  if (terminal || body !== undefined) state.progress_made = true;
  return state;
}
