import { randomUUID } from 'node:crypto';
import { lstat, readFile, readdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Document, isMap, isScalar, isSeq, parseDocument, YAMLSeq, type YAMLMap } from 'yaml';
import type { EngineAttemptContext, EngineAttemptOutcome, EngineModelCatalog, IEngineDriver, RunningAttemptHandle } from '../shared/contracts.js';
import { createSadockError, type SadockErrorCode } from '../shared/errors.js';
import type { EngineProbeInfo, SideEffectEvidence } from '../shared/index.js';
import type { IBinaryDiscovery, IProcessRunner, IZstdArchiveVerifier, ManagedProcessExit, ManagedProcessHandle } from './contracts.js';
import { classifyDshError, createDshStreamState, isCrossPlatformAbsolutePath, isValidDshSessionId, normalizeModifiedPath, parseDshDumpConfig, parseDshJsonLine, type DshStreamState } from './dsh-protocol.js';

const ARCHIVE_NAME = 'session.v4.jsonl.zstd';
type ProbeOptions = Parameters<IEngineDriver['probe']>[0];
interface Failure { code: SadockErrorCode; message: string; engine_code?: string; overload_exhausted_reason?: string }

/** Pure argv builder. The prompt deliberately travels over stdin, so it never appears in argv. */
export function buildDshHeadlessArgs(
  ctx: Pick<EngineAttemptContext, 'permissionMode' | 'provider' | 'model' | 'reasoningEffort' | 'sessionId'>,
  patchPath?: string | undefined,
): string[] {
  const permissionModes = ['read-only', 'workspace-write', 'danger-full-access'];
  if (!permissionModes.includes(ctx.permissionMode)) {
    throw createSadockError('INVALID_ARGUMENT', 'refusing to pass an invalid --permission-mode value');
  }
  const args = ['--profile', 'headless'];
  const add = (flag: string, value: string | undefined): void => {
    if (value === undefined || value.length === 0) return;
    if (value.trimStart().startsWith('-')) throw createSadockError('INVALID_ARGUMENT', `refusing to pass a ${flag} value that starts with '-'`);
    args.push(flag, value);
  };
  if (ctx.sessionId !== undefined && !isValidDshSessionId(ctx.sessionId)) {
    throw createSadockError('INVALID_ARGUMENT', 'refusing to pass an invalid --session-id value');
  }
  // DSH consumes ordered profile overlays before handing off app-specific argv.
  add('--patch', patchPath);
  args.push('--json', '--permission-mode', ctx.permissionMode, '--approval-policy', 'never');
  add('--session-id', ctx.sessionId);
  args.push('-');
  return args;
}

export class DshHeadlessDriver implements IEngineDriver {
  public readonly engine = 'dsh' as const;
  private dumpConfigYaml: string | undefined;
  private dumpConfigPromise: Promise<string | undefined> | undefined;

  public constructor(
    private readonly binaryDiscovery: IBinaryDiscovery,
    private readonly processRunner: IProcessRunner,
    private readonly zstdVerifier: IZstdArchiveVerifier,
    private readonly dshHomeDir?: string,
  ) {}

  public async probe(options?: ProbeOptions): Promise<EngineProbeInfo> {
    const info = await this.binaryDiscovery.discover('dsh', { forceRefresh: options?.forceRefresh, binOverride: options?.binOverride });
    return {
      engine: 'dsh', available: info.available, source: info.source, readonly_tier: info.readonly_tier,
      ...(info.version !== undefined ? { version: info.version } : {}),
      ...(info.resolved_bin !== undefined ? { resolved_bin: info.resolved_bin } : {}),
      ...(info.error !== undefined ? { error: info.error } : {}),
    };
  }

  public async listModels(options?: ProbeOptions): Promise<EngineModelCatalog> {
    const binary = binaryPathOf(await this.binaryDiscovery.discover('dsh', { forceRefresh: options?.forceRefresh, binOverride: options?.binOverride }));
    if (binary === undefined) throw createSadockError('ENGINE_UNAVAILABLE', 'dsh binary path was not discovered');
    const dump = await this.processRunner.runBuffered({
      command: binary, args: ['--profile', 'headless', '--dump-config'], cwd: process.cwd(), timeoutMs: 30_000, maxBytes: 1_048_576,
    });
    if (dump.exitCode !== 0) throw createSadockError('ENGINE_UNAVAILABLE', `dsh --dump-config exited with code ${dump.exitCode}: ${dump.stderrTail.trim()}`);
    const yamlText = dump.stdout.trim().length > 0 ? dump.stdout : dump.stderr;
    this.dumpConfigYaml = yamlText;
    if (this.dshHomeDir === undefined || this.dshHomeDir.length === 0) return parseDshDumpConfig(yamlText);
    const desktopPatch = await readFile(join(this.dshHomeDir, 'profiles', 'desktop', 'cordis.patch.yml'), 'utf8').catch(() => undefined);
    return parseDshDumpConfig(yamlText, desktopPatch);
  }

  public async spawnAttempt(ctx: EngineAttemptContext): Promise<RunningAttemptHandle> {
    const binary = binaryPathOf(await this.binaryDiscovery.discover('dsh', { binOverride: ctx.engineBinOverride })) ?? ctx.engineBinOverride;
    if (binary === undefined) throw createSadockError('ENGINE_UNAVAILABLE', 'dsh binary path was not discovered');
    const state = createDshStreamState();
    if (isCrossPlatformAbsolutePath(ctx.cwd)) state.cwd = ctx.cwd;
    const patchPath = await this.writeAttemptPatch(binary, ctx);
    const onLine = (stream: 'stdout' | 'stderr', line: string, truncated?: boolean): void => {
      parseDshJsonLine(state, line, truncated);
      if (!ctx.onLog) return;
      try { ctx.onLog({ ts: new Date().toISOString(), stream, text: line }); } catch { /* Logging cannot change attempt results. */ }
    };
    let handle: ManagedProcessHandle;
    try {
      handle = await this.processRunner.spawn({
        command: binary, args: buildDshHeadlessArgs(ctx, patchPath), cwd: ctx.cwd, env: { ...ctx.env },
        stdinText: ctx.prompt, logPaths: ctx.logPaths, timeoutMs: ctx.timeoutMs,
        onStdoutLine: (line, truncated) => onLine('stdout', line, truncated),
        onStderrLine: (line, truncated) => onLine('stderr', line, truncated),
      });
    } catch (err) {
      await removeFile(patchPath);
      throw err;
    }
    // From here on settle() owns the patch file and removes it in its finally block.
    return {
      fingerprint: handle.fingerprint,
      logPaths: ctx.logPaths,
      result: handle.exit.then((exit) => this.settle(state, patchPath, exit)),
      stop: (reason) => handle.stop(reason),
    };
  }

  /** Runs strictly after the process exit settles: archive lookup and verification never happen before this point. */
  private async settle(state: DshStreamState, patchPath: string | undefined, exit: ManagedProcessExit): Promise<EngineAttemptOutcome> {
    try {
      const archivePath = await locateArchive(state, this.dshHomeDir);
      const archive = archivePath === undefined ? undefined : await this.zstdVerifier.verifyFile(archivePath).catch(() => undefined);
      const archiveSessionMatches =
        state.session_id === undefined ||
        archive?.session_id === undefined ||
        archive.session_id === state.session_id;
      const verified = archive?.verified === true && archiveSessionMatches;
      const answer = state.final_answer ?? (verified ? archive?.final_answer : undefined) ?? (state.draft_answer.trim() || undefined);
      const raw = [state.error_text, exit.stderrTail].filter(Boolean).join('\n') || exit.stdoutTail;
      const normalizeFile = (p: string): string => normalizeModifiedPath(p, state.cwd) ?? p;
      const modified = [...new Set([...state.modified_files, ...(verified ? archive?.modified_files ?? [] : [])].map(normalizeFile))];
      const liveEvidenceExceedsArchive =
        state.tool_call_count > (archive?.tool_call_count ?? 0) || state.modified_files.length > 0;
      const evidence: SideEffectEvidence = state.protocol_truncated || liveEvidenceExceedsArchive
        ? { kind: 'none', tool_call_count: Math.max(state.tool_call_count, archive?.tool_call_count ?? 0), stream_complete: false }
        : archive !== undefined && !verified
        ? { kind: 'none', tool_call_count: Math.max(state.tool_call_count, archive.tool_call_count), stream_complete: false }
        : archive !== undefined && verified
          ? archive.side_effect_evidence
          : streamEvidence(state);
      let failure: Failure | undefined;
      if (exit.stoppedByCaller) failure = { code: 'CANCELLED', message: 'attempt stopped by caller' };
      else if (exit.timedOut) failure = { message: raw.slice(-500) || 'dsh attempt timed out', ...classifyDshError(raw, exit.exitCode, true) };
      else if (state.error_code !== undefined || (state.final_reason !== 'completed' && (state.error_text !== undefined || state.final_reason !== undefined))) {
        failure = { message: raw.slice(-500) || state.error_text || `dsh turn ended: ${state.final_reason}`, ...classifyDshError(raw || state.error_text || state.final_reason!, exit.exitCode === 0 ? 1 : exit.exitCode, false) };
        if (state.error_code !== undefined) failure.engine_code = state.error_code;
      }
      else if (exit.exitCode !== 0) failure = { message: raw.slice(-500) || 'dsh exited unsuccessfully', ...classifyDshError(raw, exit.exitCode, false) };
      else if (archive !== undefined && !verified) failure = { code: 'SERVER', message: `session archive verification failed: ${!archiveSessionMatches ? 'session_id_mismatch' : archive.reason ?? 'unknown reason'}` };
      else if (!state.stream_complete && !verified && answer === undefined) failure = { code: 'EMPTY_RESPONSE', message: 'dsh exited without a final answer or a stream termination event' };
      return {
        ok: failure === undefined,
        modified_files: modified,
        progress_made: state.progress_made || modified.length > 0 || (archive?.tool_call_count ?? 0) > 0,
        side_effect_evidence: evidence,
        session_id: state.session_id,
        final_answer: answer,
        usage: archive?.usage ?? state.usage,
        error_code: failure?.code,
        error_message: failure?.message,
        engine_code: failure?.engine_code,
        overload_exhausted_reason: failure?.overload_exhausted_reason,
      };
    } finally {
      await removeFile(patchPath);
    }
  }

  private async writeAttemptPatch(binary: string, ctx: EngineAttemptContext): Promise<string> {
    if (this.dumpConfigYaml === undefined) {
      if (this.dumpConfigPromise === undefined) {
        this.dumpConfigPromise = this.readDumpConfigQuickly(binary).finally(() => { this.dumpConfigPromise = undefined; });
      }
      const latestDump = await this.dumpConfigPromise;
      if (this.dumpConfigYaml === undefined) this.dumpConfigYaml = latestDump;
    }
    return writeAttemptPatchFile(this.dumpConfigYaml, ctx);
  }

  private async readDumpConfigQuickly(binary: string): Promise<string | undefined> {
    try {
      const dump = await this.processRunner.runBuffered({
        command: binary, args: ['--profile', 'headless', '--dump-config'], cwd: process.cwd(),
        timeoutMs: 5_000, maxBytes: 1_048_576,
      });
      if (dump.exitCode !== 0) return undefined;
      return dump.stdout.trim().length > 0 ? dump.stdout : dump.stderr;
    } catch {
      return undefined;
    }
  }
}

/** Stream-derived evidence, used when no verified archive backs the attempt; `positive` means the stream terminated normally. */
function streamEvidence(state: DshStreamState): SideEffectEvidence {
  const kind = !state.turn_started && !state.progress_made && state.tool_call_count === 0
    ? 'rejected_before_turn'
    : state.stream_complete && state.tool_call_count === 0
      ? 'stream_terminated'
      : 'none';
  return { kind, tool_call_count: state.tool_call_count, stream_complete: state.stream_complete };
}

async function locateArchive(state: DshStreamState, homeDir: string | undefined): Promise<string | undefined> {
  const events = state.events_path;
  const sid = state.session_id;
  const directCandidates = [state.archive_path, ...(events === undefined ? [] : [join(dirname(events), ARCHIVE_NAME), join(events, ARCHIVE_NAME)])];
  const directArchive = async (): Promise<string | undefined> => {
    for (const candidate of directCandidates) {
      if (candidate === undefined) continue;
      const info = await lstat(candidate).catch(() => undefined);
      if (info?.isFile() && !info.isSymbolicLink()) return candidate;
    }
    return undefined;
  };
  if (homeDir === undefined || !isValidDshSessionId(sid)) return directArchive();

  const sessions = join(homeDir, 'sessions');
  const rootInfo = await lstat(sessions).catch(() => undefined);
  if (!rootInfo) return directArchive();
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) return undefined;
  const matches: string[] = [];
  try {
    for (const outer of await readdir(sessions, { withFileTypes: true })) {
      if (!outer.isDirectory() || outer.isSymbolicLink()) continue;
      const first = join(sessions, outer.name);
      for (const session of await readdir(first, { withFileTypes: true })) {
        if (!session.isDirectory() || session.isSymbolicLink() || !isValidDshSessionId(session.name) || session.name !== sid) continue;
        const archive = join(first, session.name, ARCHIVE_NAME);
        const info = await lstat(archive).catch(() => undefined);
        if (info?.isFile() && !info.isSymbolicLink()) matches.push(archive);
      }
      // Older DSH versions placed sessions directly under sessions/<sid>.
      if (isValidDshSessionId(outer.name) && outer.name === sid) {
        const archive = join(first, ARCHIVE_NAME);
        const info = await lstat(archive).catch(() => undefined);
        if (info?.isFile() && !info.isSymbolicLink()) matches.push(archive);
      }
    }
  } catch {
    return undefined;
  }
  if (matches.length > 1) return undefined;
  return matches[0] ?? directArchive();
}

function yamlTags() {
  return [{ tag: 'tag:yaml.org,2002:js', resolve: (source: string) => source }];
}

function matchesTargetModel(candidateId: unknown, model: string, providerKey?: string): boolean {
  if (typeof candidateId !== 'string' || candidateId.trim().length === 0) return false;
  const id = candidateId.trim();
  if (id === model) return true;
  if (providerKey !== undefined && providerKey.length > 0) {
    if (`${providerKey}/${id}` === model || id === `${providerKey}/${model}`) return true;
  }
  return false;
}

function ensureMistralSupportsStoreDisabled(
  doc: Document,
  modelsNode: unknown,
  model: string,
  providerKey?: string,
): boolean {
  let changed = false;
  const patchEntry = (entry: YAMLMap): void => {
    const compatNode = entry.get('compat', true);
    if (compatNode === undefined || (isScalar(compatNode) && compatNode.value == null)) {
      entry.set('compat', doc.createNode({ supportsStore: false }));
      changed = true;
    } else if (isMap(compatNode) && compatNode.get('supportsStore') === undefined) {
      compatNode.set('supportsStore', false);
      changed = true;
    }
  };

  if (isSeq(modelsNode)) {
    for (const item of modelsNode.items) {
      if (!isMap(item)) continue;
      const entryId = item.get('id') ?? item.get('model');
      if (matchesTargetModel(entryId, model, providerKey)) patchEntry(item);
    }
  } else if (isMap(modelsNode)) {
    for (const pair of modelsNode.items) {
      if (!isScalar(pair.key) || !isMap(pair.value)) continue;
      const keyId = typeof pair.key.value === 'string' ? pair.key.value : undefined;
      const valId = pair.value.get('id') ?? pair.value.get('model') ?? keyId;
      if (matchesTargetModel(keyId, model, providerKey) || matchesTargetModel(valId, model, providerKey)) {
        patchEntry(pair.value);
      }
    }
  }
  return changed;
}

function effectiveLlmPiAiPlugin(
  yamlText: string | undefined,
  ctx: Pick<EngineAttemptContext, 'streamIdleTimeoutMs' | 'provider' | 'model'>,
): YAMLMap | undefined {
  const streamIdleTimeoutMs = ctx.streamIdleTimeoutMs;
  const hasIdleOverride =
    streamIdleTimeoutMs !== undefined && Number.isFinite(streamIdleTimeoutMs) && streamIdleTimeoutMs > 0;
  const fullTarget = ctx.provider ? `${ctx.provider}/${ctx.model}` : ctx.model;
  const needsMistralStoreGuard = /(?:^|\/)mistral\//i.test(ctx.model) || /(?:^|\/)mistral\//i.test(fullTarget);
  if (yamlText === undefined || (!hasIdleOverride && !needsMistralStoreGuard)) return undefined;

  let doc: Document;
  try { doc = parseDocument(yamlText, { version: '1.2', keepSourceTokens: true, customTags: yamlTags() }); }
  catch { return undefined; }
  if (doc.errors.length !== 0 || !isSeq(doc.contents)) return undefined;
  let targetPlugin: YAMLMap | undefined;
  for (const item of doc.contents.items) {
    if (!isMap(item)) continue;
    const id = item.get('id', true);
    if (!isScalar(id) || (id.value as unknown) !== 'llm-pi-ai') continue;
    const config = item.get('config', true);
    if (isMap(config)) { targetPlugin = item; break; }
  }
  if (targetPlugin === undefined) return undefined;

  const originalConfig = targetPlugin.get('config', true);
  if (!isMap(originalConfig)) return undefined;
  const sourceConfig = originalConfig.clone();
  if (!isMap(sourceConfig)) return undefined;

  let mutated = false;
  if (hasIdleOverride) {
    if (ctx.provider === undefined) {
      if (sourceConfig.get('streamIdleTimeoutMs') !== streamIdleTimeoutMs) {
        sourceConfig.set('streamIdleTimeoutMs', streamIdleTimeoutMs);
        mutated = true;
      }
    } else {
      const providersNode = sourceConfig.get('providers', true);
      if (isMap(providersNode)) {
        const providerConfig = providersNode.get(ctx.provider, true);
        if (isMap(providerConfig) && providerConfig.get('streamIdleTimeoutMs') !== streamIdleTimeoutMs) {
          providerConfig.set('streamIdleTimeoutMs', streamIdleTimeoutMs);
          mutated = true;
        }
      }
    }
  }

  if (needsMistralStoreGuard) {
    const providersNode = sourceConfig.get('providers', true);
    if (isMap(providersNode)) {
      if (ctx.provider !== undefined) {
        const providerConfig = providersNode.get(ctx.provider, true);
        if (isMap(providerConfig)) {
          if (ensureMistralSupportsStoreDisabled(doc, providerConfig.get('models', true), ctx.model, ctx.provider)) {
            mutated = true;
          }
        }
      } else {
        for (const pair of providersNode.items) {
          if (!isScalar(pair.key) || typeof pair.key.value !== 'string' || !isMap(pair.value)) continue;
          if (ensureMistralSupportsStoreDisabled(doc, pair.value.get('models', true), ctx.model, pair.key.value)) {
            mutated = true;
          }
        }
      }
    }
    if (ensureMistralSupportsStoreDisabled(doc, sourceConfig.get('models', true), ctx.model, ctx.provider)) {
      mutated = true;
    }
  }

  if (!mutated) return undefined;

  const pluginCopy = targetPlugin.clone();
  if (!isMap(pluginCopy)) return undefined;
  pluginCopy.set('config', sourceConfig);
  return pluginCopy;
}

async function writeAttemptPatchFile(yamlText: string | undefined, ctx: EngineAttemptContext): Promise<string> {
  const doc = new Document(undefined, { version: '1.2', keepSourceTokens: true, customTags: yamlTags() });
  const sequence = new YAMLSeq(doc.schema);
  const config: Record<string, string> = {};
  for (const [flag, value] of [
    ['--provider', ctx.provider], ['--model', ctx.model], ['--reasoning-effort', ctx.reasoningEffort],
  ] as const) {
    if (value === undefined || value.length === 0) continue;
    if (value.trimStart().startsWith('-')) throw createSadockError('INVALID_ARGUMENT', `refusing to write a ${flag} value that starts with '-'`);
    config[{ '--provider': 'provider', '--model': 'model', '--reasoning-effort': 'reasoningEffort' }[flag]] = value;
  }
  if (Object.keys(config).length > 0) sequence.add(doc.createNode({ id: 'agent-default-model', config }));
  const llmPlugin = effectiveLlmPiAiPlugin(yamlText, ctx);
  if (llmPlugin !== undefined) sequence.add(llmPlugin);
  for (const id of ['tool-subagent', 'tool-subagent-fork', 'tool-subagent-control', 'tool-workflow', 'user-questions']) {
    sequence.add(doc.createNode({ id, disabled: true }));
  }
  doc.contents = sequence;
  const patchText = doc.toString({ lineWidth: 0 });
  const patchPath = join(tmpdir(), `sadock-dsh-patch-${randomUUID()}.yaml`);
  await writeFile(patchPath, patchText, { flag: 'wx', mode: 0o600 });
  return patchPath;
}

async function removeFile(path: string | undefined): Promise<void> {
  if (path !== undefined) await unlink(path).catch(() => undefined);
}

/** Probe contracts use one canonical binary field, strictly validated by EngineProbeInfoSchema. */
function binaryPathOf(info: EngineProbeInfo): string | undefined {
  return info.available ? info.resolved_bin : undefined;
}
