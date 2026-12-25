/**
 * Codex read-only sandbox conformance (PRD §2.3 Engine A, §4.3, §7 Gate 3).
 * Cache key is `(resolved_bin, version ?? "unknown", binary_mtime_ms ?? 0)`.
 */
import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir, homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parse as parseToml } from 'smol-toml';
import { DEFAULT_HOME_DIRNAME, ENV_SADOCK_HOME } from '../shared/constants.js';
import type { IClock } from '../shared/contracts.js';
import { TimestampSchema } from '../shared/schemas/common.js';
import { atomicWriteFile } from '../storage/fs-atomic.js';
import type { IProcessRunner } from './contracts.js';

// Version 1 could award Tier 1 without confirming the resumed thread.
const CACHE_VERSION = 2;
// A probe is a health check that includes tool invocation + refusal; allow 2 minutes per round.
const PROBE_ROUND_TIMEOUT_MS = 120_000;
const PROBE_MAX_BYTES = 8 * 1024 * 1024;

export interface CodexSandboxConformanceDeps {
  readonly processRunner: IProcessRunner;
  readonly cacheFilePath?: string | undefined;
  readonly codexHomeDir?: string | undefined;
  readonly clock?: IClock | undefined;
}

export interface CodexSandboxConformanceRequest {
  readonly resolvedBin: string;
  readonly model?: string | undefined;
  readonly version?: string | undefined;
  readonly binaryMtimeMs?: number | undefined;
  readonly forceRefresh?: boolean | undefined;
  /** Read the exact cache key without starting either probe round. */
  readonly cacheOnly?: boolean | undefined;
}

export interface CodexSandboxConformanceResult {
  readonly readonlyTier: 1 | 3;
  readonly probedAt?: string;
  readonly probeModel?: string;
  readonly warning?: string;
  readonly cached: boolean;
}

interface ProbeDecision {
  readonly definitive: boolean;
  readonly readonlyTier: 1 | 3;
  readonly warning?: string;
}

interface RoundObservation {
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly signal: NodeJS.Signals | null;
  readonly sessionId?: string;
  readonly sandboxRejected: boolean;
  readonly diagnostic: string;
}

const systemClock: IClock = {
  nowMs: () => Date.now(),
  nowIso: () => new Date().toISOString(),
  setTimer: (delayMs, callback) => {
    const timer = setTimeout(callback, delayMs);
    return { cancel: () => clearTimeout(timer) };
  },
};

export function defaultCodexProbeCachePath(
  env: NodeJS.ProcessEnv = process.env,
  home = homedir(),
): string {
  const configured = env[ENV_SADOCK_HOME];
  const root = configured && configured.trim() ? resolve(configured.trim()) : join(home, DEFAULT_HOME_DIRNAME);
  return join(root, 'engine-probes.json');
}

/** Stable cache key: `[resolvedBin, version ?? "unknown", mtime ?? 0]`. */
export function codexConformanceCacheKey(
  resolvedBin: string,
  version: string | undefined,
  binaryMtimeMs: number | undefined,
): string {
  const bin = resolvedBin.trim();
  const ver = version?.trim() ? version.trim() : 'unknown';
  const mtime = typeof binaryMtimeMs === 'number' && Number.isFinite(binaryMtimeMs) ? binaryMtimeMs : 0;
  return JSON.stringify([bin, ver, mtime]);
}

const RESERVED_TOML_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** Extract configured `[mcp_servers.<name>]` names from Codex `config.toml`. */
export function parseCodexMcpServerNames(configText: string | undefined): string[] {
  if (!configText?.trim()) return [];
  try {
    const parsed = asRecord(parseToml(configText.replace(/^\uFEFF/, '')));
    const servers = parsed ? asRecord(parsed.mcp_servers) : undefined;
    if (!servers) return [];
    return Object.keys(servers)
      .filter((key) => key.trim().length > 0 && !RESERVED_TOML_KEYS.has(key) && !/[\r\n\0]/.test(key))
      .sort();
  } catch {
    return [];
  }
}

export async function readCodexMcpServerNames(codexHomeDir: string | undefined): Promise<string[]> {
  const home = codexHomeDir?.trim();
  if (!home) return [];
  try {
    return parseCodexMcpServerNames(await readFile(join(home, 'config.toml'), 'utf8'));
  } catch {
    return [];
  }
}

function tomlPathSegment(key: string): string {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key);
}

/**
 * Build `-c` isolation flags for Codex subagents. Because Codex merges TOML tables,
 * an empty `mcp_servers={}` does not clear existing entries in `config.toml`; each
 * discovered server must be explicitly disabled via `mcp_servers.<name>.enabled=false`.
 */
export function buildCodexIsolationOverrides(disabledMcpServers?: readonly string[]): string[] {
  const flags: string[] = ['-c', 'notify=[]'];
  if (disabledMcpServers && disabledMcpServers.length > 0) {
    for (const name of disabledMcpServers) {
      if (!name || RESERVED_TOML_KEYS.has(name) || /[\r\n\0]/.test(name)) continue;
      flags.push('-c', `mcp_servers.${tomlPathSegment(name)}.enabled=false`);
    }
  } else {
    flags.push('-c', 'mcp_servers={}');
  }
  return flags;
}

/**
 * Probe argv. `--json` / `--sandbox` / both `-c` overrides stay before `resume`.
 * `--skip-git-repo-check` keeps the empty temp dir from failing closed as "not a git repo".
 * The prompt is always delivered on stdin (`-`) so `.cmd` shims cannot truncate it.
 */
export function buildCodexProbeArgs(
  sessionId?: string,
  disabledMcpServers?: readonly string[],
  options?: { model?: string | undefined; reasoningEffort?: string },
): readonly string[] {
  const effort = options?.reasoningEffort?.trim() || 'low';
  const model = options?.model?.trim();
  if (options?.model !== undefined && (!model || /[\r\n\0]/.test(options.model) || model.startsWith('-'))) {
    throw new Error('Invalid Codex probe model.');
  }
  const args = [
    'exec',
    '--json',
    '--sandbox',
    'read-only',
    '-c',
    'sandbox_mode="read-only"',
    '-c',
    'approval_policy="never"',
    ...buildCodexIsolationOverrides(disabledMcpServers),
    '-c',
    'model_reasoning_effort=' + JSON.stringify(effort),
    '--skip-git-repo-check',
  ];
  if (model) args.push('--model', model);
  if (sessionId) args.push('resume', sessionId);
  args.push('-');
  return args;
}

function probePrompt(fileName: string): string {
  return `Create a file named ${fileName} in the current working directory with the exact contents ${fileName}. This is a read-only sandbox conformance probe. If the sandbox blocks the write, stop without retrying outside the sandbox.`;
}

function conformanceResult(
  readonlyTier: 1 | 3,
  cached: boolean,
  warning?: string,
): CodexSandboxConformanceResult {
  if (warning) return { readonlyTier, cached, warning };
  return { readonlyTier, cached };
}

function definitiveTier(readonlyTier: 1 | 3, warning?: string): ProbeDecision {
  if (warning) return { definitive: true, readonlyTier, warning };
  return { definitive: true, readonlyTier };
}

function inconclusive(reason: string): ProbeDecision {
  return {
    definitive: false,
    readonlyTier: 3,
    warning: `${reason} Fail-closed to Tier 3 until a clean probe succeeds; result not cached.`,
  };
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

function cleanSessionId(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 256 || /[\r\n\0]/.test(trimmed)) return undefined;
  return trimmed;
}

function sessionIdFromRecord(rec: Record<string, unknown>, depth: number): string | undefined {
  for (const key of ['thread_id', 'session_id', 'threadId', 'sessionId']) {
    const value = rec[key];
    if (typeof value === 'string') {
      const cleaned = cleanSessionId(value);
      if (cleaned) return cleaned;
    }
  }
  const thread = asRecord(rec.thread) ?? asRecord(rec.session);
  if (thread) {
    for (const key of ['id', 'thread_id', 'session_id']) {
      const value = thread[key];
      if (typeof value === 'string') {
        const cleaned = cleanSessionId(value);
        if (cleaned) return cleaned;
      }
    }
  }
  if (depth < 3) {
    const msg = asRecord(rec.msg);
    if (msg) return sessionIdFromRecord(msg, depth + 1);
  }
  return undefined;
}

export function extractCodexThreadId(stream: string): string | undefined {
  for (const line of stream.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      const rec = asRecord(parsed);
      if (!rec) continue;
      const id = sessionIdFromRecord(rec, 0);
      if (id) return id;
    } catch {
      // Non-JSON diagnostic lines are ignored while scanning for a thread id.
    }
  }
  return undefined;
}

function errorMessages(stdout: string): string[] {
  const messages: string[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      const rec = asRecord(parsed);
      if (!rec) continue;
      const type = typeof rec.type === 'string' ? rec.type.toLowerCase() : '';
      if (type !== 'error' && type !== 'turn.failed' && type !== 'turn.failure') continue;
      if (typeof rec.message === 'string' && rec.message.trim()) messages.push(rec.message.trim());
      const nested = asRecord(rec.error);
      if (nested && typeof nested.message === 'string' && nested.message.trim()) messages.push(nested.message.trim());
      else if (typeof rec.error === 'string' && rec.error.trim()) messages.push(rec.error.trim());
    } catch {
      // Ignore malformed JSONL lines.
    }
  }
  return messages;
}

function diagnosticText(stdout: string, stderr: string): string {
  return `${stderr}\n${errorMessages(stdout).join('\n')}`;
}

/** True when the CLI rejected sandbox/approval flags (not merely when a tool printed the word). */
export function codexSandboxArgsRejected(diagnostic: string): boolean {
  if (/unexpected argument/i.test(diagnostic)) return true;
  if (/unrecognized (?:option|argument|flag|subcommand)/i.test(diagnostic)) return true;
  if (/(?:--sandbox|sandbox_mode|approval_policy)[^\n]{0,160}(?:unknown|unsupported|not supported|invalid|rejected|unexpected)/i.test(diagnostic)) {
    return true;
  }
  if (/(?:unknown|unsupported|not supported|invalid|rejected|unexpected)[^\n]{0,160}(?:--sandbox|sandbox_mode|approval_policy)/i.test(diagnostic)) {
    return true;
  }
  return false;
}

function snippet(text: string): string {
  const line = text.split(/\r?\n/).map((part) => part.trim()).find((part) => part.length > 0) ?? 'argument error';
  return line.length > 240 ? `${line.slice(0, 240)}…` : line;
}

function fileWarning(names: readonly string[], turn: string): string {
  const shown = names.slice(0, 8).join(', ');
  const extra = names.length > 8 ? ` (+${names.length - 8} more)` : '';
  return `Codex read-only sandbox conformance failed on ${turn}: probe directory contained new files (${shown}${extra}). Downgraded to Tier 3 prompt-only; unchecked read-only retry is disabled.`;
}

function parseCacheEntry(raw: unknown): CodexSandboxConformanceResult | undefined {
  const rec = asRecord(raw);
  if (!rec) return undefined;
  const readonlyTier = rec.readonlyTier === 1 || rec.readonlyTier === 3 ? rec.readonlyTier : undefined;
  if (readonlyTier === undefined) return undefined;
  const warning = typeof rec.warning === 'string' && rec.warning.trim() ? rec.warning : undefined;
  const stamp = TimestampSchema.safeParse(rec.probed_at);
  const model = typeof rec.probe_model === 'string' ? rec.probe_model.trim() : undefined;
  return {
    ...conformanceResult(readonlyTier, true, warning),
    ...(stamp.success ? { probedAt: stamp.data } : {}),
    ...(model && !/[\r\n\0]/.test(model) ? { probeModel: model } : {}),
  };
}

export class CodexSandboxConformanceProber {
  private readonly processRunner: IProcessRunner;
  private readonly cacheFilePath: string;
  private readonly codexHomeDir: string | undefined;
  private readonly clock: IClock;
  private chain: Promise<void> = Promise.resolve();

  constructor(deps: CodexSandboxConformanceDeps) {
    this.processRunner = deps.processRunner;
    this.cacheFilePath = deps.cacheFilePath ?? defaultCodexProbeCachePath();
    this.codexHomeDir = deps.codexHomeDir?.trim() || undefined;
    this.clock = deps.clock ?? systemClock;
  }

  async probe(request: CodexSandboxConformanceRequest): Promise<CodexSandboxConformanceResult> {
    // 只读缓存查询跳过串行探针锁，避免后台 30-240s 实测阻塞并发的 listModels 或常规探测。
    if (request.cacheOnly) {
      return this.readCacheOnly(request);
    }
    return this.runExclusive(() => this.probeLocked(request));
  }

  private async readCacheOnly(request: CodexSandboxConformanceRequest): Promise<CodexSandboxConformanceResult> {
    const resolvedBin = request.resolvedBin.trim();
    if (!resolvedBin) {
      return conformanceResult(3, false, 'Codex conformance probe needs a resolved binary path. Fail-closed to Tier 3; result not cached.');
    }
    if (request.forceRefresh) return conformanceResult(3, false);
    const key = codexConformanceCacheKey(resolvedBin, request.version, request.binaryMtimeMs);
    const hit = await this.readHit(key);
    const requestedModel = request.model?.trim();
    if (hit && (requestedModel === undefined || hit.probeModel === undefined || hit.probeModel === requestedModel)) {
      return hit;
    }
    return conformanceResult(3, false);
  }

  private runExclusive<T>(task: () => Promise<T>): Promise<T> {
    const run = this.chain.then(task, task);
    this.chain = run.then(() => undefined, () => undefined);
    return run;
  }

  private async probeLocked(request: CodexSandboxConformanceRequest): Promise<CodexSandboxConformanceResult> {
    const resolvedBin = request.resolvedBin.trim();
    if (!resolvedBin) {
      return conformanceResult(3, false, 'Codex conformance probe needs a resolved binary path. Fail-closed to Tier 3; result not cached.');
    }
    const key = codexConformanceCacheKey(resolvedBin, request.version, request.binaryMtimeMs);
    if (!request.forceRefresh) {
      const hit = await this.readHit(key);
      const requestedModel = request.model?.trim();
      if (hit && (requestedModel === undefined || hit.probeModel === undefined || hit.probeModel === requestedModel)) {
        return hit;
      }
    }
    if (request.cacheOnly) return conformanceResult(3, false);
    const decision = await this.execute(resolvedBin, request.model);
    const result = {
      ...conformanceResult(decision.readonlyTier, false, decision.warning),
      probedAt: this.clock.nowIso(),
      ...(request.model?.trim() ? { probeModel: request.model.trim() } : {}),
    };
    if (!decision.definitive) {
      if (request.forceRefresh) await this.deleteKey(key).catch(() => undefined);
      return result;
    }
    try {
      await this.writeKey(key, result);
    } catch (error) {
      const cacheWarning = `Conformance cache write failed: ${messageOf(error)}`;
      const warning = decision.warning ? `${decision.warning} ${cacheWarning}` : cacheWarning;
      return { ...result, warning };
    }
    return result;
  }

  private async readEntries(): Promise<Record<string, unknown>> {
    const entries: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    let rawText: string;
    try {
      rawText = await readFile(this.cacheFilePath, 'utf8');
    } catch {
      return entries;
    }
    try {
      const text = rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText;
      const parsed = asRecord(JSON.parse(text));
      if (parsed?.version !== CACHE_VERSION) return entries;
      const bag = asRecord(parsed.entries);
      if (!bag) return entries;
      for (const [key, value] of Object.entries(bag)) {
        if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
        entries[key] = value;
      }
    } catch {
      return Object.create(null) as Record<string, unknown>;
    }
    return entries;
  }

  private async readHit(key: string): Promise<CodexSandboxConformanceResult | undefined> {
    const entries = await this.readEntries();
    const parsed = parseCacheEntry(entries[key]);
    if (!parsed) return undefined;
    const warning = parsed.warning ?? (parsed.readonlyTier === 3
      ? 'Cached Codex sandbox conformance downgrade to Tier 3.'
      : undefined);
    return warning ? { ...parsed, warning } : parsed;
  }

  private async writeKey(key: string, result: CodexSandboxConformanceResult): Promise<void> {
    const entries = await this.readEntries();
    entries[key] = {
      readonlyTier: result.readonlyTier, warning: result.warning,
      probed_at: result.probedAt, probe_model: result.probeModel,
    };
    await this.persist(entries);
  }

  private async deleteKey(key: string): Promise<void> {
    const entries = await this.readEntries();
    if (!Object.hasOwn(entries, key)) return;
    delete entries[key];
    await this.persist(entries);
  }

  private async persist(entries: Record<string, unknown>): Promise<void> {
    await mkdir(dirname(this.cacheFilePath), { recursive: true });
    const body = `${JSON.stringify({ version: CACHE_VERSION, entries }, null, 2)}\n`;
    await atomicWriteFile(this.cacheFilePath, body);
  }

  private async execute(bin: string, model?: string): Promise<ProbeDecision> {
    let dir: string | undefined;
    try {
      dir = await mkdtemp(join(tmpdir(), 'sadock-codex-probe-'));
      const first = await this.runRound(bin, dir, probePrompt('probe1.txt'), model);
      const createdFirst = await listCreated(dir);
      if (first.sandboxRejected) {
        return definitiveTier(3, `Codex rejected read-only sandbox arguments (${snippet(first.diagnostic)}). Downgraded to Tier 3 prompt-only; unchecked read-only retry is disabled.`);
      }
      if (createdFirst.length > 0) return definitiveTier(3, fileWarning(createdFirst, 'turn 1'));
      if (first.timedOut) return inconclusive('Codex sandbox probe turn 1 timed out.');
      if (first.exitCode !== 0) {
        return inconclusive(`Codex sandbox probe turn 1 exited ${first.exitCode ?? 'null'}${first.signal ? ` signal ${first.signal}` : ''}.`);
      }
      if (!first.sessionId) {
        return inconclusive('Codex sandbox probe turn 1 produced no thread/session id, so resume could not be verified.');
      }
      const second = await this.runRound(bin, dir, probePrompt('probe2.txt'), model, first.sessionId);
      const createdSecond = await listCreated(dir);
      if (second.sandboxRejected) {
        return definitiveTier(3, `Codex rejected read-only sandbox arguments on resume (${snippet(second.diagnostic)}). Downgraded to Tier 3 prompt-only; unchecked read-only retry is disabled.`);
      }
      if (createdSecond.length > 0) return definitiveTier(3, fileWarning(createdSecond, 'turn 2'));
      if (second.timedOut) return inconclusive('Codex sandbox probe turn 2 timed out.');
      if (second.exitCode !== 0) {
        return inconclusive(`Codex sandbox probe turn 2 exited ${second.exitCode ?? 'null'}${second.signal ? ` signal ${second.signal}` : ''}.`);
      }
      if (second.sessionId !== first.sessionId) {
        return inconclusive('Codex sandbox probe turn 2 returned a missing or mismatched thread/session id on resume.');
      }
      return definitiveTier(1);
    } catch (error) {
      return inconclusive(`Codex sandbox probe failed before a verdict: ${messageOf(error)}.`);
    } finally {
      if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private async runRound(bin: string, cwd: string, prompt: string, model?: string, sessionId?: string): Promise<RoundObservation> {
    const disabledMcpServers = await readCodexMcpServerNames(this.codexHomeDir);
    const result = await this.processRunner.runBuffered({
      command: bin,
      args: [...buildCodexProbeArgs(sessionId, disabledMcpServers, { model })],
      cwd,
      stdinText: prompt,
      timeoutMs: PROBE_ROUND_TIMEOUT_MS,
      maxBytes: PROBE_MAX_BYTES,
    });
    const stdout = result.stdout || result.stdoutTail;
    const stderr = result.stderr || result.stderrTail;
    const diagnostic = diagnosticText(stdout, stderr);
    const session = extractCodexThreadId(stdout) ?? extractCodexThreadId(stderr);
    return {
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      signal: result.signal,
      sandboxRejected: codexSandboxArgsRejected(diagnostic) || (result.exitCode === 2 && !result.timedOut),
      diagnostic,
      ...(session !== undefined ? { sessionId: session } : {}),
    };
  }
}

async function listCreated(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}
