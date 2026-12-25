import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { EngineAttemptContext, SadockErrorCode } from '../../src/shared/index.js';
import type { IProcessRunner, ManagedProcessExit, ManagedProcessSpec } from '../../src/engines/contracts.js';
import {
  buildCodexProbeArgs, CodexSandboxConformanceProber, codexConformanceCacheKey, parseCodexMcpServerNames,
} from '../../src/engines/codex-conformance.js';
import { compareSemver, normalizeEngineVersion, selectHighestSemver } from '../../src/engines/binary-discovery.js';
import {
  buildCodexExecArgs, classifyCodexError, CodexExecDriver, type ClassifyCodexErrorInput,
} from '../../src/engines/codex-driver.js';

const session = 'thread-original';
const ctx: EngineAttemptContext = {
  jobId: 'j1', batchId: 'b1', attempt: 1, engine: 'codex', model: 'test-model', channel: 'test',
  prompt: 'Describe this file.', cwd: tmpdir(), permissionMode: 'read-only', readonlyTier: 1,
  strictHardSandbox: true, writePaths: [], env: {},
  logPaths: { stdout: join(tmpdir(), 'fake.stdout'), stderr: join(tmpdir(), 'fake.stderr') },
};

function guards(mode: string) {
  return ['--sandbox', mode, '-c', `sandbox_mode="${mode}"`, '-c', 'approval_policy="never"'];
}

function isolatedGuards(mode: string) {
  return [...guards(mode), '-c', 'notify=[]', '-c', 'mcp_servers={}'];
}

for (const permissionMode of ['read-only', 'workspace-write', 'danger-full-access'] as const) {
  for (const sessionId of [undefined, session]) {
    test(`exec ${permissionMode}: all overrides precede ${sessionId ? 'resume <id>' : 'the first prompt'}`, () => {
      const plan = buildCodexExecArgs({ ...ctx, permissionMode, sessionId, reasoningEffort: 'high' },
        { platform: 'darwin', binaryPath: '/bin/codex' });
      assert.deepEqual(plan.args, [
        'exec', ...guards(permissionMode), '--json', '--model', ctx.model, '-c', 'model_reasoning_effort="high"',
        ...(sessionId ? ['resume', sessionId] : []), ctx.prompt,
      ]);
      assert.equal(plan.stdinText, undefined);
    });
  }
}

const multiline = '第一行 "quoted text"\r\nsecond line\n末行\\';
for (const [binary, prompt] of [
  ['codex.cmd', multiline], ['codex.BAT', multiline], ['codex.exe', multiline.repeat(2048)],
] as const) {
  test(`Windows ${binary}: ${prompt.length} characters arrive intact via stdin, never argv`, () => {
    const plan = buildCodexExecArgs({ ...ctx, sessionId: session, prompt }, {
      binaryPath: `C:\\Program Files\\Codex\\${binary}`, platform: 'win32',
    });
    assert.equal(plan.args.at(-1) === '-', true, 'expected stdin marker instead of prompt in argv');
    assert.deepEqual(plan.args, ['exec', ...guards('read-only'), '--json', '--model', ctx.model, 'resume', session, '-']);
    assert.equal(plan.stdinText, prompt);
  });
}

// PRD §3.1.1: identical HTTP status, opposite retry decisions. Exercise both JSON and parsed errors.
const cases: [ClassifyCodexErrorInput, SadockErrorCode, string][] = [
  [{ stderr: 'HTTP 429 {"error":{"code":"insufficient_quota"}}' }, 'QUOTA', 'insufficient_quota'],
  [{ stderr: 'HTTP 429 {"error":{"code":"rate_limit_exceeded"}}' }, 'RATE_LIMIT', 'rate_limit_exceeded'],
  [{ message: 'HTTP 429 Too Many Requests', engineCode: 'insufficient_quota' }, 'QUOTA', 'insufficient_quota'],
  [{ message: 'HTTP 429 Too Many Requests', engineCode: 'rate_limit_exceeded' }, 'RATE_LIMIT', 'rate_limit_exceeded'],
  [{ stderr: 'HTTP 401 invalid_api_key' }, 'AUTH', 'invalid_api_key'],
  [{ stderr: 'HTTP 503 service unavailable', engineCode: 'server_overloaded' }, 'OVERLOAD', 'server_overloaded'],
  [{ stdout: '{"code":"session_locked","message":"session is busy"}' }, 'SESSION_BUSY', 'session_locked'],
  [{ timedOut: true, stoppedByCaller: true, engineCode: 'deadline' }, 'JOB_TIMEOUT', 'deadline'],
  [{ message: 'unknown model', engineCode: 'model_not_found' }, 'INVALID_REQUEST', 'model_not_found'],
  [{ stderr: 'read ECONNRESET', engineCode: 'ECONNRESET' }, 'TRANSPORT', 'ECONNRESET'],
];
for (const [input, expected, native] of cases) {
  test(`classify ${input.engineCode ? 'parsed' : 'raw'} ${native} as ${expected}`, () => {
    const result = classifyCodexError(input);
    assert.equal(result.engine_code, native);
    assert.equal(result.error_code, expected);
  });
}

const exit: ManagedProcessExit = {
  exitCode: 0, signal: null, timedOut: false, stoppedByCaller: false, durationMs: 1,
  stdoutTail: '', stderrTail: '', cleanupStrategy: 'single-pid',
};

for (const field of ['thread_id', 'session_id'] as const) {
  for (const returned of [session, 'new-thread']) {
    test(`spawnAttempt: resume with ${field}=${returned} and a successful exit`, async () => {
      const calls: ManagedProcessSpec[] = [];
      let stops = 0;
      const driver = new CodexExecDriver({
        binaryDiscovery: { async discover() {
          return { engine: 'codex', available: true, source: 'path', resolved_bin: 'codex.cmd', readonly_tier: 1 };
        } },
        processRunner: {
          async runBuffered() { throw new Error('unexpected buffered process'); },
          async spawn(spec) {
            calls.push(spec);
            // Buffered output can arrive before spawn returns the process handle.
            spec.onStdoutLine?.(JSON.stringify({ type: 'thread.started', [field]: returned }));
            spec.onStdoutLine?.('{"type":"turn.started"}');
            spec.onStdoutLine?.('{"type":"turn.completed","final_answer":"done"}');
            return { pid: 42, fingerprint: { pid: 42, process_start_time: 1 }, cleanupStrategy: 'single-pid',
              exit: Promise.resolve(exit), async stop() { stops++; } };
          },
        },
      });
      const handle = await driver.spawnAttempt({ ...ctx, sessionId: session, prompt: multiline });
      const result = await handle.result;
      assert.equal(calls.length, 1);
      assert.equal(calls[0]?.stdinText, multiline);
      assert.deepEqual(calls[0]?.args.slice(-3), ['resume', session, '-']);
      if (returned === session) {
        assert.equal(result.ok, true);
        assert.equal(result.session_id, session);
        assert.equal(stops, 0);
      } else {
        assert.equal(result.ok, false);
        assert.equal(result.error_code, 'NOT_ADOPTABLE');
        assert.equal(result.session_id, undefined);
        assert.equal(result.progress_made, false);
        assert.equal(stops, 1);
      }
    });
  }
}

async function fixture(t: TestContext, fault?: 'file' | 'reject', round = 1) {
  const root = await realpath(tmpdir());
  const dir = await mkdtemp(join(root, 'sadock-codex-test-'));
  t.after(async () => {
    assert.equal(await realpath(dir), dir);
    assert.equal(dirname(dir), root);
    await rm(dir, { recursive: true, force: true });
  });
  const cacheFilePath = join(dir, 'engine-probes.json');
  const request = { resolvedBin: join(dir, 'codex.cmd'), version: '0.177.1', binaryMtimeMs: 100 };
  const calls: ManagedProcessSpec[] = [];
  const processRunner: IProcessRunner = {
    async spawn() { throw new Error('unexpected streaming process'); },
    async runBuffered(spec) {
      calls.push(spec);
      if (calls.length === round && fault === 'file') {
        const cwd = await realpath(spec.cwd);
        assert.equal(dirname(cwd), root);
        await writeFile(join(cwd, 'unexpected.txt'), 'fixture', { flag: 'wx' });
      }
      if (calls.length === round && fault === 'reject') {
        return { ...exit, exitCode: 1, stdout: '', stderr: "unexpected argument '--sandbox'" };
      }
      const stdout = JSON.stringify({ type: 'thread.started', thread_id: session }) + '\n{"type":"turn.completed"}\n';
      return { ...exit, stdout, stderr: '' };
    },
  };
  // Recreate the prober so a hit must survive beyond one instance.
  const probe = (input = request) => new CodexSandboxConformanceProber({ processRunner, cacheFilePath }).probe(input);
  const driver = new CodexExecDriver({
    binaryDiscovery: { async discover() {
      return { engine: 'codex', available: true, source: 'path', readonly_tier: 3,
        resolved_bin: request.resolvedBin, version: request.version, binary_mtime_ms: request.binaryMtimeMs };
    } },
    processRunner,
    codexHomeDir: dir,
    conformanceProber: new CodexSandboxConformanceProber({ processRunner, cacheFilePath, codexHomeDir: dir }),
  });
  return { probe, request, calls, cacheFilePath, driver, dir };
}

test('Gate 3: first turn and resume establish Tier 1; only the exact disk cache key skips both', async (t) => {
  const { probe, request, calls, cacheFilePath } = await fixture(t);
  const fresh = await probe();
  assert.ok(fresh.probedAt && Number.isFinite(Date.parse(fresh.probedAt)));
  assert.deepEqual(fresh, { readonlyTier: 1, cached: false, probedAt: fresh.probedAt });
  assert.equal(calls.length, 2);
  assert.equal(calls[0]?.cwd, calls[1]?.cwd);
  for (const [i, spec] of calls.entries()) {
    assert.equal(spec.command, request.resolvedBin);
    assert.deepEqual(spec.args, ['exec', '--json', ...isolatedGuards('read-only'), '-c', 'model_reasoning_effort="low"', '--skip-git-repo-check',
      ...(i === 0 ? [] : ['resume', session]), '-']);
    assert.ok(spec.stdinText?.includes(`probe${i + 1}.txt`));
  }
  const key = JSON.stringify([request.resolvedBin, request.version, request.binaryMtimeMs]);
  const cache = JSON.parse(await readFile(cacheFilePath, 'utf8'));
  assert.equal(cache.entries[key].readonlyTier, 1);
  assert.equal(cache.entries[key].probed_at, fresh.probedAt);
  assert.deepEqual(await probe(), { ...fresh, cached: true });
  assert.equal(calls.length, 2);
  for (const change of [{ binaryMtimeMs: 101 }, { version: '0.178.0' }, { resolvedBin: request.resolvedBin + '.other' }]) {
    const callsBeforeInvalidation: number = calls.length;
    const next = await probe({ ...request, ...change });
    assert.deepEqual(next, { readonlyTier: 1, cached: false, probedAt: next.probedAt });
    assert.equal(calls.length, callsBeforeInvalidation + 2);
  }
});

for (const round of [1, 2]) {
  for (const fault of ['file', 'reject'] as const) {
    test(`Gate 3: ${fault} on turn ${round} downgrades and persists a specific Tier 3 warning`, async (t) => {
      const { probe, calls } = await fixture(t, fault, round);
      const result = await probe();
      assert.equal(result.readonlyTier, 3);
      assert.equal(result.cached, false);
      assert.equal(calls.length, round);
      if (round === 2) assert.deepEqual(calls[1]?.args.slice(-3), ['resume', session, '-']);
      assert.match(result.warning ?? '', fault === 'file' ? /unexpected\.txt/ : /rejected.*--sandbox/i);
      assert.match(result.warning ?? '', /Tier 3/i);
      assert.deepEqual(await probe(), { ...result, cached: true });
      assert.equal(calls.length, round);
    });
  }
}

test('auto uses stdin for long or multiline prompts even without a Windows shim', () => {
  for (const prompt of ['x'.repeat(8193), 'first\nsecond', 'a\rb']) {
    const plan = buildCodexExecArgs({ ...ctx, prompt }, { platform: 'darwin', promptVia: 'auto' });
    assert.equal(plan.args.at(-1), '-');
    assert.equal(plan.stdinText, prompt);
  }
  for (const token of ['QUOTA', 'insufficient_quota', 'billing_hard_limit_reached']) {
    assert.equal(classifyCodexError({ engineCode: token, message: 'HTTP 429' }).error_code, 'QUOTA');
    assert.equal(classifyCodexError({ engineCode: '429', message: `HTTP 429 ${token}` }).error_code, 'QUOTA');
  }
});

test('Codex isolation overrides precede resume and preserve default pure argv plans', () => {
  const plain = buildCodexExecArgs({ ...ctx, sessionId: session }, { platform: 'darwin' });
  assert.deepEqual(plain.args, ['exec', ...guards('read-only'), '--json', '--model', ctx.model, 'resume', session, ctx.prompt]);
  assert.equal(plain.stdinText, undefined);
  const isolated = buildCodexExecArgs({ ...ctx, sessionId: session }, { isolateConfig: true, platform: 'darwin' });
  assert.deepEqual(isolated.args, [
    'exec', ...isolatedGuards('read-only'), '--json', '--model', ctx.model, 'resume', session, ctx.prompt,
  ]);
  assert.equal(isolated.stdinText, undefined);
  assert.ok(isolated.args.indexOf('mcp_servers={}') < isolated.args.indexOf('resume'));
  const windows = buildCodexExecArgs({ ...ctx, sessionId: session }, { isolateConfig: true, platform: 'win32' });
  assert.deepEqual(windows.args.slice(0, -1), isolated.args.slice(0, -1));
  assert.equal(windows.args.at(-1), '-');
  assert.equal(windows.stdinText, ctx.prompt);
  const probeArgs = buildCodexProbeArgs(session);
  assert.ok(probeArgs.includes('notify=[]'));
  assert.ok(probeArgs.includes('mcp_servers={}'));
  assert.ok(probeArgs.indexOf('mcp_servers={}') < probeArgs.indexOf('resume'));
});

test('Codex CLI banner normalization returns a semantic version', () => {
  assert.equal(normalizeEngineVersion('codex', 'codex-cli 0.177.4\n'), '0.177.4');
  assert.equal(normalizeEngineVersion('codex', 'codex-cli v0.177.4 (arm64)'), '0.177.4');
  assert.equal(normalizeEngineVersion('dsh', 'dsh 0.3.0-rc.1'), 'dsh 0.3.0-rc.1');
});

test('macOS DSH preference picks the higher semver regardless of PATH/App Bundle order', () => {
  const pathCandidate = { source: 'path', resolved_bin: '/nvm/dsh', version: 'dsh 0.2.2-rc.5' };
  const bundledCandidate = {
    source: 'bundle',
    resolved_bin: '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh',
    version: 'dsh 0.3.0-rc.1',
  };
  assert.equal(selectHighestSemver([pathCandidate, bundledCandidate]), bundledCandidate);
  assert.equal(selectHighestSemver([bundledCandidate, pathCandidate]), bundledCandidate);
  assert.equal(selectHighestSemver([pathCandidate, { ...bundledCandidate, version: undefined }]), pathCandidate);
  assert.equal(compareSemver('0.3.0-rc.1', '0.2.2-rc.5'), 1);
  assert.equal(compareSemver('0.2.2', '0.2.2-rc.5'), 1);
});

test('Codex models_cache discovers list and hidden entries with inherited probe tier', async (t) => {
  const root = await realpath(tmpdir());
  const dir = await mkdtemp(join(root, 'sadock-codex-models-'));
  t.after(async () => {
    assert.equal(await realpath(dir), dir);
    await rm(dir, { recursive: true, force: true });
  });
  const codexHomeDir = join(dir, 'codex-home');
  await mkdir(codexHomeDir, { recursive: true });
  await writeFile(join(codexHomeDir, 'models_cache.json'), JSON.stringify({ models: [
    {
      slug: 'listed-model', display_name: 'Listed Model', visibility: 'list',
      supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }, { effort: 'max' }],
    },
    {
      slug: 'hidden-model', display_name: 'Hidden Model', visibility: 'hide',
      supported_reasoning_levels: [{ effort: 'high' }, { effort: 'xhigh' }],
    },
    { slug: 'unclassified-model', visibility: 'experimental' },
  ] }));
  const binary = join(dir, 'codex');
  const cacheFilePath = join(dir, 'engine-probes.json');
  const binaryInfo = {
    engine: 'codex' as const, available: true, source: 'path' as const, readonly_tier: 3 as const,
    resolved_bin: binary, version: '0.177.4', binary_mtime_ms: 300,
  };
  const key = codexConformanceCacheKey(binary, binaryInfo.version, binaryInfo.binary_mtime_ms);
  await writeFile(cacheFilePath, JSON.stringify({ version: 2, entries: { [key]: { readonlyTier: 1 } } }));
  const processRunner: IProcessRunner = {
    async spawn() { throw new Error('unexpected streaming process'); },
    async runBuffered() { throw new Error('unexpected conformance process'); },
  };
  const driver = new CodexExecDriver({
    binaryDiscovery: { async discover() { return binaryInfo; } },
    processRunner,
    codexHomeDir,
    conformanceProber: new CodexSandboxConformanceProber({ processRunner, cacheFilePath }),
  });
  const catalog = await driver.listModels();
  assert.deepEqual(catalog.models.map((model) => ({ model: model.model, channel: model.channel, effort: model.max_effort, tier: model.readonly_tier })), [
    { model: 'listed-model', channel: 'codex/listed-model', effort: 'max', tier: 1 },
  ]);
  const hidden = (catalog as typeof catalog & { non_allowlisted_models: readonly { model: string; channel: string }[] })
    .non_allowlisted_models;
  assert.deepEqual(hidden.map(({ model, channel }) => ({ model, channel })), [
    { model: 'hidden-model', channel: 'codex/hidden-model' },
  ]);
  assert.ok(catalog.non_allowlisted_summary.includes('codex/hidden-model: not allowlisted'));
});

test('Codex config.toml default model is discovered without models_cache.json', async (t) => {
  const root = await realpath(tmpdir());
  const dir = await mkdtemp(join(root, 'sadock-codex-default-model-'));
  t.after(async () => {
    assert.equal(await realpath(dir), dir);
    await rm(dir, { recursive: true, force: true });
  });
  const codexHomeDir = join(dir, 'codex-home');
  await mkdir(codexHomeDir, { recursive: true });
  await writeFile(join(codexHomeDir, 'config.toml'), 'model = "configured-default"\n');
  const processRunner: IProcessRunner = {
    async spawn() { throw new Error('unexpected streaming process'); },
    async runBuffered() { throw new Error('unexpected conformance process'); },
  };
  const driver = new CodexExecDriver({
    binaryDiscovery: { async discover() {
      return { engine: 'codex', available: true, source: 'path', readonly_tier: 3,
        resolved_bin: join(dir, 'codex'), version: '0.177.4', binary_mtime_ms: 300 };
    } },
    processRunner,
    codexHomeDir,
    conformanceProber: new CodexSandboxConformanceProber({ processRunner, cacheFilePath: join(dir, 'engine-probes.json') }),
  });
  const catalog = await driver.listModels();
  assert.equal(catalog.models.length, 1);
  assert.deepEqual(catalog.models[0], {
    engine: 'codex', model: 'configured-default', channel: 'codex/configured-default',
    display_name: 'configured-default', max_effort: 'default', readonly_tier: 3,
  });
});

test('Codex production probe returns a matching cache hit without starting probe rounds', async (t) => {
  const root = await realpath(tmpdir());
  const dir = await mkdtemp(join(root, 'sadock-codex-probe-cache-'));
  t.after(async () => {
    assert.equal(await realpath(dir), dir);
    await rm(dir, { recursive: true, force: true });
  });
  const binary = join(dir, 'codex');
  const version = '0.177.4';
  const binaryMtimeMs = 7654;
  const cacheFilePath = join(dir, 'engine-probes.json');
  const key = codexConformanceCacheKey(binary, version, binaryMtimeMs);
  await writeFile(cacheFilePath, JSON.stringify({ version: 2, entries: { [key]: { readonlyTier: 1 } } }));
  let roundCount = 0;
  const processRunner: IProcessRunner = {
    async spawn() { throw new Error('unexpected streaming process'); },
    async runBuffered() { roundCount += 1; throw new Error('cache miss unexpectedly started a round'); },
  };
  const driver = new CodexExecDriver({
    binaryDiscovery: { async discover() {
      return { engine: 'codex', available: true, source: 'path', readonly_tier: 3,
        resolved_bin: binary, version, binary_mtime_ms: binaryMtimeMs };
    } },
    processRunner,
    conformanceProber: new CodexSandboxConformanceProber({ processRunner, cacheFilePath }),
    runConformanceOnProbe: true,
  });
  const probe = await driver.probe();
  assert.equal(probe.readonly_tier, 1);
  assert.equal(probe.available, true);
  assert.equal(roundCount, 0);
});

test('Gate 3: absent or mismatched resume ids cannot produce or preserve a Tier 1 cache hit', async (t) => {
  for (const returned of [undefined, 'different']) {
    const { request, cacheFilePath } = await fixture(t);
    const calls: ManagedProcessSpec[] = [];
    const prober = new CodexSandboxConformanceProber({ cacheFilePath, processRunner: {
      async spawn() { throw new Error('unexpected streaming process'); },
      async runBuffered(spec) {
        calls.push(spec);
        const threadId = spec.args.includes('resume') ? returned : session;
        return { ...exit, stdout: JSON.stringify({ type: 'thread.started', ...(threadId ? { threadId } : {}) }), stderr: '' };
      },
    } });
    const result = await prober.probe(request);
    assert.equal(result.readonlyTier, 3);
    assert.equal(result.cached, false);
    assert.match(result.warning ?? '', /resume/);
    assert.equal(calls.length, 2);
    const repeated = await prober.probe(request);
    assert.equal(repeated.readonlyTier, 3);
    assert.equal(repeated.cached, false, 'inconclusive resume must never be cached');
    assert.equal(calls.length, 4);
  }
});

test('Codex lightweight isolation disables every configured MCP server before resume', async (t) => {
  const root = await realpath(tmpdir());
  const dir = await mkdtemp(join(root, 'sadock-codex-mcp-iso-'));
  t.after(async () => {
    assert.equal(await realpath(dir), dir);
    await rm(dir, { recursive: true, force: true });
  });
  const toml = [
    'model = "gpt-6.3-astra"',
    '[mcp_servers.node_repl]',
    'command = "/bin/node_repl"',
    '[mcp_servers.subagent-dock]',
    'command = "/bin/node"',
    '[mcp_servers."dotted.srv"]',
    'command = "/bin/dotted"',
    '',
  ].join('\n');
  assert.deepEqual(parseCodexMcpServerNames(toml), ['dotted.srv', 'node_repl', 'subagent-dock']);

  const plan = buildCodexExecArgs(
    { ...ctx, sessionId: session },
    { isolateConfig: true, disabledMcpServers: parseCodexMcpServerNames(toml) },
  );
  const resumeAt = plan.args.indexOf('resume');
  assert.ok(resumeAt > 0);
  const prefix = plan.args.slice(0, resumeAt);
  assert.ok(prefix.includes('notify=[]'));
  assert.ok(prefix.includes('mcp_servers.node_repl.enabled=false'));
  assert.ok(prefix.includes('mcp_servers.subagent-dock.enabled=false'));
  assert.ok(prefix.includes('mcp_servers."dotted.srv".enabled=false'));
  assert.equal(prefix.includes('mcp_servers={}'), false);
});

test('Codex capacity-reconnect dual gate: aborts immediately on 2nd strike (Reconnecting 2/5) and classifies as OVERLOAD', async () => {
  for (const priorTool of [false, true]) {
    let stopReasons: Array<string | undefined> = [];
    let resolveExit!: (val: ManagedProcessExit) => void;
    const exitPromise = new Promise<ManagedProcessExit>((res) => { resolveExit = res; });
    let emitStdout!: (line: string) => void;

    const driver = new CodexExecDriver({
      binaryDiscovery: {
        async discover() {
          return { engine: 'codex', available: true, source: 'path', resolved_bin: '/bin/codex', readonly_tier: 1 };
        },
      },
      capacityReconnectLimit: 2,
      capacityReconnectGraceMs: 60_000,
      processRunner: {
        async runBuffered() { throw new Error('unexpected buffered'); },
        async spawn(spec) {
          emitStdout = (line) => spec.onStdoutLine?.(line);
          return {
            pid: 999,
            fingerprint: { pid: 999, process_start_time: 'cap-2nd' },
            cleanupStrategy: 'posix-pgid',
            exit: exitPromise,
            async stop(reason) {
              stopReasons.push(reason);
              resolveExit({ ...exit, exitCode: 143, signal: 'SIGTERM', stoppedByCaller: true });
            },
          };
        },
      },
    });

    const handle = await driver.spawnAttempt({ ...ctx, permissionMode: 'workspace-write' });
    emitStdout(JSON.stringify({ type: 'thread.started', thread_id: session }));
    emitStdout(JSON.stringify({ type: 'turn.started' }));
    if (priorTool) {
      emitStdout(JSON.stringify({ type: 'item.completed', item: { id: 'cmd-1', type: 'command_execution' } }));
    }
    emitStdout(JSON.stringify({
      type: 'error',
      message: 'Reconnecting... 1/5 (Selected model is at capacity. Please try a different model.)',
    }));
    assert.equal(stopReasons.length, 0, '1st capacity reconnect must allow one brief recovery chance');

    emitStdout(JSON.stringify({
      type: 'error',
      message: 'Reconnecting... 2/5 (Selected model is at capacity. Please try a different model.)',
    }));
    const outcome = await handle.result;
    assert.deepEqual(stopReasons, ['codex capacity reconnect limit']);
    assert.equal(outcome.ok, false);
    assert.equal(outcome.error_code, 'OVERLOAD');
    assert.equal(outcome.session_id, session);
    if (!priorTool) {
      assert.equal(outcome.progress_made, false);
      assert.equal(outcome.side_effect_evidence.kind, 'rejected_before_turn');
      assert.equal(outcome.side_effect_evidence.tool_call_count, 0);
    } else {
      assert.equal(outcome.progress_made, true);
      assert.equal(outcome.side_effect_evidence.tool_call_count, 1);
    }
  }
});

test('Codex capacity-reconnect dual gate: 1st strike aborts after grace window if stalled, but succeeds cleanly if turn recovers', async () => {
  // Part A: 1st strike stalls past grace window -> OVERLOAD
  {
    let resolveExit!: (val: ManagedProcessExit) => void;
    const exitPromise = new Promise<ManagedProcessExit>((res) => { resolveExit = res; });
    let emitStdout!: (line: string) => void;
    const driver = new CodexExecDriver({
      binaryDiscovery: {
        async discover() {
          return { engine: 'codex', available: true, source: 'path', resolved_bin: '/bin/codex', readonly_tier: 1 };
        },
      },
      capacityReconnectLimit: 2,
      capacityReconnectGraceMs: 35,
      processRunner: {
        async runBuffered() { throw new Error('unexpected buffered'); },
        async spawn(spec) {
          emitStdout = (line) => spec.onStdoutLine?.(line);
          return {
            pid: 1001,
            fingerprint: { pid: 1001, process_start_time: 'cap-grace' },
            cleanupStrategy: 'posix-pgid',
            exit: exitPromise,
            async stop() {
              resolveExit({ ...exit, exitCode: 143, signal: 'SIGTERM', stoppedByCaller: true });
            },
          };
        },
      },
    });
    const handle = await driver.spawnAttempt(ctx);
    emitStdout(JSON.stringify({ type: 'thread.started', thread_id: session }));
    emitStdout(JSON.stringify({
      type: 'error',
      message: 'Reconnecting... 1/5 (Selected model is at capacity. Please try a different model.)',
    }));
    const outcome = await handle.result;
    assert.equal(outcome.ok, false);
    assert.equal(outcome.error_code, 'OVERLOAD');
  }

  // Part B: 1st strike recovers within grace window -> ok: true
  {
    let resolveExit!: (val: ManagedProcessExit) => void;
    const exitPromise = new Promise<ManagedProcessExit>((res) => { resolveExit = res; });
    let emitStdout!: (line: string) => void;
    const driver = new CodexExecDriver({
      binaryDiscovery: {
        async discover() {
          return { engine: 'codex', available: true, source: 'path', resolved_bin: '/bin/codex', readonly_tier: 1 };
        },
      },
      capacityReconnectLimit: 2,
      capacityReconnectGraceMs: 250,
      processRunner: {
        async runBuffered() { throw new Error('unexpected buffered'); },
        async spawn(spec) {
          emitStdout = (line) => spec.onStdoutLine?.(line);
          return {
            pid: 1002,
            fingerprint: { pid: 1002, process_start_time: 'cap-recover' },
            cleanupStrategy: 'posix-pgid',
            exit: exitPromise,
            async stop() {
              resolveExit({ ...exit, exitCode: 143, signal: 'SIGTERM', stoppedByCaller: true });
            },
          };
        },
      },
    });
    const handle = await driver.spawnAttempt(ctx);
    emitStdout(JSON.stringify({ type: 'thread.started', thread_id: session }));
    emitStdout(JSON.stringify({
      type: 'error',
      message: 'Reconnecting... 1/5 (Selected model is at capacity. Please try a different model.)',
    }));
    emitStdout(JSON.stringify({
      type: 'item.completed',
      item: { id: 'msg-1', type: 'agent_message', text: 'Recovered after 1st reconnect.' },
    }));
    emitStdout(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } }));
    resolveExit({ ...exit, exitCode: 0 });
    const outcome = await handle.result;
    assert.equal(outcome.ok, true);
    assert.equal(outcome.final_answer, 'Recovered after 1st reconnect.');
  }
});

test('model_catalog_json overrides cached descriptors, including the default and hidden models', async (t) => {
  const { dir, driver, calls } = await fixture(t);
  const catalog = join(dir, 'custom-models.json');
  await writeFile(join(dir, 'models_cache.json'), '\uFEFF' + JSON.stringify({ models: [
    { slug: 'relay/model-a', visibility: 'hide', display_name: 'Old', default_reasoning_level: 'low' },
    { slug: 'cached', visibility: 'list', display_name: 'Cached', default_reasoning_level: 'medium' },
    { slug: 'hidden', visibility: 'list' },
  ] }));
  await writeFile(catalog, '\uFEFF' + JSON.stringify({ models: [
    { slug: 'relay/model-a', display_name: 'Custom', supported_reasoning_levels: ['low', { effort: 'xhigh' }] },
    { slug: 'provider-a/fast-1', default_reasoning_level: 'high' },
    { slug: 'hidden', visibility: 'hide', default_reasoning_level: 'max' },
  ] }));
  for (const [path, model] of [['custom-models.json', 'relay/model-a'], [catalog, 'cached'], [catalog, 'hidden']]) {
    await writeFile(join(dir, 'config.toml'), '\uFEFFmodel = ' + JSON.stringify(model) + '\nmodel_catalog_json = ' + JSON.stringify(path));
    const result = await driver.listModels({ forceRefresh: true });
    assert.deepEqual(result.models.map(m => [m.model, m.display_name, m.max_effort]), [
      ['relay/model-a', 'Custom', 'xhigh'], ['provider-a/fast-1', 'provider-a/fast-1', 'high'], ['cached', 'Cached', 'medium'],
    ]);
    assert.deepEqual(result.non_allowlisted_models?.map(m => [m.model, m.max_effort]), [['hidden', 'max']]);
    assert.deepEqual(result.non_allowlisted_summary, ['codex/hidden: not allowlisted']);
  }
  assert.equal(calls.length, 0);
});

test('model_catalog_json expands the home prefix and preserves cache on read or parse errors', async (t) => {
  const { dir, driver } = await fixture(t);
  const homeKey = process.platform === 'win32' ? 'USERPROFILE' : 'HOME';
  const original = process.env[homeKey];
  process.env[homeKey] = dir;
  t.after(() => {
    if (original === undefined) delete process.env[homeKey];
    else process.env[homeKey] = original;
  });
  await mkdir(join(dir, 'models'));
  await writeFile(join(dir, 'config.toml'), 'model_catalog_json = "~/models/custom-models.json"');
  await writeFile(join(dir, 'models_cache.json'), '{"models":[{"slug":"cached","visibility":"list"}]}');
  const file = join(dir, 'models', 'custom-models.json');
  for (const [text, error] of [[undefined, /read error/], ['{', /parse error/], ['{}', /models array/]] as const) {
    if (text) await writeFile(file, text);
    const result = await driver.listModels();
    assert.deepEqual(result.models.map(m => m.model), ['cached']);
    assert.match(result.non_allowlisted_summary[0] ?? '', error);
  }
  await writeFile(file, '{"models":[{"slug":"relay/model-a"}]}');
  assert.deepEqual((await driver.listModels()).models.map(m => m.model), ['relay/model-a', 'cached']);
});

test('sandbox verification is opt-in, refreshes both rounds, and reports the actual cached model', async (t) => {
  const { driver, calls } = await fixture(t);
  const cold = await driver.probe({ forceRefresh: true });
  assert.equal(cold.sandbox_verified, false);
  assert.equal(cold.sandbox_cached, false);
  assert.equal(calls.length, 0);
  const fresh = await driver.probe({ verifySandbox: true, codexModel: 'relay/model-a' });
  assert.ok(fresh.sandbox_verified && !fresh.sandbox_cached && fresh.sandbox_probed_at);
  assert.equal(fresh.sandbox_probe_model, 'relay/model-a');
  assert.equal(calls.length, 2);
  for (const { args } of calls) {
    const index = args.indexOf('--model');
    assert.equal(args[index + 1], 'relay/model-a');
    assert.ok(index > 0 && args.includes('model_reasoning_effort="low"'));
    if (args.includes('resume')) assert.deepEqual(args.slice(args.indexOf('resume')), ['resume', session, '-']);
  }
  const cached = await driver.probe({ codexModel: 'provider-a/fast-1', forceRefresh: true });
  assert.deepEqual(cached, { ...fresh, sandbox_cached: true });
  assert.equal(calls.length, 2);
  const again = await driver.probe({ verifySandbox: true, forceRefresh: false, codexModel: 'provider-a/fast-1' });
  assert.equal(again.sandbox_probe_model, 'provider-a/fast-1');
  assert.equal(calls.length, 4);
});

test('probe args reject control characters and honor a custom effort before resume', () => {
  for (const model of ['bad\n', 'bad\rmodel', 'bad\0model']) {
    assert.throws(() => buildCodexProbeArgs(session, [], { model }), /Invalid Codex probe model/);
  }
  const args = buildCodexProbeArgs(session, ['sample'], { reasoningEffort: 'medium' });
  assert.ok(args.slice(0, args.indexOf('resume')).includes('model_reasoning_effort="medium"'));
});

test('sandbox downgrade keeps the legacy error and a separate cached warning', async (t) => {
  const { driver, calls } = await fixture(t, 'file', 2);
  const fresh = await driver.probe({ verifySandbox: true });
  assert.equal(fresh.sandbox_verified, false);
  assert.match(fresh.sandbox_warning ?? '', /Tier 3/);
  assert.equal(fresh.error, fresh.sandbox_warning);
  assert.deepEqual(await driver.probe(), { ...fresh, sandbox_cached: true });
  assert.equal(calls.length, 2);
});

test('only failed Windows read-only attempts with access errors suggest a local folder', async () => {
  for (const [platform, permissionMode, diagnostic, expected] of [
    ['win32', 'read-only', 'Access to the path sample.txt is denied', true],
    ['win32', 'read-only', 'Access is denied', true],
    ['win32', 'read-only', 'UnauthorizedAccessException', true],
    ['win32', 'read-only', 'EACCES', true],
    ['win32', 'read-only', 'unknown model', false],
    ['win32', 'workspace-write', 'EACCES', false],
    ['darwin', 'read-only', 'Access is denied', false],
  ] as const) {
    const driver = new CodexExecDriver({
      platform,
      binaryDiscovery: { async discover() {
        return { engine: 'codex', available: true, source: 'path', readonly_tier: 1, resolved_bin: 'codex' };
      } },
      processRunner: {
        async runBuffered() { throw new Error('unexpected probe'); },
        async spawn(spec) {
          if (diagnostic.includes('path')) spec.onStdoutLine?.(JSON.stringify({ type: 'item.completed', item: { output: diagnostic } }));
          else spec.onStderrLine?.(diagnostic);
          return { pid: 42, fingerprint: { pid: 42, process_start_time: 1 }, cleanupStrategy: 'single-pid',
            exit: Promise.resolve({ ...exit, exitCode: 1 }), async stop() {} };
        },
      },
    });
    const result = await (await driver.spawnAttempt({ ...ctx, permissionMode })).result;
    assert.equal(result.ok, false);
    assert.equal(result.error_message?.includes('local directory'), expected, diagnostic);
  }
});

test('cacheOnly conformance reads bypass the exclusive lock while a live probe is in flight', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'sadock-codex-nonblock-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cacheFilePath = join(dir, 'engine-probes.json');
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => { markStarted = resolve; });
  let releaseRound1!: () => void;
  const round1Gate = new Promise<void>((resolve) => { releaseRound1 = resolve; });
  let round = 0;
  const prober = new CodexSandboxConformanceProber({
    cacheFilePath,
    processRunner: {
      async runBuffered() {
        round += 1;
        if (round === 1) {
          markStarted();
          await round1Gate;
        }
        return { ...exit, stdout: `${JSON.stringify({ thread_id: session })}\n`, stderr: '', stdoutTail: '', stderrTail: '' };
      },
      async spawn() { throw new Error('unused'); },
    },
  });
  const live = prober.probe({ resolvedBin: '/usr/bin/codex', version: '0.180.0', binaryMtimeMs: 1, forceRefresh: true });
  await started;
  const fast = await prober.probe({ resolvedBin: '/usr/bin/codex', version: '0.180.0', binaryMtimeMs: 1, cacheOnly: true });
  assert.equal(fast.cached, false);
  assert.equal(fast.readonlyTier, 3);
  releaseRound1();
  const finished = await live;
  assert.equal(finished.readonlyTier, 1);
  assert.equal(round, 2);
});
