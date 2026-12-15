/** M2 Wave 2 red-team station #6: retry tracks, single-writer lock and breaker freeze of SadockOrchestrator.
 * Real ledger/config/scheduler/breaker on a throwaway home; virtual clock, so retry delays are observed instead of
 * waited out; engine exits are test-controlled through MockEngineDriver. */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { MockEngineDriver, type MockResultFactory } from '../../src/core/mock-engine-driver.js';
import {
  DEFAULT_CONTENTION_RETRY_DELAY_MS, ERROR_TAXONOMY, MAX_BACKOFF_R_BUDGET_MS, SadockError, TwoLevelSlotScheduler, YamlConfigStore, createSadockOrchestrator, isTerminalStatus,
  computeRequestFingerprint, resolveHomePaths, type ChannelRule, type DispatchResponse, type EngineAttemptContext, type EngineAttemptOutcome, type IConfigStore, type IClock, type IEngineDriver,
  type InternalDispatchRequest, type JobStatus, type JobSummaryView, type PermissionMode, type SadockConfig, type SadockErrorCode, type SadockOrchestrator, type SideEffectEvidence,
   type DiscoveredModelDescriptor, type InternalEngineKind, type TimerHandle, type WaitResponse,
} from '../../src/index.js';

/** Timers fire only when a test advances time. */
class FakeClock implements IClock {
  now = Date.UTC(2026, 0, 1);
  private order = 0;
  private timers: { due: number; order: number; alive: boolean; cb: () => void }[] = [];
  nowMs(): number { return this.now; }
  nowIso(): string { return new Date(this.now).toISOString(); }
  setTimer(ms: number, cb: () => void): TimerHandle {
    const timer = { due: this.now + ms, order: this.order++, alive: true, cb };
    this.timers.push(timer);
    return { cancel: () => { timer.alive = false; } };
  }
  /** Fires every timer up to `now + ms` in due order, draining the actor after each one. */
  async advance(ms: number, drain: () => Promise<void>): Promise<void> {
    const limit = this.now + ms;
    for (let guard = 0; guard < 256; guard++) {
      const next = this.timers.filter(t => t.alive && t.due <= limit).sort((a, b) => a.due - b.due || a.order - b.order)[0];
      if (!next) { this.now = limit; return; }
      next.alive = false; this.now = next.due;
      next.cb();
      await drain();
    }
    assert.fail('timer chain never drained');
  }
}
interface Deferred<T> { promise: Promise<T>; resolve(value: T): void }
const deferred = <T>(): Deferred<T> => { let resolve!: (value: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { promise, resolve }; };
const tick = (): Promise<void> => new Promise(resolve => setImmediate(resolve));
const sub = (parent: string, name: string): string => { const path = join(parent, name); mkdirSync(path, { recursive: true }); return path; };
const evidence = (kind: string, tool_call_count = 0): SideEffectEvidence => ({ kind, tool_call_count, stream_complete: false } as unknown as SideEffectEvidence);
const failed = (error_code: SadockErrorCode, extra: Partial<EngineAttemptOutcome> = {}): EngineAttemptOutcome =>
  ({ modified_files: [], progress_made: false, side_effect_evidence: evidence('none'), ...extra, ok: false, error_code, error_message: error_code });
const DONE: EngineAttemptOutcome = { ok: true, modified_files: [], progress_made: true, side_effect_evidence: evidence('none') };
const TRUST = { host: 'legacy', env_depth: 0 } as const;
let seq = 0;
const task = (cwd: string, mode: PermissionMode, patch: Record<string, unknown> = {}): Record<string, unknown> =>
  ({ name: `rt6-${++seq}`, prompt: 'red-team probe', cwd, model: `rt6-m${seq}`, engine: 'mock', idempotency_key: `rt6-key-${seq}`, permission_mode: mode, ...patch });
/** Internal dispatch = public dispatch plus test-only controls; same mailbox, scheduler and breaker path. */
const send = (orch: SadockOrchestrator, tasks: Record<string, unknown>[]): Promise<DispatchResponse> =>
  orch.dispatchInternal({ tasks, trust: TRUST, wait_timeout_sec: 0 } as unknown as InternalDispatchRequest);
const first = (jobs: { job_id: string }[]): string => jobs[0]!.job_id;
const views = async (orch: SadockOrchestrator, ...ids: string[]): Promise<JobSummaryView[]> => (await orch.wait({ job_ids: ids, wait_timeout_sec: 0 })).jobs;
const states = async (orch: SadockOrchestrator, ...ids: string[]): Promise<JobStatus[]> => (await views(orch, ...ids)).map(job => job.status);
const tracks = async (orch: SadockOrchestrator, id: string) => ((await orch.detail({ job_id: id, sections: ['attempts'] })).attempts ?? [])
  .map(attempt => [attempt.retry_class, attempt.reason, attempt.duration_ms] as const);
const cancel = (orch: SadockOrchestrator, ...ids: string[]): Promise<WaitResponse> => orch.wait({ job_ids: ids, cancel: true, wait_timeout_sec: 0 });
type ArmOptions = { config?: Partial<SadockConfig>; engine?: InternalEngineKind; modelDirectory?: readonly (string | Partial<DiscoveredModelDescriptor> & Pick<DiscoveredModelDescriptor, 'model'>)[] };

/** Real stores on a throwaway home; only the clock and the engine are substituted. Mock channel: `slots` wide, no fallback.
 * `release` unblocks anything the test parked before shutdown. */
async function arm(t: TestContext, maxTrackB: number, slots: number, result: MockResultFactory, wrap: (driver: IEngineDriver) => IEngineDriver = d => d, release: () => void = () => undefined, options: ArmOptions = {}) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'sadock-rt6-'));
  const homePaths = resolveHomePaths(dir);
  const store = new YamlConfigStore(homePaths);
  const seen: EngineAttemptContext[] = [];
  const clock = new FakeClock();
  const scheduler = new TwoLevelSlotScheduler();
  const configStore: IConfigStore = {
    get configPath(): string { return store.configPath; },
    load: async () => {
      const base = await store.load();
      const template = (Object.values(base.channels)[0] ?? { max_concurrent: 1 }) as ChannelRule;
      return { ...base, ...options.config, allowlist: options.config?.allowlist ?? [],
        global_max_concurrent: options.config?.global_max_concurrent ?? slots,
        strict_hard_sandbox: options.config?.strict_hard_sandbox ?? false,
        auto_resume: { ...base.auto_resume, ...options.config?.auto_resume, enabled: true, max_track_a_rounds: 2, max_track_b_retries: maxTrackB },
        channels: { mock: { ...template, max_concurrent: slots, fallback_models: [] }, ...options.config?.channels } };
    },
    saveUiPatch: (version, patch) => store.saveUiPatch(version, patch), setEngineBin: (engine, path) => store.setEngineBin(engine, path),
    toUiView: (config, engines) => store.toUiView(config, engines),
  };
  const engine = new MockEngineDriver({
    ...(options.engine === undefined ? {} : { engine: options.engine }),
    ...(options.modelDirectory === undefined ? {} : { modelDirectory: options.modelDirectory }),
    defaultScript: { result: ctx => { seen.push(ctx); return ctx.model === 'rt6-probe' ? DONE : result(ctx); } } });
  const mockEngine = options.engine && options.engine !== 'mock' ? new MockEngineDriver({ engine: 'mock' }) : undefined;
  const drivers = mockEngine ? [wrap(engine), mockEngine] : [wrap(engine)];
  const { orchestrator: orch } = createSadockOrchestrator({ homePaths, clock, configStore, scheduler, allowMockEngine: true, drivers });
  t.after(async () => { release(); await orch.shutdown(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, clock, orch, scheduler, seen, W: await writableMode(orch, sub(dir, 'probe')) };
}
let discovered: Promise<PermissionMode> | undefined;
/** Never guess a schema literal: the writable permission_mode is the first candidate the real schema admits. */
function writableMode(orch: SadockOrchestrator, cwd: string): Promise<PermissionMode> {
  return discovered ??= (async () => {
    for (const candidate of ['workspace-write', 'danger-full-access', 'read-write', 'write', 'full-access'] as PermissionMode[]) {
      const id = await send(orch, [task(cwd, candidate, { model: 'rt6-probe' })]).then(r => first(r.jobs), (error: unknown) => {
        if (error instanceof SadockError && error.code === 'INVALID_ARGUMENT') return undefined; // rejected by the schema: try the next one
        throw error;
      });
      if (id) return candidate;
    }
    return assert.fail('no writable permission_mode accepted by the schema');
  })();
}
/** Drains the actor: resolves once two consecutive snapshots carry the same version, i.e. no mailbox work is left. */
async function settle(orch: SadockOrchestrator): Promise<void> {
  for (let last = -1, turn = 0; turn < 500; turn++) {
    await tick();
    await tick();
    const version = (await orch.appSnapshot()).snapshot_version;
    if (version === last) return;
    last = version;
  }
  assert.fail('orchestrator never quiesced');
}
/** The HTTP status is asserted wherever the error or its taxonomy entry exposes one. */
async function rejects(promise: Promise<unknown>, code: SadockErrorCode, httpStatus: number): Promise<void> {
  const error = await promise.then(() => undefined, (caught: unknown) => caught) as SadockError;
  assert.ok(error instanceof SadockError && error.code === code, `expected SadockError ${code}, got ${String(error)}`);
  const numbers = [ERROR_TAXONOMY[code], error].map(holder => Object.values(holder ?? {})).flat().filter((value): value is number => typeof value === 'number');
  assert.ok(!numbers.length || numbers.includes(httpStatus), `${code} must map to HTTP ${httpStatus}`);
}

test('BackoffR sleeps 5s/15s/30s/60s with its slot freed; a writer without zero-side-effect proof never enters BackoffR', async (t) => {
  const holder = deferred<EngineAttemptOutcome>();
  const throttled = (proof: SideEffectEvidence, extra: Partial<EngineAttemptOutcome> = {}): EngineAttemptOutcome => failed('RATE_LIMIT', { side_effect_evidence: proof, ...extra });
  const { orch, scheduler, clock, W, dir } = await arm(t, 1, 1, ctx => ctx.model === 'holder' ? holder.promise : ctx.model === 'none' ? throttled(evidence('none'))
    : ctx.model === 'dirty' ? throttled(evidence('stream_terminated', 3), { session_id: 's-dirty' }) : throttled(evidence('rejected_before_turn')));
  const a = first((await send(orch, [task(sub(dir, 'wa'), W)])).jobs);
  await settle(orch);
  assert.deepEqual([await states(orch, a), await tracks(orch, a), scheduler.isActive(a)], [['backoff_r'], [['backoff_r', 'throttle_backoff', 5_000]], false]);
  const b = first((await send(orch, [task(sub(dir, 'wb'), W, { model: 'holder' })])).jobs);
  await settle(orch);
  assert.deepEqual(await states(orch, b), ['running'], 'another job uses the slot during the backoff');
  await clock.advance(4_999, () => settle(orch));
  assert.equal((await views(orch, a))[0]!.attempts_count, 1, 'no retry before 5s elapsed');
  await clock.advance(1, () => settle(orch));
  assert.deepEqual(await states(orch, a), ['queued'], 'wakes into the queue; the slot still belongs to the holder');
  holder.resolve(DONE);
  await settle(orch);
  for (const ms of [15_000, 30_000, 60_000]) await clock.advance(ms, () => settle(orch));
  for (let i = 0; i < 12 && !isTerminalStatus((await states(orch, a))[0]!); i++) await clock.advance(60_000, () => settle(orch));
  const final = (await views(orch, a))[0]!;
  assert.deepEqual([final.status, final.error_code], ['failed', 'RATE_LIMIT']);
  const sleeps = (await tracks(orch, a)).filter(track => track[0] === 'backoff_r').map(track => track[2] ?? 0);
  assert.deepEqual(sleeps.slice(0, 4), [5_000, 15_000, 30_000, 60_000]);
  assert.ok(sleeps.reduce((sum, ms) => sum + ms, 0) <= MAX_BACKOFF_R_BUDGET_MS, `backoff sleeps ${sleeps} exceed the budget`);
  const bare = first((await send(orch, [task(sub(dir, 'wn'), W, { model: 'none' })])).jobs);
  const dirty = first((await send(orch, [task(sub(dir, 'wd'), W, { model: 'dirty' })])).jobs);
  await settle(orch);
  assert.deepEqual([await states(orch, bare, dirty), (await tracks(orch, bare)).map(track => track[0]), (await tracks(orch, dirty)).map(track => track[0])],
    [['failed', 'retry_b'], [undefined], ['track_b']], 'no zero-side-effect proof: never BackoffR');
});

test('SESSION_BUSY: one 5s contention retry that never spends the Track B budget; the second strike is terminal', async (t) => {
  const plans: Record<string, EngineAttemptOutcome[]> = { twice: [failed('SESSION_BUSY'), failed('SESSION_BUSY')],
    mixed: [failed('SESSION_BUSY'), failed('TRANSPORT', { session_id: 's' }), failed('TRANSPORT', { session_id: 's' })] };
  const { orch, seen, clock, W, dir } = await arm(t, 1, 1, ctx => plans[ctx.model]?.[ctx.attempt - 1] ?? DONE);
  const w1 = sub(dir, 'w1'), w2 = sub(dir, 'w2');
  const [twice, mixed] = (await send(orch, [
    task(w1, W, { model: 'twice', session_id: 's-twice', write_paths: [w1] }),
    task(w2, W, { model: 'mixed', session_id: 's', write_paths: [w2] }),
  ])).jobs.map(job => job.job_id) as [string, string];
  await settle(orch);
  assert.deepEqual([await states(orch, twice, mixed), await tracks(orch, twice), DEFAULT_CONTENTION_RETRY_DELAY_MS], [['retry_b', 'retry_b'], [['contention', 'session_busy', 5_000]], 5_000]);
  await clock.advance(5_000, () => settle(orch));
  assert.deepEqual((await views(orch, twice, mixed)).map(job => [job.status, job.error_code, job.attempts_count]), [['failed', 'SESSION_BUSY', 2], ['retry_b', undefined, 2]],
    'the contention retry must not consume the single Track B budget');
  await clock.advance(5_000, () => settle(orch));
  assert.deepEqual([await states(orch, twice, mixed), (await tracks(orch, mixed)).map(track => track[0])], [['failed', 'failed'], ['contention', 'track_b', undefined]]);
  await clock.advance(3_600_000, () => settle(orch));
  assert.equal(seen.filter(ctx => ctx.jobId === twice).length, 2, 'a second SESSION_BUSY must not spawn a third attempt');
});

test('Track A resumes the prior session within its round budget; Track B never blind-reruns a writer that has no session', async (t) => {
  const stalled = (extra: Partial<EngineAttemptOutcome> = {}): EngineAttemptOutcome => failed('TRANSPORT', extra);
  const plans: Record<string, EngineAttemptOutcome[]> = { resume: [stalled({ progress_made: true, session_id: 'sess-a' }), stalled({ progress_made: true, session_id: 'sess-a' })],
    bare: [stalled()], resumable: [stalled({ session_id: 'sess-b' })], readonly: [stalled()] };
  const { orch, seen, clock, W, dir } = await arm(t, 2, 4, ctx => plans[ctx.model]?.[ctx.attempt - 1] ?? DONE);
  const w1 = sub(dir, 'w1'), w2 = sub(dir, 'w2'), w3 = sub(dir, 'w3');
  const [resume, bare, resumable, readonly] = (await send(orch, [
    task(w1, W, { model: 'resume', write_paths: [w1] }),
    task(w2, W, { model: 'bare', write_paths: [w2] }),
    task(w3, W, { model: 'resumable', write_paths: [w3] }),
    task(sub(dir, 'w4'), 'read-only', { model: 'readonly', metadata: { readonly_tier: 1 } }),
  ])).jobs.map(job => job.job_id) as [string, string, string, string];
  await settle(orch);
  assert.deepEqual([await states(orch, resume, bare, resumable, readonly), (await views(orch, bare))[0]!.error_code], [['auto_resume_a', 'failed', 'retry_b', 'retry_b'], 'TRANSPORT']);
  await clock.advance(5_000, () => settle(orch));
  const again = seen.find(ctx => ctx.jobId === resume && ctx.attempt === 2);
  assert.deepEqual([again?.sessionId, /Continue the existing task in session sess-a/.test(again?.prompt ?? '')], ['sess-a', true]);
  assert.deepEqual([await states(orch, resume), (await views(orch, resume))[0]!.attempts_count], [['failed'], 2], 'Track A stops at max_track_a_rounds = 2');
});

test('cancelling a running writer keeps the slot and the write lock until handle.stop() resolves', async (t) => {
  const entered = deferred<void>();
  const gate = deferred<void>();
  const park = (driver: IEngineDriver): IEngineDriver => ({ engine: driver.engine, probe: options => driver.probe(options), listModels: options => driver.listModels(options),
    spawnAttempt: async ctx => { const handle = await driver.spawnAttempt(ctx);
      return { ...handle, stop: async (reason?: string) => { entered.resolve(); await gate.promise; await handle.stop(reason); } }; } });
  const { orch, scheduler, W, dir } = await arm(t, 2, 1, () => new Promise<EngineAttemptOutcome>(() => undefined), park, () => gate.resolve());
  const out = join(dir, 'w', 'out.txt');
  const writer = first((await send(orch, [task(sub(dir, 'w'), W, { write_paths: [out] })])).jobs);
  await settle(orch);
  const cancelling = cancel(orch, writer);
  await entered.promise; // stop() has been called and is parked
  assert.equal(await Promise.race([cancelling.then(() => 'settled'), tick().then(() => 'pending')]), 'pending');
  assert.deepEqual([await states(orch, writer), scheduler.getChannelCounts('mock')], [['running'], { active: 1, queued: 0, max_concurrent: 1 }], 'the record (write lock) and the slot are still held');
  gate.resolve();
  assert.deepEqual([(await cancelling).jobs[0]!.status, scheduler.isActive(writer)], ['cancelled', false]);
  const heir = first((await send(orch, [task(sub(dir, 'other'), W, { write_paths: [out] })])).jobs);
  assert.deepEqual(await states(orch, heir), ['running'], 'the lock is free only now');
});

test('single writer: omitting write_paths locks cwd; an overlapping writer from a later batch gets WRITE_SET_CONFLICT(409)', async (t) => {
  const { orch, W, dir } = await arm(t, 2, 2, () => new Promise<EngineAttemptOutcome>(() => undefined));
  const locked = sub(dir, 'locked');
  const writer = first((await send(orch, [task(locked, W)])).jobs);
  await settle(orch);
  const before = (await orch.appSnapshot()).totals.total_jobs;
  for (const overlap of [{ write_paths: [join(locked, 'sub', 'a.txt')] }, { write_paths: [locked] }, { cwd: locked }])
    await rejects(send(orch, [task(sub(dir, 'free'), W, overlap)]), 'WRITE_SET_CONFLICT', 409);
  const freeBatchDir = sub(dir, 'free-batch');
  await rejects(send(orch, [
    task(freeBatchDir, W, { write_paths: [freeBatchDir] }),
    task(sub(dir, 'free-conflict'), W, { write_paths: [join(locked, 'sub', 'a.txt')] }),
  ]), 'WRITE_SET_CONFLICT', 409);
  assert.deepEqual([(await orch.appSnapshot()).totals.total_jobs, await states(orch, writer, first((await send(orch, [task(locked, 'read-only')])).jobs))], [before, ['running', 'running']],
    'a rejected batch admits nothing, the writer keeps running, and read-only work on the same cwd never conflicts');
  await cancel(orch, writer);
  const heir = first((await send(orch, [task(sub(dir, 'free'), W, { write_paths: [join(locked, 'sub', 'a.txt')] })])).jobs);
  assert.deepEqual(await states(orch, heir), ['running'], 'the lock dies with its writer');
});

test('open channel without fallback: a new dispatch gets CHANNEL_BREAKER_OPEN(503); already-queued jobs freeze', async (t) => {
  const exits = new Map<string, Deferred<EngineAttemptOutcome>>();
  const { orch, scheduler, seen, W, dir } = await arm(t, 2, 1, ctx => { const exit = deferred<EngineAttemptOutcome>(); exits.set(`${ctx.model}#${ctx.attempt}`, exit); return exit.promise; });
  const auth: string[] = [];
  for (let i = 0; i < 12; i++) auth.push(first((await send(orch, [task(sub(dir, `w${i}`), W, { model: `auth-${i}` })])).jobs));
  const canary = first((await send(orch, [task(sub(dir, 'w-canary'), W, { model: 'canary' })])).jobs);
  await settle(orch);
  let opened = false;
  for (let i = 0; i < 12 && !opened; i++) {
    exits.get(`auth-${i}#1`)!.resolve(failed('AUTH'));
    await settle(orch);
    opened = (await orch.appSnapshot()).channels.find(channel => channel.channel === 'mock')?.state === 'open';
  }
  assert.ok(opened, '12 consecutive AUTH failures never opened the breaker');
  assert.deepEqual(scheduler.getChannelCounts('mock'), { active: 0, queued: 0, max_concurrent: 1 });
  const frozen = await views(orch, ...auth, canary);
  const spawned = new Set(seen.map(ctx => ctx.jobId));
  assert.equal(frozen.at(-1)!.status, 'frozen_by_breaker', 'the job queued before the trip must freeze');
  for (const job of frozen) if (!spawned.has(job.job_id)) assert.deepEqual([job.status, job.attempts_count], ['frozen_by_breaker', 0], `${job.job_id} must stay unstarted`);
  const before = (await orch.appSnapshot()).totals.total_jobs;
  await rejects(send(orch, [task(sub(dir, 'w-late'), W, { model: 'canary' })]), 'CHANNEL_BREAKER_OPEN', 503);
  assert.equal((await orch.appSnapshot()).totals.total_jobs, before, 'a rejected dispatch admits nothing');
});

test('prompt_file is bounded, UTF-8, non-symlink input resolved before validation, fingerprinting, and admission', async (t) => {
  const body = 'exact prompt text\nwith UTF-8: 核心编排';
  const { orch, seen, dir } = await arm(t, 1, 2, () => DONE, d => d, () => undefined, {
    engine: 'dsh', modelDirectory: [{ engine: 'dsh', model: 'dispatch-model', channel: 'dsh-prompt', display_name: 'Dispatch', max_effort: 'high', readonly_tier: 1 }],
  });
  const file = join(dir, 'prompt.md');
  writeFileSync(file, body, 'utf8');
  const fileTask = task(dir, 'read-only', {
    engine: 'dsh', model: 'dispatch-model', name: 'file prompt', idempotency_key: 'file-prompt-key',
    prompt: undefined, prompt_file: file,
  });

  const before = await orch.validate({ tasks: [fileTask] } as never);
  assert.equal(before.verdicts[0]?.valid, true);
  const first = await send(orch, [fileTask]);
  assert.equal(seen.find(ctx => ctx.jobId === first.jobs[0]!.job_id)?.prompt, body);

  const inlineTask: Record<string, unknown> = { ...fileTask, prompt: body };
  delete inlineTask['prompt_file'];
  const fingerprint = computeRequestFingerprint(inlineTask as never);
  assert.notEqual(fingerprint, computeRequestFingerprint({ ...inlineTask, stream_idle_timeout_sec: 2 } as never));
  assert.notEqual(fingerprint, computeRequestFingerprint({ ...inlineTask, allow_non_whitelisted: true } as never));
  const replay = await send(orch, [inlineTask]);
  assert.equal(replay.jobs[0]?.job_id, first.jobs[0]?.job_id, 'same resolved prompt text replays independent of source path');
  assert.equal(seen.filter(ctx => ctx.jobId === first.jobs[0]!.job_id).length, 1);
  assert.equal((await orch.validate({ tasks: [inlineTask] } as never)).verdicts[0]?.idempotency_state, 'existing_match');
  await rejects(send(orch, [{ ...inlineTask, prompt: 'changed content' }]), 'IDEMPOTENCY_CONFLICT', 409);

  const oversized = join(dir, 'oversized-prompt.txt');
  const oversizedBytes = Buffer.alloc(1_048_577, 0x61);
  writeFileSync(oversized, oversizedBytes);
  const link = join(dir, 'prompt-link.md');
  symlinkSync(file, link);
  const invalidUtf8 = join(dir, 'invalid-utf8.md');
  writeFileSync(invalidUtf8, Buffer.from([0xff, 0xfe]));
  const missing = join(dir, 'missing-prompt.md');
  const admittedBeforeInvalidFiles = (await orch.appSnapshot()).totals.total_jobs;
  for (const [index, promptFile] of [oversized, link, invalidUtf8, missing].entries()) {
    await rejects(send(orch, [{ ...fileTask, idempotency_key: `invalid-prompt-${index}`, prompt_file: promptFile }]), 'INVALID_ARGUMENT', 400);
  }
  await rejects(send(orch, [{ ...fileTask, idempotency_key: 'both-prompts', prompt: body, prompt_file: file }]), 'INVALID_ARGUMENT', 400);
  await rejects(send(orch, [{ ...fileTask, idempotency_key: 'no-prompt', prompt: undefined, prompt_file: undefined }]), 'INVALID_ARGUMENT', 400);
  const invalidValidate = await orch.validate({ tasks: [{ ...fileTask, prompt_file: missing }] } as never);
  assert.equal(invalidValidate.verdicts[0]?.valid, false);
  assert.ok(invalidValidate.verdicts[0]?.errors.some(error => error.includes('INVALID_ARGUMENT')));
  assert.equal((await orch.appSnapshot()).totals.total_jobs, admittedBeforeInvalidFiles, 'unsafe prompt files never admit jobs');
});

test('task stream-idle timeout wins over the longest matching channel rule and is persisted for retries', async (t) => {
  const rules = {
    'fragile-relay/*': { stream_idle_timeout_sec: 5 },
    'provider-responses/fragile-relay/*': { stream_idle_timeout_sec: 11 },
    'provider-responses/fragile-relay/exact': { stream_idle_timeout_sec: 13 },
  };
  const { orch, seen, dir } = await arm(t, 1, 4, () => DONE, d => d, () => undefined, { config: { channels: rules } });
  const tasks = [
    task(sub(dir, 'timeout-a'), 'read-only', { model: 'task-override', metadata: { channel: 'provider-responses/fragile-relay/grok-4.7' }, stream_idle_timeout_sec: 3 }),
    task(sub(dir, 'timeout-b'), 'read-only', { model: 'nested-rule', metadata: { channel: 'provider-responses/fragile-relay/grok-4.7-build-fast' } }),
    task(sub(dir, 'timeout-c'), 'read-only', { model: 'exact-rule', metadata: { channel: 'provider-responses/fragile-relay/exact' } }),
  ];
  const response = await send(orch, tasks);
  const byModel = new Map(seen.filter(ctx => response.jobs.some(job => job.job_id === ctx.jobId)).map(ctx => [ctx.model, ctx.streamIdleTimeoutMs]));
  assert.deepEqual([...byModel], [['task-override', 3_000], ['nested-rule', 11_000], ['exact-rule', 13_000]]);
});

test('allow_non_whitelisted only admits discovered non-allowlisted models with safety gates intact', async (t) => {
  const hidden: DiscoveredModelDescriptor[] = [
    { engine: 'dsh', model: 'hidden-model', display_name: 'Hidden', channel: 'hidden-pool', max_effort: 'high', readonly_tier: 1 },
    { engine: 'dsh', model: 'hidden-tier-2', display_name: 'Tier 2', channel: 'hidden-pool', max_effort: 'high', readonly_tier: 2 },
  ];
  const config: Partial<SadockConfig> = {
    allowlist: [{ engine: 'dsh', model: 'some-other-configured-model', enabled: true }],
    strict_hard_sandbox: true,
  };
  const { orch, dir } = await arm(t, 1, 2, () => DONE, driver => ({
    engine: driver.engine,
    probe: options => driver.probe(options),
    listModels: async options => ({ ...(await driver.listModels(options)), non_allowlisted_models: hidden }),
    spawnAttempt: ctx => driver.spawnAttempt(ctx),
  }), () => undefined, {
    config, engine: 'dsh', modelDirectory: [{ engine: 'dsh', model: 'some-other-configured-model', channel: 'configured', max_effort: 'high', readonly_tier: 1 }],
  });
  const base = task(sub(dir, 'hidden-work'), 'read-only', {
    engine: 'dsh', model: 'hidden-model', allow_non_whitelisted: undefined,
  });
  await rejects(send(orch, [base]), 'INVALID_REQUEST', 400);
  await rejects(send(orch, [{ ...base, idempotency_key: 'tier-2-hidden', model: 'hidden-tier-2', allow_non_whitelisted: true }]), 'INVALID_REQUEST', 400);
  const allowed = await send(orch, [{ ...base, allow_non_whitelisted: true }]);
  await settle(orch);
  assert.deepEqual(await states(orch, allowed.jobs[0]!.job_id), ['succeeded']);
  await rejects(send(orch, [base]), 'IDEMPOTENCY_CONFLICT', 409);
  await rejects(send(orch, [{ ...base, idempotency_key: 'not-discovered', model: 'not-discovered', allow_non_whitelisted: true }]), 'INVALID_REQUEST', 400);
});

test('global default_timeout_sec (1200s) and default_stream_idle_timeout_sec (300s) apply when omitted and respect config overrides', async (t) => {
  const { orch, seen, dir } = await arm(t, 1, 4, () => DONE);
  const resDefault = await send(orch, [task(sub(dir, 'def-to'), 'read-only', { model: 'default-timeouts' })]);
  await settle(orch);
  const defaultCtx = seen.find(c => c.jobId === resDefault.jobs[0]!.job_id);
  assert.equal(defaultCtx?.timeoutMs, 1_200_000);
  assert.equal(defaultCtx?.streamIdleTimeoutMs, 300_000);

  const custom = await arm(t, 1, 4, () => DONE, d => d, () => undefined, {
    config: { default_timeout_sec: 480, default_stream_idle_timeout_sec: 180 },
  });
  const resCustom = await send(custom.orch, [
    task(sub(custom.dir, 'cfg-to'), 'read-only', { model: 'cfg-timeouts' }),
    task(sub(custom.dir, 'task-to'), 'read-only', { model: 'task-timeouts', timeout_sec: 90, stream_idle_timeout_sec: 45 }),
  ]);
  await settle(custom.orch);
  const cfgCtx = custom.seen.find(c => c.jobId === resCustom.jobs[0]!.job_id);
  const taskCtx = custom.seen.find(c => c.jobId === resCustom.jobs[1]!.job_id);
  assert.equal(cfgCtx?.timeoutMs, 480_000);
  assert.equal(cfgCtx?.streamIdleTimeoutMs, 180_000);
  assert.equal(taskCtx?.timeoutMs, 90_000);
  assert.equal(taskCtx?.streamIdleTimeoutMs, 45_000);
});

test('FIFO launch stagger paces multi-task batch launches by 150-250ms without holding mailbox against queued cancellation', async (t) => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'sadock-stagger-'));
  const homePaths = resolveHomePaths(dir);
  const store = new YamlConfigStore(homePaths);
  const clock = new FakeClock();
  const launchTimes: Array<{ jobId: string; atMs: number }> = [];
  const parked = [deferred<EngineAttemptOutcome>(), deferred<EngineAttemptOutcome>(), deferred<EngineAttemptOutcome>()];
  let idx = 0;
  const engine = new MockEngineDriver({
    defaultScript: {
      result: (ctx) => {
        launchTimes.push({ jobId: ctx.jobId, atMs: clock.nowMs() });
        return parked[idx++]?.promise ?? DONE;
      },
    },
  });
  const { orchestrator: orch } = createSadockOrchestrator({
    homePaths,
    clock,
    configStore: store,
    allowMockEngine: true,
    drivers: [engine],
    launchStaggerMs: { min: 150, max: 250 },
    random: () => 0.5, // deterministic 200ms stagger
  });
  t.after(async () => {
    for (const p of parked) p.resolve(DONE);
    await orch.shutdown();
    rmSync(dir, { recursive: true, force: true });
  });

  const t0 = clock.nowMs();
  const batch = await send(orch, [
    task(sub(dir, 's1'), 'read-only', { model: 'stagger-1' }),
    task(sub(dir, 's2'), 'read-only', { model: 'stagger-2' }),
    task(sub(dir, 's3'), 'read-only', { model: 'stagger-3' }),
  ]);
  await settle(orch);
  const [id1, id2, id3] = batch.jobs.map(j => j.job_id) as [string, string, string];

  // Task 1 launches immediately at t0; tasks 2 & 3 remain queued during the 200ms stagger window.
  assert.equal(launchTimes.length, 1);
  assert.deepEqual(launchTimes[0], { jobId: id1, atMs: t0 });
  assert.deepEqual(await states(orch, id1, id2, id3), ['running', 'queued', 'queued']);

  // Cancelling task 3 while still queued during stagger immediately tombstones it without spawning.
  await clock.advance(50, () => settle(orch));
  await cancel(orch, id3);
  await settle(orch);
  assert.deepEqual(await states(orch, id1, id2, id3), ['running', 'queued', 'cancelled']);

  // Advancing to t0 + 200ms launches task 2; task 3 never spawns.
  await clock.advance(150, () => settle(orch));
  assert.equal(launchTimes.length, 2);
  assert.deepEqual(launchTimes[1], { jobId: id2, atMs: t0 + 200 });
  await clock.advance(500, () => settle(orch));
  assert.equal(launchTimes.length, 2);
});

test('explicit wildcard channel fallback_models rescues zero-side-effect OVERLOAD jobs without silent switching when unconfigured', async (t) => {
  const { orch, clock, seen, dir } = await arm(
    t,
    1,
    4,
    (ctx) =>
      ctx.model === 'codex-primary'
        ? failed('OVERLOAD', { side_effect_evidence: evidence('rejected_before_turn') })
        : { ...DONE, final_answer: `rescued-by-${ctx.model}` },
    d => d,
    () => undefined,
    {
      engine: 'codex',
      modelDirectory: [
        { engine: 'codex', model: 'codex-primary', channel: 'codex/codex-primary', max_effort: 'high', readonly_tier: 1 },
        { engine: 'codex', model: 'codex-backup', channel: 'codex/codex-backup', max_effort: 'high', readonly_tier: 1 },
      ],
      config: {
        channels: {
          'codex/*': { fallback_models: ['codex-backup'] },
        },
      },
    },
  );

  const res = await send(orch, [
    task(sub(dir, 'fb-1'), 'workspace-write', {
      engine: 'codex',
      model: 'codex-primary',
      idempotency_key: 'fb-overload-1',
    }),
  ]);
  const jobId = first(res.jobs);
  await settle(orch);
  assert.deepEqual(await states(orch, jobId), ['backoff_r']);

  await clock.advance(5_000, () => settle(orch));
  const [finalView] = await views(orch, jobId);
  assert.equal(finalView?.status, 'succeeded');
  assert.equal(finalView?.model, 'codex-backup');
  assert.equal(finalView?.final_answer, 'rescued-by-codex-backup');
  const jobAttemptModels = seen.filter(c => c.jobId === jobId).map(c => c.model);
  assert.deepEqual(jobAttemptModels, ['codex-primary', 'codex-backup']);
});
