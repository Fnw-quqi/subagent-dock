import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import {
  AppThreadDetailOutputSchema,
  JsonlLedgerStore,
  MAX_STRUCTURED_CONTENT_BYTES,
  MockEngineDriver,
  SadockError,
  YamlConfigStore,
  createSadockOrchestrator,
  extractTranscriptSteps,
  resolveHomePaths,
  type AppThreadDetailResponse,
  type BatchRecord,
  type ChannelRule,
  type IConfigStore,
  type InternalEngineKind,
  type JobAttemptRecord,
  type JobLogEntry,
  type JobRecord,
  type MockAttemptScript,
  type SadockErrorCode,
  type SadockOrchestrator,
  type TranscriptStep,
} from '../../src/index.js';

/** Payload size measured the way the structured-content limit is enforced. */
function byteSize(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

async function expectSadockError(operation: Promise<unknown>, code: SadockErrorCode): Promise<void> {
  await assert.rejects(operation, (error: unknown) => error instanceof SadockError && error.code === code);
}

const T0 = Date.parse('2026-01-01T00:00:00.000Z');
const at = (minutes: number): string => new Date(T0 + minutes * 60_000).toISOString();
const jsonLine = (value: unknown): string => JSON.stringify(value);

describe('JsonlLedgerStore.listJobsBySession', () => {
  const ALPHA = 'session-alpha';
  const BETA = 'session-beta';

  function turnJob(jobId: string, engine: InternalEngineKind, sessionId: string | undefined, createdAt: string): JobRecord {
    return {
      job_id: jobId,
      batch_id: `batch-${jobId}`,
      idempotency_key: `key-${jobId}`,
      request_fingerprint: `fingerprint-${jobId}`,
      name: `turn ${jobId}`,
      engine,
      model: 'test-model',
      channel: 'test-channel',
      status: 'queued',
      permission_mode: 'read-only',
      readonly_tier: 1,
      state_version: 0,
      prompt: `prompt of ${jobId}`,
      cwd: tmpdir(),
      cancel_tombstone: false,
      nesting_depth: 0,
      created_at: createdAt,
      updated_at: createdAt,
      modified_files: [],
      write_paths: [],
      attempts: [],
      ...(sessionId === undefined ? {} : { session_id: sessionId }),
    };
  }

  async function admit(store: JsonlLedgerStore, jobs: readonly JobRecord[]): Promise<void> {
    const first = jobs[0];
    assert.ok(first);
    const batch: BatchRecord = {
      batch_id: first.batch_id, created_at: first.created_at, host: 'agy', job_ids: jobs.map((job) => job.job_id),
    };
    const admitted = await store.admitBatch(batch, jobs);
    assert.deepEqual(admitted.jobs.map((job) => job.job_id), batch.job_ids);
  }

  const turnIds = async (store: JsonlLedgerStore, engine: InternalEngineKind, sessionId: string): Promise<string[]> =>
    (await store.listJobsBySession(engine, sessionId)).map((job) => job.job_id);

  async function openLedger(t: TestContext): Promise<{ store: JsonlLedgerStore; dir: string }> {
    const dir = mkdtempSync(join(tmpdir(), 'sadock-session-chain-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const store = new JsonlLedgerStore(dir);
    await store.init();
    return { store, dir };
  }

  it('chains one engine + session_id by created_at and never mixes engines, sessions or session-less jobs', async (t) => {
    const { store, dir } = await openLedger(t);
    const a = turnJob('job-a', 'dsh', ALPHA, at(1));
    const b = turnJob('job-b', 'dsh', ALPHA, at(2));
    const c = turnJob('job-c', 'dsh', ALPHA, at(3));
    const otherSession = turnJob('job-beta', 'dsh', BETA, at(30));
    const otherEngine = turnJob('job-codex', 'codex', ALPHA, at(2));
    const thirdEngine = turnJob('job-mock', 'mock', ALPHA, at(1));
    const withoutSession = turnJob('job-loner', 'dsh', undefined, at(4));

    // Admitted newest-first and interleaved: the chain order must come from created_at, not arrival.
    await admit(store, [c, otherSession, otherEngine]);
    await admit(store, [b, withoutSession, thirdEngine]);
    await admit(store, [a]);

    assert.deepEqual(await turnIds(store, 'dsh', ALPHA), ['job-a', 'job-b', 'job-c']);
    assert.deepEqual(await turnIds(store, 'dsh', BETA), ['job-beta']);
    assert.deepEqual(await turnIds(store, 'codex', ALPHA), ['job-codex']);
    assert.deepEqual(await turnIds(store, 'mock', ALPHA), ['job-mock']);
    assert.deepEqual(await store.listJobsBySession('dsh', 'never-seen'), []);

    // The chain survives a reopen: it is derived from the persisted records, not an in-memory index.
    const reopened = new JsonlLedgerStore(dir);
    await reopened.init();
    assert.deepEqual(await turnIds(reopened, 'dsh', ALPHA), ['job-a', 'job-b', 'job-c']);

    // Returned records are copies: a caller mutating one never rewrites the ledger.
    const first = (await store.listJobsBySession('dsh', ALPHA))[0];
    assert.ok(first);
    (first as { prompt: string }).prompt = 'mutated by the caller';
    assert.equal((await store.listJobsBySession('dsh', ALPHA))[0]?.prompt, 'prompt of job-a');

    // A session assigned later by compare-and-swap joins the chain at once, in time order.
    assert.ok(await store.casJob('job-loner', 0, { to: 'running', patch: { session_id: ALPHA } }));
    assert.deepEqual(await turnIds(store, 'dsh', ALPHA), ['job-a', 'job-b', 'job-c', 'job-loner']);
  });
});

describe('extractTranscriptSteps', () => {
  type StepView = Pick<TranscriptStep, 'kind' | 'title' | 'status' | 'tool_name' | 'tool_output' | 'summary' | 'attempt'>;
  const VIEW_FIELDS = ['kind', 'title', 'status', 'tool_name', 'tool_output', 'summary', 'attempt'] as const;

  /** Drops incidental fields (id, ts, raw tool_input) so expectations name only the transcript contract. */
  function view(step: TranscriptStep): Partial<StepView> {
    return Object.fromEntries(VIEW_FIELDS.filter((field) => step[field] !== undefined).map((field) => [field, step[field]]));
  }

  function logEntry(seq: number, ts: string, text: string): JobLogEntry {
    return { seq, ts, stream: 'stdout', text };
  }

  function logEntries(texts: readonly string[]): JobLogEntry[] {
    return texts.map((text, index) => logEntry(index + 1, new Date(T0 + index).toISOString(), text));
  }

  function assertDistinctStepIds(steps: readonly TranscriptStep[]): void {
    assert.ok(steps.length > 0 && steps.every((step) => step.id.length > 0));
    assert.equal(new Set(steps.map((step) => step.id)).size, steps.length);
  }

  function parsedToolInputs(steps: readonly TranscriptStep[]): unknown[] {
    return steps.map((step) => (step.tool_input === undefined ? undefined : JSON.parse(step.tool_input)));
  }

  function attemptRecord(attempt: number, startedAt: string): JobAttemptRecord {
    return {
      status: 'running',
      attempt,
      started_at: startedAt,
      reason: 'STREAM_IDLE',
      progress_made: false,
      side_effect_evidence: { kind: 'none', tool_call_count: 0, stream_complete: false },
    };
  }

  it('pairs DSH --json tool calls with their results, keeps thinking blocks and skips noise lines', () => {
    const dshLines = [
      'DSH 0.4.1 headless session started', // plain text
      '   ', // blank
      '{this is not json', // malformed JSON
      '[1, 2, 3]', // JSON, but not an event
      jsonLine({ type: 7 }), // non-string discriminator
      jsonLine({ type: 'thinking', text: 'List the files first.\n\nThen read the config.' }),
      jsonLine({ type: 'tool_call', callId: 'call-1', tool: 'bash', input: { command: 'ls -la' } }),
      jsonLine({ type: 'tool_result', callId: 'call-1', result: 'a.txt\nb.txt' }),
      jsonLine({ type: 'tool_result', callId: 'call-orphan', result: 'no matching call' }),
      jsonLine({ type: 'tool_call', id: 'call-2', name: 'read_file', arguments: { path: 'a.txt' } }),
      jsonLine({ type: 'tool_result', call_id: 'call-2', output: 'ENOENT: a.txt', isError: true }),
      jsonLine({ type: 'tool_call', tool_name: 'web_search', input: { query: 'subagent dock' } }),
    ];
    const { steps, truncated } = extractTranscriptSteps('dsh', logEntries(dshLines));

    assert.equal(truncated, false);
    assertDistinctStepIds(steps);
    assert.deepEqual(steps.map(view), [
      { kind: 'thinking', title: 'Thinking', summary: 'List the files first. Then read the config.' },
      { kind: 'tool_call', title: 'bash', tool_name: 'bash', status: 'completed', tool_output: 'a.txt\nb.txt' },
      { kind: 'tool_call', title: 'read_file', tool_name: 'read_file', status: 'failed', tool_output: 'ENOENT: a.txt' },
      { kind: 'tool_call', title: 'web_search', tool_name: 'web_search', status: 'running' },
    ]);
    assert.deepEqual(parsedToolInputs(steps), [
      undefined,
      { command: 'ls -la' },
      { path: 'a.txt' },
      { query: 'subagent dock' },
    ]);
    assert.ok(steps.every((step) => step.attempt === undefined && step.truncated === undefined));

    // The same events arriving as one multi-line block produce the same transcript.
    const block = [logEntry(1, new Date(T0).toISOString(), dshLines.join('\n'))];
    assert.deepEqual(extractTranscriptSteps('dsh', block).steps.map(view), steps.map(view));
  });

  it('merges Codex item.started / item.completed pairs into reasoning and tool steps', () => {
    const codexLines = [
      jsonLine({ type: 'thread.started', thread_id: 'thr_1' }),
      jsonLine({ type: 'turn.started' }),
      jsonLine({ type: 'item.started', item: { id: 'rs_0', type: 'agent_reasoning', summary: [] } }),
      jsonLine({ type: 'item.completed', item: { id: 'rs_0', type: 'agent_reasoning', text: 'Check the config before listing files.' } }),
      jsonLine({ type: 'item.started', item: { id: 'cmd_0', type: 'command_execution', command: ['ls', '-la'], cwd: '/repo' } }),
      jsonLine({ type: 'item.completed', item: { id: 'cmd_0', type: 'command_execution', command: ['ls', '-la'], aggregated_output: 'a.txt\nb.txt', exit_code: 0, status: 'completed' } }),
      jsonLine({ type: 'item.started', item: { id: 'cmd_1', type: 'command_execution', command: ['false'] } }),
      jsonLine({ type: 'item.failed', item: { id: 'cmd_1', type: 'command_execution', command: ['false'], aggregated_output: 'boom', exit_code: 1 } }),
      jsonLine({ type: 'item.completed', item: { id: 'mcp_0', type: 'mcp_tool_call', tool: 'sadock_wait', arguments: { job_ids: ['job-1'] }, result: { content: [{ type: 'text', text: 'all terminal' }] }, status: 'completed' } }),
      jsonLine({ id: 'evt_msg_1', msg: { type: 'exec_command_begin', call_id: 'call_msg_1', command: ['pwd'] } }),
      jsonLine({ id: 'evt_msg_2', msg: { type: 'exec_command_end', call_id: 'call_msg_1', aggregated_output: '/repo', exit_code: 0 } }),
      jsonLine({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } }),
      'plain progress line that is not JSON',
    ];
    const { steps, truncated } = extractTranscriptSteps('codex', logEntries(codexLines));

    assert.equal(truncated, false);
    assertDistinctStepIds(steps);
    assert.deepEqual(steps.map(view), [
      { kind: 'thinking', title: 'Reasoning', summary: 'Check the config before listing files.' },
      { kind: 'tool_call', title: 'command_execution', tool_name: 'command_execution', status: 'completed', tool_output: 'a.txt\nb.txt\nexit_code: 0' },
      { kind: 'tool_call', title: 'command_execution', tool_name: 'command_execution', status: 'failed', tool_output: 'boom\nexit_code: 1' },
      { kind: 'tool_call', title: 'sadock_wait', tool_name: 'sadock_wait', status: 'completed', tool_output: 'all terminal' },
      { kind: 'tool_call', title: 'exec_command', tool_name: 'exec_command', status: 'completed', tool_output: '/repo\nexit_code: 0' },
    ]);
    // A shell command keeps its command line as written; an MCP call keeps its JSON arguments.
    assert.deepEqual(steps.slice(1, 3).map((step) => step.tool_input), ['ls -la', 'false']);
    assert.equal(steps[4]?.tool_input, 'pwd');
    assert.deepEqual(JSON.parse(steps[3]?.tool_input ?? 'null'), { job_ids: ['job-1'] });
  });

  it('marks a retry with an attempt_switch step and never pairs calls across attempts', () => {
    const attempts = [attemptRecord(1, '2026-01-01T00:00:01.000Z'), attemptRecord(2, '2026-01-01T00:01:00.000Z')];
    const retryLines = [
      ['2026-01-01T00:00:05.000Z', jsonLine({ type: 'tool_call', callId: 'call-1', tool: 'bash', input: { command: 'first' } })],
      ['2026-01-01T00:00:06.000Z', jsonLine({ type: 'thinking', text: 'Stream died mid-call.' })],
      ['2026-01-01T00:01:05.000Z', jsonLine({ type: 'tool_result', callId: 'call-1', result: 'late result from the dead stream' })],
      ['2026-01-01T00:01:06.000Z', jsonLine({ type: 'tool_call', callId: 'call-1', tool: 'bash', input: { command: 'second' } })],
      ['2026-01-01T00:01:07.000Z', jsonLine({ type: 'tool_result', callId: 'call-1', result: 'ok' })],
    ] as const;
    const entries = retryLines.map(([ts, text], index) => logEntry(index + 1, ts, text));
    const { steps, truncated } = extractTranscriptSteps('dsh', entries, attempts);

    assert.equal(truncated, false);
    assertDistinctStepIds(steps);
    assert.deepEqual(steps.map(view), [
      { kind: 'tool_call', title: 'bash', tool_name: 'bash', status: 'running', attempt: 1 },
      { kind: 'thinking', title: 'Thinking', summary: 'Stream died mid-call.', attempt: 1 },
      { kind: 'attempt_switch', title: 'Attempt #2 (STREAM_IDLE)', status: 'info', attempt: 2 },
      { kind: 'tool_call', title: 'bash', tool_name: 'bash', status: 'completed', tool_output: 'ok', attempt: 2 },
    ]);
    assert.deepEqual(parsedToolInputs(steps), [{ command: 'first' }, undefined, undefined, { command: 'second' }]);
    assert.equal(steps[2]?.ts, '2026-01-01T00:01:00.000Z');

    // A single attempt has no retry marker; without attempt records there is no attempt field at all.
    const firstOnly = extractTranscriptSteps('dsh', entries, [attempts[0]!]).steps;
    assert.ok(firstOnly.length > 0 && firstOnly.every((step) => step.kind !== 'attempt_switch'));
    assert.ok(extractTranscriptSteps('dsh', entries).steps.every((step) => step.attempt === undefined));
  });

  it('bounds the transcript: later calls set truncated while a late result can still finish a visible call', () => {
    const calls = Array.from({ length: 70 }, (_, index) =>
      jsonLine({ type: 'tool_call', callId: `call-${index}`, tool: 'bash', input: { command: `cmd ${index}` } }));
    const entries = logEntries([...calls, jsonLine({ type: 'tool_result', callId: 'call-0', result: 'x'.repeat(5_000) })]);
    const { steps, truncated } = extractTranscriptSteps('dsh', entries);

    assert.equal(truncated, true);
    assert.equal(steps.length, 64);
    assertDistinctStepIds(steps);
    const first = steps[0];
    assert.ok(first);
    assert.equal(first.status, 'completed');
    assert.equal(first.truncated, true);
    assert.ok(first.tool_output !== undefined && first.tool_output.length <= 1_200 && first.tool_output.startsWith('xxxx'));
    assert.equal(first.tool_output?.endsWith('…'), false);
    assert.equal(steps[63]?.kind, 'tool_call');
  });
});

describe('SadockOrchestrator.appThreadDetail', () => {
  const SESSION = 'session-thread-alpha';
  const TOOL_LINES = [
    jsonLine({ type: 'thinking', text: 'Inspect the workspace before changing anything.' }),
    jsonLine({ type: 'tool_call', callId: 'call-1', tool: 'bash', input: { command: 'pwd' } }),
    jsonLine({ type: 'tool_result', callId: 'call-1', result: '/workspace' }),
  ];

  function turnScript(
    model: string,
    answer: string,
    options: { readonly sessionId?: string; readonly logs?: readonly string[] } = {},
  ): MockAttemptScript {
    return {
      model,
      ...(options.logs === undefined ? {} : { logs: options.logs }),
      result: {
        ok: true,
        progress_made: true,
        final_answer: answer,
        ...(options.sessionId === undefined ? {} : { session_id: options.sessionId }),
      },
    };
  }

  async function startOrchestrator(t: TestContext, scripts: readonly MockAttemptScript[]) {
    const root = mkdtempSync(join(tmpdir(), 'sadock-thread-detail-'));
    const homePaths = resolveHomePaths(root);
    const base = new YamlConfigStore(homePaths);
    const configStore: IConfigStore = {
      get configPath(): string {
        return base.configPath;
      },
      load: async () => {
        const config = await base.load();
        const template = (Object.values(config.channels)[0] ?? { max_concurrent: 4 }) as ChannelRule;
        return { ...config, allowlist: [], channels: { mock: { ...template, max_concurrent: 4, fallback_models: [] } } };
      },
      saveUiPatch: (version, patch) => base.saveUiPatch(version, patch),
      setEngineBin: (engine, path) => base.setEngineBin(engine, path),
      toUiView: (config, engines) => base.toUiView(config, engines),
    };
    const { orchestrator } = createSadockOrchestrator({
      homePaths,
      configStore,
      drivers: [new MockEngineDriver({ scripts })],
      allowMockEngine: true,
      isProcessAlive: async () => false,
    });
    t.after(async () => {
      await orchestrator.shutdown();
      rmSync(root, { recursive: true, force: true });
    });
    return { orchestrator, root };
  }

  async function dispatchTurn(orchestrator: SadockOrchestrator, cwd: string, model: string, prompt: string): Promise<string> {
    const response = await orchestrator.dispatchInternal({
      trust: { host: 'agy', env_depth: 0 },
      wait_timeout_sec: 20,
      tasks: [{ name: model, engine: 'mock', model, prompt, cwd, permission_mode: 'read-only', idempotency_key: `thread-detail-${model}` }],
    });
    const job = response.jobs[0];
    assert.ok(job, `${model}: dispatch must report the job`);
    assert.equal(job.status, 'succeeded', `${model}: ${job.error_code ?? ''} ${job.error_message ?? ''}`);
    return job.job_id;
  }

  it('chains the turns of one session in order and pages them with turn_offset / max_turns', async (t) => {
    const { orchestrator, root } = await startOrchestrator(t, [
      turnScript('turn-1', 'answer one', { sessionId: SESSION, logs: TOOL_LINES }),
      turnScript('turn-2', 'answer two', { sessionId: SESSION }),
      turnScript('turn-3', 'answer three', { sessionId: SESSION }),
      turnScript('parallel', 'answer from another session', { sessionId: 'session-thread-beta' }),
      turnScript('standalone', 'answer without a session'),
    ]);
    const turn1 = await dispatchTurn(orchestrator, root, 'turn-1', 'prompt for turn-1');
    const turn2 = await dispatchTurn(orchestrator, root, 'turn-2', 'prompt for turn-2');
    const turn3 = await dispatchTurn(orchestrator, root, 'turn-3', 'prompt for turn-3');
    const parallel = await dispatchTurn(orchestrator, root, 'parallel', 'prompt for parallel');
    const standalone = await dispatchTurn(orchestrator, root, 'standalone', 'prompt for standalone');

    const firstPage = AppThreadDetailOutputSchema.parse(await orchestrator.appThreadDetail({ job_id: turn3, max_turns: 2 }));
    assert.deepEqual(
      [firstPage.focus_job_id, firstPage.engine, firstPage.session_id, firstPage.total_turns, firstPage.turn_offset, firstPage.has_more_turns],
      [turn3, 'dsh', SESSION, 3, 0, true],
    );
    assert.deepEqual(firstPage.turns.map((turn) => [turn.turn_index, turn.job_id, turn.name, turn.status]), [
      [1, turn1, 'turn-1', 'succeeded'],
      [2, turn2, 'turn-2', 'succeeded'],
    ]);
    const first = firstPage.turns[0];
    assert.ok(first);
    assert.equal(first.prompt, 'prompt for turn-1');
    assert.equal(first.final_answer, 'answer one');
    assert.equal(first.session_id, SESSION);
    assert.equal(first.attempts_count, 1);
    assert.equal(first.steps_truncated, false);
    assert.deepEqual(first.steps.map((step) => [step.kind, step.title, step.status ?? null, step.summary ?? step.tool_output ?? null]), [
      ['thinking', 'Thinking', null, 'Inspect the workspace before changing anything.'],
      ['tool_call', 'bash', 'completed', '/workspace'],
    ]);
    assert.deepEqual(first.steps.map((step) => JSON.parse(step.tool_input ?? 'null')), [null, { command: 'pwd' }]);

    // The next page starts after the returned turns and reports the end of the thread.
    const secondPage = AppThreadDetailOutputSchema.parse(await orchestrator.appThreadDetail({ job_id: turn3, turn_offset: 2 }));
    assert.deepEqual(
      [secondPage.turn_offset, secondPage.total_turns, secondPage.has_more_turns, secondPage.turns.map((turn) => turn.turn_index)],
      [2, 3, false, [3]],
    );
    assert.equal(secondPage.turns[0]?.job_id, turn3);

    // Any turn of the chain resolves to the same whole thread.
    const fromStart = await orchestrator.appThreadDetail({ job_id: turn1 });
    assert.deepEqual(fromStart.turns.map((turn) => turn.job_id), [turn1, turn2, turn3]);

    // Other sessions and session-less jobs never leak into the chain.
    const other = AppThreadDetailOutputSchema.parse(await orchestrator.appThreadDetail({ job_id: parallel }));
    assert.deepEqual([other.session_id, other.total_turns, other.turns.map((turn) => turn.job_id)], ['session-thread-beta', 1, [parallel]]);
    const alone = AppThreadDetailOutputSchema.parse(await orchestrator.appThreadDetail({ job_id: standalone }));
    assert.deepEqual([alone.total_turns, alone.has_more_turns, alone.turns.map((turn) => turn.job_id)], [1, false, [standalone]]);

    await expectSadockError(orchestrator.appThreadDetail({ job_id: 'no-such-job' }), 'NOT_FOUND');
    for (const invalid of [{ max_turns: 25 }, { max_turns: 0 }, { turn_offset: -1 }]) {
      await expectSadockError(orchestrator.appThreadDetail({ job_id: turn3, ...invalid }), 'INVALID_ARGUMENT');
    }
  });

  it('keeps a 150 KiB prompt and a 100 KiB answer under the 128 KiB limit and flags both as truncated', async (t) => {
    const { orchestrator, root } = await startOrchestrator(t, [turnScript('huge', 'x'.repeat(100 * 1024))]);
    const hugePrompt = '说明'.repeat(25_600); // 153,600 UTF-8 bytes = 150 KiB
    const hugeAnswer = 'x'.repeat(100 * 1024);
    assert.ok(byteSize(hugePrompt) > MAX_STRUCTURED_CONTENT_BYTES);
    const jobId = await dispatchTurn(orchestrator, root, 'huge', hugePrompt);

    const raw = await orchestrator.appThreadDetail({ job_id: jobId });
    assert.ok(byteSize(raw) < MAX_STRUCTURED_CONTENT_BYTES);
    const turn = AppThreadDetailOutputSchema.parse(raw).turns[0];
    assert.ok(turn);
    assert.deepEqual([turn.job_id, turn.prompt_truncated, turn.final_answer_truncated], [jobId, true, true]);
    assert.ok(turn.prompt.startsWith('说明') && turn.prompt.length < hugePrompt.length && byteSize(turn.prompt) < 32 * 1024);
    const answer = turn.final_answer ?? '';
    assert.ok(answer.startsWith('xxxx') && answer.length < hugeAnswer.length && byteSize(answer) < 32 * 1024);
    assert.equal(JSON.stringify(raw).includes(hugePrompt), false);
  });

  it('drops whole turns from the tail (has_more_turns) so that every page stays under the limit', async (t) => {
    const models = Array.from({ length: 10 }, (_, index) => `turn-${index + 1}`);
    const { orchestrator, root } = await startOrchestrator(t, models.map((model) => turnScript(model, `answer ${model}`, { sessionId: SESSION })));
    const hugePrompt = '说明'.repeat(25_600);
    const jobIds: string[] = [];
    for (const model of models) jobIds.push(await dispatchTurn(orchestrator, root, model, hugePrompt));
    const focus = jobIds[0];
    assert.ok(focus);

    const seen: string[] = [];
    const pages: AppThreadDetailResponse[] = [];
    for (let offset = 0; ; ) {
      const page = AppThreadDetailOutputSchema.parse(await orchestrator.appThreadDetail({ job_id: focus, turn_offset: offset }));
      assert.ok(byteSize(page) < MAX_STRUCTURED_CONTENT_BYTES);
      assert.ok(page.turns.length > 0, 'a page must always return at least one turn');
      seen.push(...page.turns.map((turn) => turn.job_id));
      pages.push(page);
      if (!page.has_more_turns) break;
      offset += page.turns.length;
      assert.ok(offset <= jobIds.length, 'pagination must terminate');
    }

    assert.deepEqual(seen, jobIds);
    assert.equal(pages[0]?.turns.some((turn) => turn.prompt_truncated === true), true);
    assert.ok(pages.length >= 2, 'ten 150 KiB turns cannot fit into a single response');
  });
});
