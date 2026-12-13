import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { EngineAttemptContext, SadockErrorCode } from '../../src/shared/index.js';
import type { IProcessRunner, ManagedProcessExit, ManagedProcessSpec } from '../../src/engines/contracts.js';
import { CodexSandboxConformanceProber } from '../../src/engines/codex-conformance.js';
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
  return { probe, request, calls, cacheFilePath };
}

test('Gate 3: first turn and resume establish Tier 1; only the exact disk cache key skips both', async (t) => {
  const { probe, request, calls, cacheFilePath } = await fixture(t);
  assert.deepEqual(await probe(), { readonlyTier: 1, cached: false });
  assert.equal(calls.length, 2);
  assert.equal(calls[0]?.cwd, calls[1]?.cwd);
  for (const [i, spec] of calls.entries()) {
    assert.equal(spec.command, request.resolvedBin);
    assert.deepEqual(spec.args, ['exec', '--json', ...guards('read-only'), '--skip-git-repo-check',
      ...(i === 0 ? [] : ['resume', session]), '-']);
    assert.ok(spec.stdinText?.includes(`probe${i + 1}.txt`));
  }
  const key = JSON.stringify([request.resolvedBin, request.version, request.binaryMtimeMs]);
  const cache = JSON.parse(await readFile(cacheFilePath, 'utf8'));
  assert.equal(cache.entries[key].readonlyTier, 1);
  assert.deepEqual(await probe(), { readonlyTier: 1, cached: true });
  assert.equal(calls.length, 2);
  for (const change of [{ binaryMtimeMs: 101 }, { version: '0.178.0' }, { resolvedBin: request.resolvedBin + '.other' }]) {
    const callsBeforeInvalidation: number = calls.length;
    assert.deepEqual(await probe({ ...request, ...change }), { readonlyTier: 1, cached: false });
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
