/// <reference path="../../src/engines/cross-spawn.d.ts" />

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CallToolResultSchema, type CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { stringify } from 'yaml';
import { runCliAsync } from '../../src/cli.js';
import { HttpDaemonClient } from '../../src/daemon/client.js';
import type { CliDaemonBindings, RunningDaemonServerHandle } from '../../src/daemon/contracts.js';
import { startSadockDaemon } from '../../src/daemon/server.js';
import { createSadockMcpServer } from '../../src/mcp/index.js';
import { assertSafeStructuredContent, formatListModelsResult } from '../../src/mcp/formatters.js';
import { AppThreadDetailOutputSchema } from '../../src/shared/schemas/app-tools.js';
import { resolveHomePaths, YamlConfigStore } from '../../src/storage/index.js';
import {
  DAEMON_ROUTES,
  type EngineAttemptOutcome,
  type IDaemonClient,
  type IEngineDriver,
} from '../../src/shared/contracts.js';

const CORE_TOOLS = [
  'sadock_list_models', 'sadock_validate', 'sadock_dispatch',
  'sadock_wait', 'sadock_detail', 'sadock_dashboard',
];
const APP_TOOLS = [
  'app_snapshot', 'app_thread_detail', 'app_job_logs', 'app_job_action',
  'app_get_config', 'app_save_config', 'app_probe_engines',
];
const RESOURCE = 'ui://subagent-dock/dashboard.html';
const MIME = 'text/html;profile=mcp-app';
const HTML = '<!doctype html><html><body>Test dashboard</body></html>';
const MODELS = { dsh: 'fake-dsh', codex: 'fake-codex' };

it('allows validated dynamic channel names that match secret-looking keys', () => {
  assertSafeStructuredContent('app_get_config', {
    config: { channels: { code: { max_concurrent: 2 }, token: { breaker_threshold: 3 } } },
  });
  assert.throws(() => assertSafeStructuredContent('app_get_config', {
    config: { channels: { code: { token: 'must-not-leak' } } },
  }), /forbidden field/);
});

interface DriverScript {
  readonly finalAnswer?: string;
  readonly sessionId?: string;
  readonly logLines?: readonly string[];
  readonly release?: Promise<void>;
}

/** Without a script the driver answers "finished" after durationMs, logs nothing and reports no session. */
function fakeDriver(engine: keyof typeof MODELS, durationMs: number, stopped: string[]): IEngineDriver {
  return fakeScriptedDriver(engine, durationMs, stopped, {});
}

function fakeScriptedDriver(
  engine: keyof typeof MODELS,
  durationMs: number,
  stopped: string[],
  script: DriverScript,
): IEngineDriver {
  const model = MODELS[engine];
  return {
    engine,
    async probe() {
      return { engine, available: true, source: 'path', readonly_tier: 1 };
    },
    async listModels() {
      return {
        models: [{ engine, model, display_name: model, channel: engine, max_effort: 'high', readonly_tier: 1 }],
        non_allowlisted_summary: [],
      };
    },
    async spawnAttempt(ctx) {
      let finish!: (ok: boolean) => void;
      const result = new Promise<EngineAttemptOutcome>((resolve) => {
        finish = (ok) => resolve({
          ok,
          ...(ok ? { final_answer: script.finalAnswer ?? 'finished' } : { error_code: 'CANCELLED' }),
          ...(ok && script.sessionId !== undefined ? { session_id: script.sessionId } : {}),
          modified_files: [],
          progress_made: ok,
          side_effect_evidence: { kind: 'none', tool_call_count: 0, stream_complete: ok },
        });
      });
      for (const line of script.logLines ?? []) {
        ctx.onLog?.({ ts: new Date().toISOString(), stream: 'stdout', text: line });
      }
      let settled = false;
      const done = (ok: boolean) => {
        if (settled) return;
        settled = true;
        finish(ok);
      };
      const timer = script.release
        ? undefined
        : setTimeout(() => done(true), durationMs);
      if (script.release) void script.release.then(() => done(true));
      return {
        fingerprint: { pid: 2_000_000_000, process_start_time: Date.now() },
        logPaths: ctx.logPaths,
        result,
        async stop() {
          stopped.push(ctx.jobId);
          if (timer !== undefined) clearTimeout(timer);
          done(false);
        },
      };
    },
  };
}

async function startFixture(
  t: TestContext,
  durationMs = 0,
  allowlistEngines: readonly (keyof typeof MODELS)[] = ['dsh', 'codex'],
  script: DriverScript = {},
) {
  const homeDir = mkdtempSync(join(tmpdir(), 'sadock-mcp-'));
  const stopped: string[] = [];
  const homePaths = resolveHomePaths(homeDir);
  const config = await new YamlConfigStore(homePaths).load();
  writeFileSync(homePaths.configPath, stringify({
    ...config,
    allowlist: allowlistEngines.map(engine => ({ engine, model: MODELS[engine], enabled: true })),
  }));
  let daemon: RunningDaemonServerHandle | undefined;
  t.after(async () => {
    try {
      await daemon?.shutdown();
    } finally {
      rmSync(homeDir, { recursive: true, force: true });
    }
  });
  daemon = await startSadockDaemon({
    homeDir,
    preferredPort: 0,
    drivers: {
      dsh: fakeScriptedDriver('dsh', durationMs, stopped, script),
      codex: fakeScriptedDriver('codex', durationMs, stopped, script),
    },
  });
  const rpc = new HttpDaemonClient({
    baseUrl: daemon.info.base_url, token: daemon.token, info: daemon.info,
  });
  return { daemon, rpc, homeDir, stopped };
}

async function bridge(
  t: TestContext,
  host: 'agy' | 'codex' | 'dsh',
  env: NodeJS.ProcessEnv = {},
  durationMs = 0,
  allowlistEngines: readonly (keyof typeof MODELS)[] = ['dsh', 'codex'],
  script: DriverScript = {},
) {
  const fixture = await startFixture(t, durationMs, allowlistEngines, script);
  const server = createSadockMcpServer({
    host, env, client: fixture.rpc, progressIntervalMs: 20, loadDashboardHtml: async () => HTML,
  });
  const client = new Client({ name: 'sadock-bridge-test', version: '1.0.0' });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    await client.close();
    await server.close();
  });
  await server.connect(remote);
  await client.connect(local);
  return { ...fixture, client };
}

function dispatchArgs(cwd: string, engine: keyof typeof MODELS = 'dsh', wait = 0) {
  return {
    tasks: [{
      engine, model: MODELS[engine], name: 'test-job', cwd, prompt: 'Say finished.',
      permission_mode: 'read-only', idempotency_key: 'test-job-key',
    }],
    wait_timeout_sec: wait,
  } satisfies Parameters<IDaemonClient['dispatch']>[0];
}

/** The shared dispatch arguments with the single task renamed, re-prompted and re-keyed. */
function singleTaskArgs(cwd: string, task: { name: string; prompt: string; idempotency_key: string }, wait = 5) {
  return { ...dispatchArgs(cwd, 'dsh', wait), tasks: [{ ...dispatchArgs(cwd).tasks[0], ...task }] };
}

async function call(client: Client, name: string, args: Record<string, unknown>) {
  return CallToolResultSchema.parse(await client.callTool({ name, arguments: args }));
}

function text(result: CallToolResult) {
  const first = result.content[0];
  assert.ok(first?.type === 'text');
  return first.text;
}

function success(result: CallToolResult) {
  assert.notEqual(result.isError, true, text(result));
  assert.ok(result.structuredContent);
  return result.structuredContent;
}

function expectError(result: CallToolResult, code: 'RECURSION_BLOCKED') {
  assert.equal(result.isError, true);
  const message = text(result);
  assert.match(message, /^\s*\{/, `Expected ${code} error object, got: ${message}`);
  assert.equal(JSON.parse(message).code, code);
}

async function expectSadockError(operation: Promise<unknown>, code: 'INVALID_ARGUMENT') {
  await assert.rejects(operation, (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.equal('code' in error ? error.code : undefined, code);
    return true;
  });
}

async function runningJob(t: TestContext, client: Client, homeDir: string) {
  const dispatch = success(await call(client, 'sadock_dispatch', dispatchArgs(homeDir)));
  assert.equal(dispatch.all_terminal, false);
  const ids = dispatch.running_job_ids;
  assert.ok(Array.isArray(ids) && ids.length === 1 && typeof ids[0] === 'string');
  const jobId: string = ids[0];
  // Dispatch may return while queued. Exercise cancellation only after the driver starts.
  await t.waitFor(async () => {
    const detail = success(await call(client, 'sadock_detail', { job_id: jobId }));
    assert.partialDeepStrictEqual(detail.job, { job_id: jobId, status: 'running' });
  });
  return jobId;
}

describe('MCP bridge over linked transports and a loopback daemon', () => {
  for (const host of ['codex', 'dsh', 'agy'] as const) {
    it(`--host=${host} exposes exactly the intended tools and input properties`, async (t) => {
      const { client } = await bridge(t, host);
      const { tools, nextCursor } = await client.listTools();
      assert.equal(nextCursor, undefined);
      const names = host === 'agy' ? [...CORE_TOOLS, ...APP_TOOLS] : [...CORE_TOOLS];
      assert.deepEqual(tools.map(({ name }) => name).sort(), names.sort());

      const checkFields = (name: string, fields: string[]) => {
        const properties = tools.find((tool) => tool.name === name)?.inputSchema.properties;
        assert.ok(properties, `${name} lost its input schema`);
        for (const key of fields) assert.ok(Object.hasOwn(properties, key), `${name}.${key}`);
      };
      checkFields('sadock_detail', ['job_id', 'session_id']);
      if (host !== 'agy') return;

      checkFields('app_job_action', ['action', 'target_id']);
      for (const tool of tools.filter(({ name }) => name.startsWith('app_'))) {
        assert.deepEqual(tool._meta?.ui, { visibility: ['app'] }, tool.name);
      }
      const meta = tools.find(({ name }) => name === 'sadock_dashboard')?._meta;
      assert.partialDeepStrictEqual(meta, {
        ui: { resourceUri: RESOURCE },
        'com.google.antigravity/ui': {
          entrypoints: [{ type: 'aux_pane', hideFloatingComposer: true }, { type: 'global' }],
        },
      });
    });
  }

  it('lists and serves the agy dashboard as an MCP App resource', async (t) => {
    const { client } = await bridge(t, 'agy');
    const { resources } = await client.listResources();
    assert.deepEqual(resources.map(({ uri, mimeType }) => ({ uri, mimeType })), [
      { uri: RESOURCE, mimeType: MIME },
    ]);
    const { contents } = await client.readResource({ uri: RESOURCE });
    assert.deepEqual(contents, [{ uri: RESOURCE, mimeType: MIME, text: HTML }]);
  });

  for (const depth of ['1', 'abc']) {
    it(`blocks dispatch with SUBAGENT_DEPTH=${depth}`, async (t) => {
      const { client, homeDir } = await bridge(t, 'dsh', { SUBAGENT_DEPTH: depth });
      expectError(await call(client, 'sadock_dispatch', dispatchArgs(homeDir)), 'RECURSION_BLOCKED');
    });
  }

  for (const invalid of ['mock engine', 'internal trust field']) {
    it(`rejects a ${invalid} as INVALID_ARGUMENT at the MCP and daemon boundaries`, async (t) => {
      const { client, rpc, homeDir } = await bridge(t, 'codex');
      const args = dispatchArgs(homeDir);
      const invalidArgs = invalid === 'mock engine'
        ? { ...args, tasks: [{ ...args.tasks[0], engine: 'mock' }] }
        : { ...args, trust: { host: 'codex', env_depth: 0 } };
      const result = await call(client, 'sadock_dispatch', invalidArgs);
      assert.equal(result.isError, true);
      const message = text(result);
      assert.match(message, /MCP error -32602: Input validation error/);
      assert.match(message, /Invalid arguments for tool sadock_dispatch/);
      assert.match(
        message,
        invalid === 'mock engine'
          ? /received 'mock'|expected one of "dsh"\|"codex"/
          : /Unrecognized key.*trust/,
      );
      // The MCP SDK maps malformed tool input to JSON-RPC Invalid params (-32602).
      // The daemon route must still reject the same malformed request with Sadock's
      // stable INVALID_ARGUMENT code instead of silently stripping its extra fields.
      await expectSadockError(
        rpc.dispatch(invalidArgs as Parameters<IDaemonClient['dispatch']>[0]),
        'INVALID_ARGUMENT',
      );
    });
  }

  it('notifications/cancelled aborts the wait RPC but the job still succeeds', async (t) => {
    let releaseJob!: () => void;
    const release = new Promise<void>((resolve) => { releaseJob = resolve; });
    t.after(() => releaseJob());
    const { client, rpc, homeDir, stopped } = await bridge(t, 'dsh', {}, 0, ['dsh', 'codex'], { release });
    const jobId = await runningJob(t, client, homeDir);
    const args = { job_ids: [jobId], wait_timeout_sec: 5 };
    const wait = t.mock.method(rpc, 'waitInternal');
    const controller = new AbortController();
    const pending = client.callTool({ name: 'sadock_wait', arguments: args }, undefined, {
      signal: controller.signal,
      onprogress: ({ progress }) => {
        // The first progress report precedes the RPC; the next is an in-flight heartbeat.
        if (progress === 2) controller.abort();
      },
    });
    await assert.rejects(pending, (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal('code' in error ? error.code : undefined, -32001);
      assert.match(error.message, /AbortError/);
      return true;
    });
    releaseJob();
    const result = success(await call(client, 'sadock_wait', args));
    assert.equal(wait.mock.calls[0]?.arguments[1]?.aborted, true);
    assert.deepEqual(stopped, []);
    assert.partialDeepStrictEqual(result, {
      all_terminal: true, all_succeeded: true, jobs: [{ job_id: jobId, status: 'succeeded' }],
    });
  });

  it('preserves prompt_file and dsh-subagent fields in MCP task JSON Schema properties', async (t) => {
    const { client } = await bridge(t, 'dsh');
    const { tools } = await client.listTools();
    for (const toolName of ['sadock_validate', 'sadock_dispatch']) {
      const schema = tools.find(tool => tool.name === toolName)?.inputSchema;
      const tasks = schema?.properties?.['tasks'] as { items?: { properties?: Record<string, unknown> } } | undefined;
      assert.ok(tasks?.items?.properties, `${toolName}.tasks item object properties are missing`);
      for (const field of ['prompt', 'prompt_file', 'stream_idle_timeout_sec', 'allow_non_whitelisted']) {
        assert.ok(Object.hasOwn(tasks.items.properties, field), `${toolName}.tasks[].${field} is missing`);
      }
    }
  });

  it('auto-discovers dsh when only codex has explicit allowlist entries', async (t) => {
    const { client, homeDir } = await bridge(t, 'agy', {}, 0, ['codex']);
    const listed = success(await call(client, 'sadock_list_models', {}));
    assert.ok(Array.isArray(listed.models));
    const dsh = (listed.models as { engine: string; enabled: boolean }[]).find(model => model.engine === 'dsh');
    const codex = (listed.models as { engine: string; enabled: boolean }[]).find(model => model.engine === 'codex');
    assert.deepEqual([dsh?.enabled, codex?.enabled], [true, true]);

    for (const engine of ['dsh', 'codex'] as const) {
      const result = success(await call(client, 'sadock_dispatch', {
        ...dispatchArgs(homeDir, engine, 5),
        tasks: [{ ...dispatchArgs(homeDir, engine).tasks[0], idempotency_key: `partial-allowlist-${engine}` }],
      }));
      assert.equal(result.all_succeeded, true, `${engine} should remain dispatchable`);
    }
  });

  it('formats non-numeric engine version labels without a synthetic v prefix', () => {
    const result = formatListModelsResult({
      models: [], non_allowlisted_summary: [],
      engines: [
        { engine: 'dsh', available: true, version: 'codex-cli 0.177.4', source: 'path', readonly_tier: 1 },
        { engine: 'codex', available: true, version: '0.177.4', source: 'path', readonly_tier: 1 },
      ],
      server_version: '0.1.0', max_batch_items: 12, global_max_concurrent: 12,
    });
    assert.match(result.content[0]!.text, /dsh: available codex-cli 0\.177\.4/);
    assert.doesNotMatch(result.content[0]!.text, /vcodex-cli/);
    assert.match(result.content[0]!.text, /codex: available v0\.177\.4/);
  });

  it('sadock_wait cancel:true stops a running attempt and leaves it cancelled', async (t) => {
    const { client, homeDir, stopped } = await bridge(t, 'codex', {}, 5_000);
    const jobId = await runningJob(t, client, homeDir);
    const args = { job_ids: [jobId] };
    success(await call(client, 'sadock_wait', { ...args, cancel: true }));
    const result = success(await call(client, 'sadock_wait', { ...args, wait_timeout_sec: 5 }));
    assert.deepEqual(stopped, [jobId]);
    assert.partialDeepStrictEqual(result, {
      all_terminal: true, all_succeeded: false, jobs: [{ job_id: jobId, status: 'cancelled' }],
    });
  });

  it('app_thread_detail and sadock_detail expose the full prompt, the untruncated answer and the log lines', async (t) => {
    const logMarker = 'sadock-log-marker-7f31';
    const finalAnswer = `<<answer-start>>${'the transcript is complete. '.repeat(24)}<<answer-end>>`;
    assert.ok(finalAnswer.length > 400);
    const script: DriverScript = {
      finalAnswer,
      sessionId: 'session-mcp-thread',
      logLines: [
        JSON.stringify({ type: 'thinking', text: 'Thinking about the request.' }),
        JSON.stringify({ type: 'tool_call', callId: 'call-1', tool: 'bash', input: { command: 'echo hello' } }),
        JSON.stringify({ type: 'tool_result', callId: 'call-1', result: logMarker }),
      ],
    };
    const { client, homeDir } = await bridge(t, 'agy', {}, 0, ['dsh', 'codex'], script);
    const prompt = 'Summarize the transcript of this thread in one line.';
    const dispatched = success(await call(client, 'sadock_dispatch', singleTaskArgs(homeDir, {
      name: 'thread-turn-1', prompt, idempotency_key: 'thread-detail-key',
    })));
    const jobs = dispatched.jobs;
    assert.ok(Array.isArray(jobs) && jobs.length === 1);
    const job = jobs[0] as { job_id: unknown; status: unknown };
    assert.equal(job.status, 'succeeded');
    assert.equal(typeof job.job_id, 'string');
    const jobId = job.job_id;

    // sadock_detail: the structured content and the text both carry the complete prompt and answer.
    const detailResult = await call(client, 'sadock_detail', { job_id: jobId });
    const detail = success(detailResult);
    assert.equal(detail.prompt, prompt);
    assert.equal(detail.final_answer, finalAnswer);
    const detailLogs = detail.logs;
    assert.ok(Array.isArray(detailLogs) && detailLogs.some((entry) => JSON.stringify(entry).includes(logMarker)));
    const detailText = text(detailResult);
    assert.ok(detailText.includes(`Prompt:\n${prompt}`), detailText);
    assert.ok(detailText.includes(`Final answer:\n${finalAnswer}`), detailText);
    assert.ok(detailText.includes(logMarker), detailText);

    // app_thread_detail: schema-valid thread view whose first turn keeps the same prompt, answer and steps.
    const threadResult = await call(client, 'app_thread_detail', { job_id: jobId });
    const thread = AppThreadDetailOutputSchema.parse(success(threadResult));
    assert.deepEqual(
      [thread.focus_job_id, thread.engine, thread.session_id, thread.total_turns, thread.has_more_turns],
      [jobId, 'dsh', 'session-mcp-thread', 1, false],
    );
    const turn = thread.turns[0];
    assert.ok(turn);
    assert.equal(turn.job_id, jobId);
    assert.equal(turn.prompt, prompt);
    assert.equal(turn.final_answer, finalAnswer);
    assert.deepEqual(turn.steps.map((step) => [step.kind, step.title, step.status ?? null]), [
      ['thinking', 'Thinking', null],
      ['tool_call', 'bash', 'completed'],
    ]);
    assert.equal(turn.steps[1]?.tool_output, logMarker);
    const threadText = text(threadResult);
    assert.ok(threadText.includes(`Prompt: ${prompt}`), threadText);
    // The thread overview shortens long answers to one line; the complete text stays available from sadock_detail.
    assert.ok(threadText.includes(finalAnswer.slice(0, 200)) && !threadText.includes(finalAnswer), threadText);

    // An unknown job is reported through the stable error envelope.
    const missing = await call(client, 'app_thread_detail', { job_id: 'no-such-job' });
    assert.equal(missing.isError, true);
    assert.equal(JSON.parse(text(missing)).code, 'NOT_FOUND');
  });

  it('dispatch and dashboard return only the bare URL and never the daemon token', async (t) => {
    const { client, daemon, homeDir } = await bridge(t, 'agy');
    const url = `http://127.0.0.1:${daemon.info.port}/`;
    const dispatched = await call(client, 'sadock_dispatch', dispatchArgs(homeDir, 'codex', 5));
    assert.equal(success(dispatched).all_succeeded, true);
    for (const result of [dispatched, await call(client, 'sadock_dashboard', {})]) {
      assert.equal(JSON.stringify(result.content).includes(daemon.token), false);
      assert.equal(JSON.stringify(success(result)).includes(daemon.token), false);
      assert.equal(result.structuredContent?.dashboard_url, url);
      assert.deepEqual(text(result).match(/http:\/\/127\.0\.0\.1:\d+\S*/g), [url]);
    }
  });
});

async function cli(homeDir: string, args: string[], bindings: Partial<CliDaemonBindings> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCliAsync([...args, `--home=${homeDir}`], {
    stdout: (line) => out.push(line), stderr: (line) => err.push(line),
  }, bindings, {});
  assert.deepEqual(err, []);
  assert.equal(code, 0);
  return out.join('\n');
}

describe('runCliAsync with a temporary --home', () => {
  it('config show reflects set-bin and --clear across calls', async (t) => {
    const homeDir = mkdtempSync(join(tmpdir(), 'sadock-config-'));
    t.after(() => rmSync(homeDir, { recursive: true, force: true }));
    const show = async () => JSON.parse(await cli(homeDir, ['config', 'show']));
    const initial = await show();
    assert.deepEqual(initial.engines_bin, {});
    const bin = join(homeDir, 'custom bin', 'dsh');
    const update = await cli(homeDir, ['config', 'set-bin', 'dsh', bin]);
    assert.ok(update.includes(`Updated dsh binary override to ${bin}`));
    const updated = await show();
    assert.deepEqual(updated.engines_bin, { dsh: bin });
    assert.equal(updated.config_version, initial.config_version + 1);
    assert.match(await cli(homeDir, ['config', 'set-bin', 'dsh', '--clear']), /^Cleared dsh/);
    const cleared = await show();
    assert.deepEqual(cleared.engines_bin, {});
    assert.equal(cleared.config_version, updated.config_version + 1);
  });

  it('ui --no-open prints a bare URL and a code redeemable exactly once', async (t) => {
    const { daemon, homeDir, rpc } = await startFixture(t);
    const openExternalUrl = t.mock.fn(async () => {});
    const output = await cli(homeDir, ['ui', '--no-open'], {
      async ensureDaemonRunning(options) {
        assert.equal(options?.homeDir, homeDir);
        return rpc;
      },
      openExternalUrl,
    });
    assert.equal(openExternalUrl.mock.callCount(), 0);
    assert.equal(output.includes(daemon.token), false);
    const match = /Dashboard URL: (http:\/\/127\.0\.0\.1:\d+\/)\n一次性备用口令 \/ One-time fallback code \(\d+s\): (\S+)$/.exec(output);
    assert.ok(match?.[1] && match[2]);
    const url = match[1];
    assert.equal(url, daemon.info.base_url);
    const exchange = () => fetch(new URL(DAEMON_ROUTES.AUTH_EXCHANGE, url), {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: new URL(url).origin },
      body: JSON.stringify({ code: match[2] }),
    });
    const first = await exchange();
    assert.equal(first.status, 200);
    const body: unknown = await first.json();
    assert.ok(body && typeof body === 'object' && 'token' in body && body.token === daemon.token);
    const second = await exchange();
    assert.equal(second.status, 401);
    assert.equal((await second.text()).includes(daemon.token), false);
  });
});
