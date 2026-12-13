import { parse as parseYaml, parseDocument } from 'yaml';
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
  const raw = pick(obj, 'maxeffort', 'maxreasoningeffort', 'reasoningeffort', 'reasoningefforts', 'supportedefforts', 'supportedreasoningefforts', 'efforts', 'effort', 'reasoning');
  const list: unknown[] = isRec(raw)
    ? Object.keys(raw).filter((k) => raw[k] !== false && raw[k] !== null)
    : Array.isArray(raw)
      ? raw
      : [raw];
  const options = list.filter((option): option is string => typeof option === 'string');
  return options.reduce((best, option) => ((EFFORT_RANK[norm(option)] ?? -1) >= (EFFORT_RANK[norm(best)] ?? -1) ? option.trim() : best), 'high');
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

function hasAllowlistConfiguration(node: unknown, depth = 0): boolean {
  if (depth > 12) return false;
  if (Array.isArray(node)) return node.some((item) => hasAllowlistConfiguration(item, depth + 1));
  if (!isRec(node)) return false;
  if (Object.keys(node).some((key) => ALLOW.has(norm(key)))) return true;
  return Object.values(node).some((value) => hasAllowlistConfiguration(value, depth + 1));
}

function cordisPlugins(node: unknown, out: Rec[] = [], depth = 0): Rec[] {
  if (depth > 12) return out;
  if (Array.isArray(node)) {
    for (const item of node) cordisPlugins(item, out, depth + 1);
  } else if (isRec(node)) {
    const id = norm(pick(node, 'id'));
    const name = norm(pick(node, 'name'));
    if (id === 'llmpiai' || name === 'deepseekaidshllmpiai') out.push(node);
    else for (const value of Object.values(node)) cordisPlugins(value, out, depth + 1);
  }
  return out;
}

function addCordisModels(plugin: Rec, defaultAllowlisted: boolean, out: Candidate[]): void {
  const config = pick(plugin, 'config');
  if (!isRec(config)) return;
  const providers = pick(config, 'providers');
  if (!isRec(providers)) return;
  for (const [providerId, providerConfig] of Object.entries(providers)) {
    if (!isRec(providerConfig)) continue;
    const models = pick(providerConfig, 'models');
    if (Array.isArray(models)) {
      for (const item of models) addModel(item, undefined, providerId, defaultAllowlisted, out);
    } else if (isRec(models)) {
      for (const [modelKey, item] of Object.entries(models)) addModel(item, modelKey, providerId, defaultAllowlisted, out);
    }
  }
}

function addModel(value: unknown, key: string | undefined, providerId: string, defaultAllowlisted: boolean, out: Candidate[]): void {
  if (typeof value !== 'string' && !isRec(value)) return;
  const model = typeof value === 'string'
    ? (key ?? value)
    : str(pick(value, 'model', 'modelid', 'slug', 'id')) ?? key;
  if (!model || NON_IDENT.has(norm(model))) return;
  const prefix = `${providerId}/`;
  const normalizedModel = model.startsWith(prefix) ? model.slice(prefix.length) : model;
  out.push({
    provider: providerId,
    model: normalizedModel,
    display_name: isRec(value) ? str(pick(value, 'displayname', 'label', 'title', 'name')) : undefined,
    max_effort: isRec(value) ? maxEffortOf(value) : 'high',
    allowlisted: isRec(value) ? flag(pick(value, 'allowlisted', 'whitelisted', 'enabled'), defaultAllowlisted) : defaultAllowlisted,
    recommended: isRec(value) ? flag(pick(value, 'recommended', 'default'), false) : false,
  });
}

/** Parses `dsh --profile headless --dump-config`; tolerant to keyed, listed or Cordis plugin layouts. */
export function parseDshDumpConfig(yamlText: string): EngineModelCatalog {
  const found: Candidate[] = [];
  let parsed: unknown;
  try {
    const yamlOptions = {
      logLevel: 'silent' as const,
      customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (source: string) => source }],
    };
    const document = parseDocument(yamlText, yamlOptions);
    if (document.errors.length > 0) throw document.errors[0];
    parsed = parseYaml(yamlText, yamlOptions);
    collect(parsed, { allowlisted: false, recommended: false, providerKey: undefined, inModels: false }, undefined, found, 0);
    const defaultAllowlisted = !hasAllowlistConfiguration(parsed);
    for (const plugin of cordisPlugins(parsed)) addCordisModels(plugin, defaultAllowlisted, found);
  } catch (err) {
    return { models: [], non_allowlisted_summary: [`yaml_parse_error: ${err instanceof Error ? err.message : String(err)}`] };
  }
  const channelOf = (candidate: Candidate): string => (candidate.provider === undefined ? candidate.model : `${candidate.provider}/${candidate.model}`);
  const exposed = new Set(found.filter((candidate) => candidate.allowlisted || candidate.recommended).map(channelOf));
  const unique = [...new Map<string, Candidate>(found.map((candidate) => [channelOf(candidate), candidate] as const)).values()];
  const models: DiscoveredModelDescriptor[] = [];
  const nonAllowlisted: string[] = [];
  for (const candidate of unique) {
    const channel = channelOf(candidate);
    if (!exposed.has(channel)) { nonAllowlisted.push(`${channel}: not allowlisted`); continue; }
    models.push({
      engine: 'dsh', model: candidate.model, display_name: candidate.display_name ?? candidate.model, channel,
      max_effort: candidate.max_effort, readonly_tier: 1, ...(candidate.provider !== undefined ? { provider: candidate.provider } : {}),
    });
  }
  return { models, non_allowlisted_summary: nonAllowlisted };
}

export interface DshErrorClassification { code: SadockErrorCode; engine_code?: string; overload_exhausted_reason?: string }
/** Most specific cause first; the named group captures the engine's own error token. */
const ERROR_RULES: readonly (readonly [SadockErrorCode, RegExp])[] = [
  ['AUTH', /\b(?<ec>401|auth_unavailable|invalid_api_key|invalid api key|unauthori[sz]ed|unauthenticated|authentication_error|not logged in|login required)\b/i],
  ['QUOTA', /\b(?<ec>insufficient_quota|insufficient quota|quota_exceeded|quota exceeded|exceeded (?:your |the )?quota|out of quota|balance|billing)\b/i],
  ['RATE_LIMIT', /\b(?<ec>429|rate_limit_exceeded|rate_limit(?:ed)?|rate limit(?:ed)?|ratelimit(?:ed)?|too many requests)\b/i],
  ['OVERLOAD', /\b(?<ec>503|overload(?:ed|ing)?|service unavailable|server busy)\b/i],
  ['TRANSPORT', /\b(?<ec>econnreset|unexpected eof|unexpected end of (?:json|stream|input)|socket hang up|epipe|econnrefused|enotfound|fetch failed)\b/i],
  ['PI_AI_ERROR', /\b(?<ec>spent on reasoning|thinking exhausted|max_tokens|max output tokens|output (?:was )?truncated)\b/i],
  ['CWD_MISMATCH', /\b(?<ec>cwd_mismatch|cwd mismatch|working directory mismatch|directory mismatch)\b/i],
  ['IMAGE_OFFLOAD_REQUIRED', /\b(?<ec>image_offload_required|image offload(?: required)?|offload required|image not supported)\b/i],
  ['SESSION_BUSY', /\b(?<ec>session_busy|session (?:is )?busy|session_locked|session (?:is )?locked|locked by another|session in use)\b/i],
  ['INVALID_REQUEST', /\b(?<ec>invalid[a-z_]*)/i],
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

const TERMINAL = new Set(['streamcomplete', 'streamend', 'endofstream', 'eos', 'done', 'complete', 'completed', 'finish', 'finished', 'end', 'ended', 'result', 'turnend', 'turncomplete', 'sessionend', 'sessioncomplete', 'closed', 'exit']);
const TOOL_START = /^(?:toolcall|toolcallstart|toolcallstarted|toolstart|tooluse|functioncall|toolinvocation)$/;
const TOOL_DONE = /^(?:completed?|done|finished|ended|result|output)$/;
const FAILED = /^(?:(?:stream|session|run|turn|fatal|engine|pi)?(?:error|failed|failure|aborted)|fatal)$/;
const EDIT_TOOLS = new Set(['edit', 'write', 'multiedit', 'notebookedit', 'applypatch', 'patch', 'createfile', 'updatefile', 'editfile', 'writefile']);
const PATH_KEYS = ['archivepath', 'archive', 'zstdpath', 'sessionarchive', 'archivefile', 'eventspath', 'eventsfile', 'eventlog', 'transcriptpath', 'sessionpath', 'jsonlpath'];

/** Mutable accumulator for one `dsh --json` attempt. */
export interface DshStreamState {
  session_id?: string; archive_path?: string; events_path?: string;
  tool_call_count: number; final_answer?: string; draft_answer: string; modified_files: string[];
  usage?: TokenUsageSummary; progress_made: boolean; stream_complete: boolean; error_text?: string;
}

export function createDshStreamState(): DshStreamState {
  return { tool_call_count: 0, draft_answer: '', modified_files: [], progress_made: false, stream_complete: false };
}

/** Text from a plain scalar or from OpenAI-style content blocks. */
function textOf(value: unknown): string | undefined {
  return str(Array.isArray(value) ? value.map((block) => (isRec(block) ? pick(block, 'text') : block)).join('') : value);
}

/** Accumulates one stream line (stdout or stderr); non-JSON lines are ignored. */
export function parseDshJsonLine(state: DshStreamState, line: string): DshStreamState {
  const text = line.trim();
  let event: unknown;
  try { event = text.startsWith('{') ? JSON.parse(text) : undefined; } catch { return state; }
  if (!isRec(event)) return state;
  const nested = [pick(event, 'toolcall', 'data', 'payload')].find(isRec);
  const view: Rec = nested === undefined ? event : { ...nested, ...event };
  const type = norm(pick(view, 'type', 'event', 'kind', 'eventtype'));
  const body = textOf(pick(view, 'finalanswer', 'answer', 'finaltext', 'finalmessage', 'text', 'content', 'message', 'output'));
  const terminal = TERMINAL.has(type) || pick(view, 'streamcomplete') === true;
  const sessionId = str(pick(view, 'sessionid', 'session'));
  if (sessionId !== undefined && state.session_id === undefined) state.session_id = sessionId;
  if (sessionId !== undefined) state.progress_made = true;
  for (const key of PATH_KEYS) {
    const value = str(pick(view, key));
    if (value?.endsWith('.zstd') && state.archive_path === undefined) state.archive_path = value;
    else if (value !== undefined && state.events_path === undefined) state.events_path = value;
  }
  const reported = pick(view, 'toolcallcount');
  if (typeof reported === 'number' && reported > state.tool_call_count) state.tool_call_count = reported;
  if (TOOL_START.test(type) && !TOOL_DONE.test(norm(pick(view, 'status', 'state', 'phase')))) state.tool_call_count += 1;
  const args = pick(view, 'arguments', 'input', 'args');
  const filePath = str(pick(view, 'path', 'filepath', 'filename', 'target')) ?? (isRec(args) ? str(pick(args, 'path', 'filepath')) : undefined);
  const tool = norm(pick(view, 'toolname', 'tool'));
  const edited = EDIT_TOOLS.has(tool) || EDIT_TOOLS.has(type) || (/file|path/.test(type) && /modif|chang|edit|writ|creat|delet|sav|updat/.test(type));
  const listed = pick(view, 'modifiedfiles', 'modifiedpaths', 'changedfiles', 'editedfiles', 'writtenfiles');
  for (const file of [...(Array.isArray(listed) ? listed : []), ...(edited && filePath !== undefined ? [filePath] : [])]) {
    const path = str(file);
    if (path !== undefined && !state.modified_files.includes(path)) state.modified_files.push(path);
  }
  const failed = FAILED.test(type);
  if (body !== undefined && (terminal || pick(view, 'finalanswer', 'answer', 'finaltext', 'finalmessage') !== undefined || pick(view, 'isfinal') === true)) state.final_answer = body;
  else if (body !== undefined && !failed && !/user|tool|system/.test(`${type} ${norm(pick(view, 'role'))}`)) state.draft_answer += (state.draft_answer ? '\n' : '') + body;
  const usage = pick(view, 'usage');
  if (isRec(usage)) state.usage = usage as unknown as TokenUsageSummary;
  if (failed) state.error_text = [state.error_text, [str(pick(view, 'code')), body ?? str(pick(view, 'error', 'reason'))].filter((part): part is string => part !== undefined).join(': ')].filter(Boolean).join('\n');
  if (terminal || body !== undefined || state.tool_call_count > 0 || state.modified_files.length > 0) state.progress_made = true;
  if (terminal) state.stream_complete = true;
  return state;
}
