import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import {
  ALLOWED_JOB_TRANSITIONS,
  BatchRecordSchema,
  DashboardOutputSchema,
  DispatchOutputSchema,
  JOB_STATUSES,
  JobLogEntrySchema,
  JobRecordSchema,
  JsonlLedgerStore,
  MAX_DASHBOARD_PAYLOAD_BYTES,
  MAX_STRUCTURED_CONTENT_BYTES,
  MockEngineDriver,
  SadockError,
  TERMINAL_JOB_STATUSES,
  TwoLevelSlotScheduler,
  WaitOutputSchema,
  YamlConfigStore,
  arePathsOverlapping,
  computeRequestFingerprint,
  createSadockOrchestrator,
  isTerminalStatus,
  resolveHomePaths,
  validateJobTransition,
  type BatchAdmissionResult,
  type BatchRecord,
  type ChannelRule,
  type EngineAttemptContext,
  type EngineAttemptOutcome,
  type IClock,
  type IConfigStore,
  type IEngineDriver,
  type ILedgerStore,
  type IdempotencyLookupResult,
  type InternalDispatchRequest,
  type JobCasPatch,
  type JobCasTransition,
  type JobLogEntry,
  type JobRecord,
  type JobStatus,
  type ProcessFingerprint,
  type ReconciliationResult,
  type RunningAttemptHandle,
  type SadockErrorCode,
  type SadockOrchestrator,
  type SideEffectEvidence,
  type TimerHandle,
  type TransitionTrigger,
} from '../../src/index.js';

const TRUST = { host: 'agy', env_depth: 0 } as const;

const PRD_ALLOWED_EDGE_SET = new Set<string>(
  Object.entries(ALLOWED_JOB_TRANSITIONS).flatMap(([from, targets]) =>
    targets.map((to) => `${from}->${to}`),
  ),
);

const IMMUTABLE_FIELDS = new Set([
  'job_id',
  'batch_id',
  'idempotency_key',
  'request_fingerprint',
  'status',
  'state_version',
  'cancel_tombstone',
]);

class ControlledClock implements IClock {
  now = Date.UTC(2026, 5, 1, 0, 0, 0);
  private order = 0;
  private readonly timers: Array<{ due: number; order: number; alive: boolean; cb: () => void }> = [];

  nowMs(): number {
    return this.now;
  }

  nowIso(): string {
    return new Date(this.now).toISOString();
  }

  setTimer(ms: number, cb: () => void): TimerHandle {
    const entry = { due: this.now + Math.max(0, ms), order: ++this.order, alive: true, cb };
    this.timers.push(entry);
    return {
      cancel: () => {
        entry.alive = false;
      },
    };
  }

  async advance(ms: number, drain: () => Promise<void>): Promise<void> {
    const limit = this.now + Math.max(0, ms);
    for (let guard = 0; guard < 8192; guard += 1) {
      const next = this.timers
        .filter((t) => t.alive && t.due <= limit)
        .sort((a, b) => a.due - b.due || a.order - b.order)[0];
      if (!next) {
        this.now = limit;
        await drain();
        return;
      }
      next.alive = false;
      this.now = next.due;
      next.cb();
      await drain();
    }
    assert.fail('ControlledClock timer chain exceeded 8192 steps');
  }
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function tick(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

async function flushMicrotasks(turns = 6): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await tick();
  }
}

async function settleOrchestrator(orch: SadockOrchestrator): Promise<void> {
  for (let last = -1, i = 0; i < 300; i += 1) {
    await tick();
    await tick();
    const version = (await orch.appSnapshot()).snapshot_version;
    if (version === last) return;
    last = version;
  }
  assert.fail('Orchestrator failed to quiesce');
}

function sha256Hex(content: Buffer | string): string {
  return createHash('sha256').update(content).digest('hex');
}

function subDir(parent: string, name: string): string {
  const target = join(parent, name);
  mkdirSync(target, { recursive: true });
  return target;
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function createMulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(rng: () => number, items: readonly T[]): T {
  const item = items[Math.floor(rng() * items.length)];
  assert.ok(item !== undefined);
  return item;
}

function makeConfigStore(
  baseStore: YamlConfigStore,
  options: { slots?: number; maxTrackA?: number; maxTrackB?: number } = {},
): IConfigStore {
  const slots = options.slots ?? 4;
  const maxTrackA = options.maxTrackA ?? 2;
  const maxTrackB = options.maxTrackB ?? 1;
  return {
    get configPath(): string {
      return baseStore.configPath;
    },
    load: async () => {
      const base = await baseStore.load();
      const template = (Object.values(base.channels)[0] ?? { max_concurrent: slots }) as ChannelRule;
      return {
        ...base,
        allowlist: [],
        global_max_concurrent: slots,
        strict_hard_sandbox: false,
        auto_resume: {
          ...base.auto_resume,
          enabled: true,
          max_track_a_rounds: maxTrackA,
          max_track_b_retries: maxTrackB,
        },
        channels: {
          mock: { ...template, max_concurrent: slots, fallback_models: [] },
        },
      };
    },
    saveUiPatch: (version, patch) => baseStore.saveUiPatch(version, patch),
    setEngineBin: (engine, path) => baseStore.setEngineBin(engine, path),
    toUiView: (config, engines) => baseStore.toUiView(config, engines),
  };
}

async function expectSadockReject(
  promise: Promise<unknown>,
  expectedCode: SadockErrorCode,
  expectedStatus: number,
): Promise<SadockError> {
  let caught: unknown;
  try {
    await promise;
  } catch (err) {
    caught = err;
  }
  assert.ok(
    caught instanceof SadockError,
    `Expected SadockError(${expectedCode}), got ${String(caught)}`,
  );
  assert.equal(caught.code, expectedCode);
  assert.equal(caught.statusCode, expectedStatus);
  return caught;
}

interface TransitionEvent {
  readonly jobId: string;
  readonly from: JobStatus;
  readonly to: JobStatus;
  readonly trigger: TransitionTrigger;
  readonly tombstoned: boolean;
  readonly prevVersion: number;
  readonly nextVersion: number;
}

/**
 * Contract-enforcing ledger store that records every transition and optionally mirrors to a real
 * disk JsonlLedgerStore, asserting all 24-edge and tombstone invariants inline on every mutation.
 */
class AuditingLedgerStore implements ILedgerStore {
  readonly ledgerDir: string;
  readonly transitions: TransitionEvent[] = [];
  readonly visitedStatuses = new Set<JobStatus>();
  readonly everTombstoned = new Set<string>();
  tombstoneCallbacksObserved = 0;

  private readonly jobs = new Map<string, JobRecord>();
  private readonly batches = new Map<string, BatchRecord>();
  private readonly logs = new Map<string, JobLogEntry[]>();
  private readonly diskMirror: JsonlLedgerStore | undefined;

  constructor(ledgerDir: string, mirrorToDisk = false) {
    this.ledgerDir = ledgerDir;
    this.diskMirror = mirrorToDisk ? new JsonlLedgerStore(ledgerDir) : undefined;
  }

  async init(): Promise<void> {
    if (this.diskMirror) {
      await this.diskMirror.init();
      this.jobs.clear();
      for (const job of await this.diskMirror.listJobs()) {
        this.jobs.set(job.job_id, job);
        this.visitedStatuses.add(job.status);
        if (job.cancel_tombstone) this.everTombstoned.add(job.job_id);
      }
    }
  }

  async lookupIdempotency(idempotencyKey: string, requestFingerprint: string): Promise<IdempotencyLookupResult> {
    for (const job of this.jobs.values()) {
      if (job.idempotency_key === idempotencyKey) {
        return job.request_fingerprint === requestFingerprint
          ? { state: 'existing_match', existingJob: cloneJson(job) }
          : { state: 'existing_conflict', existingJob: cloneJson(job) };
      }
    }
    return { state: 'new' };
  }

  async admitBatch(batch: BatchRecord, jobs: readonly JobRecord[]): Promise<BatchAdmissionResult> {
    if (this.diskMirror) {
      const mirrored = await this.diskMirror.admitBatch(batch, jobs);
      for (const job of mirrored.jobs) {
        this.jobs.set(job.job_id, cloneJson(job));
        this.visitedStatuses.add(job.status);
      }
      this.batches.set(batch.batch_id, cloneJson(batch));
      return mirrored;
    }

    const ordered: JobRecord[] = [];
    const replayed: string[] = [];
    const staged: JobRecord[] = [];
    const stagedByKey = new Map<string, JobRecord>();

    for (const incoming of jobs) {
      const existing = [...this.jobs.values()].find((j) => j.idempotency_key === incoming.idempotency_key)
        ?? stagedByKey.get(incoming.idempotency_key);
      if (existing) {
        if (existing.request_fingerprint !== incoming.request_fingerprint) {
          throw new SadockError('IDEMPOTENCY_CONFLICT', `Conflict on ${incoming.idempotency_key}`);
        }
        ordered.push(cloneJson(existing));
        replayed.push(existing.job_id);
        continue;
      }
      const parsed = cloneJson(JobRecordSchema.parse(incoming));
      staged.push(parsed);
      stagedByKey.set(parsed.idempotency_key, parsed);
      ordered.push(cloneJson(parsed));
    }

    const parsedBatch = cloneJson(BatchRecordSchema.parse({
      ...batch,
      job_ids: ordered.map((j) => j.job_id),
    }));
    this.batches.set(parsedBatch.batch_id, parsedBatch);
    for (const job of staged) {
      this.jobs.set(job.job_id, job);
      this.visitedStatuses.add(job.status);
    }
    return { jobs: ordered, replayed_job_ids: replayed };
  }

  async casJob(
    jobId: string,
    expectedStateVersion: number,
    transition: JobCasTransition,
  ): Promise<JobRecord | undefined> {
    const current = this.jobs.get(jobId);
    if (!current || current.state_version !== expectedStateVersion) return undefined;

    const trigger: TransitionTrigger = transition.trigger ?? 'system';
    const verdict = validateJobTransition({
      from: current.status,
      to: transition.to,
      cancelTombstone: current.cancel_tombstone,
      trigger,
    });
    if (!verdict.allowed) {
      throw new SadockError(
        'INVALID_ARGUMENT',
        `Illegal transition ${current.status} -> ${transition.to} (${verdict.reason ?? 'rejected'})`,
      );
    }

    // Inline structural & tombstone invariant verification on every single CAS write
    const edge = `${current.status}->${transition.to}`;
    assert.equal(PRD_ALLOWED_EDGE_SET.has(edge), true, `Violated 24-edge table: ${edge}`);
    assert.notEqual(current.status, 'succeeded', 'succeeded must never transition');
    assert.notEqual(current.status, 'cancelled', 'cancelled must never transition');
    if (current.cancel_tombstone || this.everTombstoned.has(jobId)) {
      assert.equal(current.cancel_tombstone, true, 'cancel_tombstone was cleared');
      assert.equal(transition.to, 'cancelled', `Tombstoned job resurrected to ${transition.to}`);
      this.tombstoneCallbacksObserved += 1;
    }
    if (current.status === 'failed' && transition.to === 'queued') {
      assert.equal(trigger, 'manual_retry', 'failed -> queued requires manual_retry');
      assert.equal(current.cancel_tombstone, false, 'tombstoned failed job cannot retry');
    }

    let next: JobRecord;
    if (this.diskMirror) {
      const diskNext = await this.diskMirror.casJob(jobId, expectedStateVersion, transition);
      if (!diskNext) return undefined;
      next = diskNext;
    } else {
      const draft = cloneJson(current) as unknown as Record<string, unknown>;
      if (transition.patch) {
        for (const [k, v] of Object.entries(transition.patch as Record<string, unknown>)) {
          if (IMMUTABLE_FIELDS.has(k)) continue;
          if (v === undefined) delete draft[k];
          else draft[k] = v;
        }
      }
      draft['status'] = transition.to;
      draft['state_version'] = current.state_version + 1;
      next = cloneJson(JobRecordSchema.parse(draft));
    }

    assert.equal(next.state_version, current.state_version + 1, 'state_version must increment by 1');
    if (this.everTombstoned.has(jobId)) {
      assert.equal(next.cancel_tombstone, true, 'cancel_tombstone must remain true forever');
    }
    this.jobs.set(jobId, cloneJson(next));
    this.visitedStatuses.add(next.status);
    this.transitions.push({
      jobId,
      from: current.status,
      to: next.status,
      trigger,
      tombstoned: current.cancel_tombstone,
      prevVersion: current.state_version,
      nextVersion: next.state_version,
    });
    return cloneJson(next);
  }

  async markCancelTombstone(jobId: string): Promise<JobRecord | undefined> {
    const current = this.jobs.get(jobId);
    if (!current) return undefined;
    if (isTerminalStatus(current.status)) return cloneJson(current);
    let next: JobRecord;
    if (this.diskMirror) {
      const diskNext = await this.diskMirror.markCancelTombstone(jobId);
      if (!diskNext) return undefined;
      next = diskNext;
    } else {
      next = cloneJson(JobRecordSchema.parse({
        ...current,
        cancel_tombstone: true,
        state_version: current.state_version + 1,
      }));
    }
    this.everTombstoned.add(jobId);
    this.jobs.set(jobId, cloneJson(next));
    return cloneJson(next);
  }

  async reconcileNonTerminalJobs(
    probe: (fingerprint: ProcessFingerprint) => Promise<boolean>,
  ): Promise<ReconciliationResult> {
    if (this.diskMirror) return this.diskMirror.reconcileNonTerminalJobs(probe);
    const adopted: string[] = [];
    const orphaned: string[] = [];
    for (const job of this.jobs.values()) {
      if (isTerminalStatus(job.status) || job.active_fingerprint === undefined) continue;
      if (await probe(job.active_fingerprint)) adopted.push(job.job_id);
      else orphaned.push(job.job_id);
    }
    return { adopted_job_ids: adopted, orphaned_job_ids: orphaned };
  }

  async getJob(jobId: string): Promise<JobRecord | undefined> {
    const job = this.jobs.get(jobId);
    return job ? cloneJson(job) : undefined;
  }

  async getJobByIdempotencyKey(key: string): Promise<JobRecord | undefined> {
    for (const job of this.jobs.values()) {
      if (job.idempotency_key === key) return cloneJson(job);
    }
    return undefined;
  }

  async getJobBySessionId(sessionId: string): Promise<JobRecord | undefined> {
    for (const job of this.jobs.values()) {
      if (job.session_id === sessionId) return cloneJson(job);
    }
    return undefined;
  }

  async listJobsBySession(engine: JobRecord['engine'], sessionId: string): Promise<JobRecord[]> {
    if (this.diskMirror) return this.diskMirror.listJobsBySession(engine, sessionId);
    return [...this.jobs.values()]
      .filter((job) => job.engine === engine && job.session_id === sessionId)
      .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at))
      .map((job) => cloneJson(job));
  }

  async listJobs(): Promise<JobRecord[]> {
    return [...this.jobs.values()].map((j) => cloneJson(j));
  }

  async saveBatch(batch: BatchRecord): Promise<void> {
    if (this.diskMirror) await this.diskMirror.saveBatch(batch);
    this.batches.set(batch.batch_id, cloneJson(BatchRecordSchema.parse(batch)));
  }

  async getBatch(batchId: string): Promise<BatchRecord | undefined> {
    const b = this.batches.get(batchId);
    return b ? cloneJson(b) : undefined;
  }

  async appendLog(jobId: string, entry: Omit<JobLogEntry, 'seq'>): Promise<JobLogEntry> {
    if (this.diskMirror) return this.diskMirror.appendLog(jobId, entry);
    const list = this.logs.get(jobId) ?? [];
    const stored = JobLogEntrySchema.parse({ ...entry, seq: list.length + 1 });
    list.push(stored);
    this.logs.set(jobId, list);
    return cloneJson(stored);
  }

  async readLogs(
    jobId: string,
    cursor = 0,
  ): Promise<{ entries: JobLogEntry[]; nextCursor?: number; hasMore: boolean }> {
    if (this.diskMirror) return this.diskMirror.readLogs(jobId, cursor);
    const list = (this.logs.get(jobId) ?? []).filter((e) => e.seq >= cursor);
    return { entries: cloneJson(list), hasMore: false };
  }

  async pruneExpired(_retentionDays: number, _now?: Date): Promise<number> {
    return 0;
  }

  assertNoOverlappingActiveWriters(): void {
    const writers = [...this.jobs.values()].filter(
      (j) => !isTerminalStatus(j.status) && j.permission_mode !== 'read-only',
    );
    for (let i = 0; i < writers.length; i += 1) {
      for (let j = i + 1; j < writers.length; j += 1) {
        const a = writers[i]!;
        const b = writers[j]!;
        const pathsA = a.write_paths.length ? a.write_paths : [a.cwd];
        const pathsB = b.write_paths.length ? b.write_paths : [b.cwd];
        for (const pa of pathsA) {
          for (const pb of pathsB) {
            assert.equal(
              arePathsOverlapping(pa, pb),
              false,
              `Concurrent non-terminal writers ${a.job_id}(${a.status}) and ${b.job_id}(${b.status}) overlap on ${pa} vs ${pb}`,
            );
          }
        }
      }
    }
  }
}

function buildSeededJob(
  id: string,
  batchId: string,
  cwd: string,
  nowIso: string,
  overrides: Partial<JobRecord>,
): JobRecord {
  const base: JobRecord = {
    job_id: id,
    batch_id: batchId,
    idempotency_key: `key-${id}`,
    request_fingerprint: `fp-${id}`,
    name: `name-${id}`,
    engine: 'mock',
    model: 'recover-model',
    channel: 'mock',
    status: 'queued',
    permission_mode: 'workspace-write',
    readonly_tier: 1,
    state_version: 0,
    prompt: `prompt for ${id}`,
    cwd,
    cancel_tombstone: false,
    nesting_depth: 0,
    created_at: nowIso,
    updated_at: nowIso,
    modified_files: [],
    write_paths: [],
    attempts: [],
    auto_resume: true,
    ...overrides,
  };
  return JobRecordSchema.parse(base);
}

describe('M2 Wave 4 crash recovery, write-lock safety, payload budgets, and 300-seed property fuzzing', () => {
  it('① recover() adopts live running, verifying_manifest, and tombstoned+live fingerprints (holding slot & write lock until process death)', async (t: TestContext) => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), 'sadock-w4-adopt-'));
    const homePaths = resolveHomePaths(join(root, 'home'));
    const clock = new ControlledClock();
    const nowIso = clock.nowIso();

    const runCwd = subDir(root, 'run-cwd');
    const verifyCwd = subDir(root, 'verify-cwd');
    const tombLockedCwd = subDir(root, 'tomb-locked-cwd');

    // Write real artifact + valid completion manifest for verifying_manifest job
    const artifactBytes = Buffer.from('verified-after-crash-restart');
    await writeFile(join(verifyCwd, 'out.bin'), artifactBytes);
    const manifestPath = join(verifyCwd, 'completion.json');
    await writeFile(
      manifestPath,
      JSON.stringify({
        completed: true,
        files: [{ path: 'out.bin', size_bytes: artifactBytes.length, sha256: sha256Hex(artifactBytes) }],
      }),
      'utf8',
    );

    // Write pre-existing stdout log for adopted running job
    const runLogDir = subDir(root, 'run-logs');
    const runStdout = join(runLogDir, 'stdout.log');
    const runStderr = join(runLogDir, 'stderr.log');
    await writeFile(runStdout, 'adopted-log-line-1\n', 'utf8');
    await writeFile(runStderr, '', 'utf8');

    const fpRun: ProcessFingerprint = { pid: 51001, process_start_time: 'alive-run' };
    const fpVerify: ProcessFingerprint = { pid: 51002, process_start_time: 'alive-verify' };
    const fpTomb: ProcessFingerprint = { pid: 51003, process_start_time: 'alive-tomb' };

    // Pre-populate ledger simulating crash mid-flight
    const seedLedger = new JsonlLedgerStore(homePaths.ledgerDir);
    await seedLedger.init();
    const jRun = buildSeededJob('job-adopt-run', 'batch-seed', runCwd, nowIso, {
      write_paths: [runCwd],
    });
    const jVerify = buildSeededJob('job-adopt-verify', 'batch-seed', verifyCwd, nowIso, {
      write_paths: [verifyCwd],
      completion_manifest: { path: manifestPath, expected_files: ['out.bin'] },
    });
    const jTomb = buildSeededJob('job-adopt-tomb', 'batch-seed', tombLockedCwd, nowIso, {
      // Single writer omitting write_paths -> locks tombLockedCwd
      write_paths: [],
    });
    await seedLedger.admitBatch(
      { batch_id: 'batch-seed', created_at: nowIso, host: 'agy', job_ids: [jRun.job_id, jVerify.job_id, jTomb.job_id] },
      [jRun, jVerify, jTomb],
    );

    await seedLedger.casJob(jRun.job_id, 0, {
      to: 'running',
      patch: {
        started_at: nowIso,
        updated_at: nowIso,
        active_fingerprint: fpRun,
        attempts: [{
          attempt: 1,
          status: 'running',
          started_at: nowIso,
          reason: 'initial_dispatch',
          progress_made: false,
          side_effect_evidence: { kind: 'none', tool_call_count: 0, stream_complete: false },
          process_fingerprint: fpRun,
          log_paths: { stdout: runStdout, stderr: runStderr },
        }],
      },
    });

    await seedLedger.casJob(jVerify.job_id, 0, {
      to: 'running',
      patch: {
        started_at: nowIso,
        updated_at: nowIso,
        active_fingerprint: fpVerify,
        attempts: [{
          attempt: 1,
          status: 'running',
          started_at: nowIso,
          reason: 'initial_dispatch',
          progress_made: false,
          side_effect_evidence: { kind: 'none', tool_call_count: 0, stream_complete: false },
          process_fingerprint: fpVerify,
        }],
      },
    });
    await seedLedger.casJob(jVerify.job_id, 1, {
      to: 'verifying_manifest',
      patch: { updated_at: nowIso },
    });

    await seedLedger.casJob(jTomb.job_id, 0, {
      to: 'running',
      patch: {
        started_at: nowIso,
        updated_at: nowIso,
        active_fingerprint: fpTomb,
        attempts: [{
          attempt: 1,
          status: 'running',
          started_at: nowIso,
          reason: 'initial_dispatch',
          progress_made: false,
          side_effect_evidence: { kind: 'none', tool_call_count: 0, stream_complete: false },
          process_fingerprint: fpTomb,
        }],
      },
    });
    await seedLedger.markCancelTombstone(jTomb.job_id);

    const alive = new Set<string>(['alive-run', 'alive-verify', 'alive-tomb']);
    const scheduler = new TwoLevelSlotScheduler();
    const yamlStore = new YamlConfigStore(homePaths);
    const driver = new MockEngineDriver({
      defaultScript: { result: { ok: true, final_answer: 'fresh-ok', progress_made: true } },
    });
    const { orchestrator: orch } = createSadockOrchestrator({
      homePaths,
      clock,
      scheduler,
      configStore: makeConfigStore(yamlStore, { slots: 4 }),
      drivers: [driver],
      allowMockEngine: true,
      isProcessAlive: async (fp) => alive.has(String(fp.process_start_time)),
    });
    t.after(async () => {
      alive.clear();
      await orch.shutdown();
      rmSync(root, { recursive: true, force: true });
    });

    await orch.recover();

    // Immediately after recover(): all 3 live processes occupy slots, including tombstoned+alive
    assert.equal(scheduler.getSlotSummary().active, 3);
    assert.equal(scheduler.isActive(jRun.job_id), true);
    assert.equal(scheduler.isActive(jVerify.job_id), true);
    assert.equal(scheduler.isActive(jTomb.job_id), true);

    const initialWait = await orch.wait({
      job_ids: [jRun.job_id, jVerify.job_id, jTomb.job_id],
      wait_timeout_sec: 0,
    });
    assert.deepEqual(
      initialWait.jobs.map((j) => j.status),
      ['running', 'verifying_manifest', 'running'],
      'tombstoned live orphan must NOT prematurely transition to cancelled',
    );

    // Tombstoned live orphan MUST still hold its cwd write lock!
    await expectSadockReject(
      orch.dispatchInternal({
        trust: TRUST,
        wait_timeout_sec: 0,
        tasks: [{
          name: 'blocked-by-tomb-orphan',
          engine: 'mock',
          model: 'm1',
          prompt: 'attempt write while tombstoned orphan still alive',
          cwd: tombLockedCwd,
          permission_mode: 'workspace-write',
          idempotency_key: 'blocked-tomb-1',
          write_paths: [join(tombLockedCwd, 'sub', 'conflict.ts')],
        }],
      }),
      'WRITE_SET_CONFLICT',
      409,
    );

    // Advance 150ms: adopted running job tails stdout log, all 3 remain active
    await clock.advance(150, async () => {
      await flushMicrotasks();
      await settleOrchestrator(orch);
    });
    const logs = await orch.appJobLogs({ job_id: jRun.job_id });
    assert.ok(logs.entries.some((e) => e.text.includes('adopted-log-line-1')));
    assert.equal(scheduler.isActive(jTomb.job_id), true);

    // Now tombstoned orphan finally exits: transitions to cancelled, frees slot and write lock
    alive.delete('alive-tomb');
    await clock.advance(300, async () => {
      await flushMicrotasks();
      await settleOrchestrator(orch);
    });
    const afterTombExit = (await orch.wait({ job_ids: [jTomb.job_id], wait_timeout_sec: 0 })).jobs[0]!;
    assert.equal(afterTombExit.status, 'cancelled');
    assert.equal(scheduler.isActive(jTomb.job_id), false);

    // Write lock on tombLockedCwd is now released!
    const successor = await orch.dispatchInternal({
      trust: TRUST,
      wait_timeout_sec: 0,
      tasks: [{
        name: 'heir-after-tomb-death',
        engine: 'mock',
        model: 'm1',
        prompt: 'write after orphan confirmed dead',
        cwd: tombLockedCwd,
        permission_mode: 'workspace-write',
        idempotency_key: 'heir-tomb-ok',
      }],
    });
    await flushMicrotasks();
    await settleOrchestrator(orch);
    const heirState = (await orch.wait({ job_ids: [successor.jobs[0]!.job_id], wait_timeout_sec: 0 })).jobs[0]!;
    assert.equal(heirState.status, 'succeeded');

    // Now verifying_manifest process exits: verifyPostExit runs and settles to succeeded
    alive.delete('alive-verify');
    await clock.advance(300, async () => {
      await flushMicrotasks();
      await settleOrchestrator(orch);
    });
    await orch.wait({ job_ids: [jVerify.job_id], wait_timeout_sec: 2 });
    const verifyDetail = await orch.detail({ job_id: jVerify.job_id });
    assert.equal(verifyDetail.job.status, 'succeeded');
    assert.deepEqual(verifyDetail.modified_files, ['out.bin']);
    assert.equal(scheduler.isActive(jVerify.job_id), false);

    // Now running writable orphan exits without recoverable evidence: fails closed with ORPHAN_LOST
    alive.delete('alive-run');
    await clock.advance(1_100, async () => {
      await flushMicrotasks();
      await settleOrchestrator(orch);
    });
    const runFinal = (await orch.wait({ job_ids: [jRun.job_id], wait_timeout_sec: 0 })).jobs[0]!;
    assert.equal(runFinal.status, 'failed');
    assert.equal(runFinal.error_code, 'ORPHAN_LOST');
    assert.equal(scheduler.isActive(jRun.job_id), false);
  });

  it('①b recover() settles dead fingerprints (ORPHAN_LOST writable -> failed, Tier 1 read-only -> retry_b, dead verifying_manifest -> succeeded/auto_resume_a/failed)', async (t: TestContext) => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), 'sadock-w4-orphan-'));
    const homePaths = resolveHomePaths(join(root, 'home'));
    const clock = new ControlledClock();
    const nowIso = clock.nowIso();

    const cwdDeadWrite = subDir(root, 'dead-write');
    const cwdDeadRo = subDir(root, 'dead-ro');
    const cwdVmOk = subDir(root, 'vm-ok');
    const cwdVmResume = subDir(root, 'vm-resume');
    const cwdVmFail = subDir(root, 'vm-fail');

    const okBytes = Buffer.from('good-payload');
    await writeFile(join(cwdVmOk, 'good.txt'), okBytes);
    const okManifest = join(cwdVmOk, 'manifest.json');
    await writeFile(
      okManifest,
      JSON.stringify({
        completed: true,
        files: [{ path: 'good.txt', size_bytes: okBytes.length, sha256: sha256Hex(okBytes) }],
      }),
      'utf8',
    );

    await writeFile(join(cwdVmResume, 'bad.txt'), 'tampered', 'utf8');
    const resumeManifest = join(cwdVmResume, 'manifest.json');
    await writeFile(
      resumeManifest,
      JSON.stringify({
        completed: true,
        files: [{ path: 'bad.txt', size_bytes: 8, sha256: sha256Hex('expected-other') }],
      }),
      'utf8',
    );

    await writeFile(join(cwdVmFail, 'bad2.txt'), 'tampered', 'utf8');
    const failManifest = join(cwdVmFail, 'manifest.json');
    await writeFile(
      failManifest,
      JSON.stringify({
        completed: true,
        files: [{ path: 'bad2.txt', size_bytes: 8, sha256: sha256Hex('expected-other') }],
      }),
      'utf8',
    );

    const deadFp: ProcessFingerprint = { pid: 61000, process_start_time: 'dead-proc' };
    const seedLedger = new JsonlLedgerStore(homePaths.ledgerDir);
    await seedLedger.init();

    const jWrite = buildSeededJob('job-dead-write', 'b-dead', cwdDeadWrite, nowIso, {
      permission_mode: 'workspace-write',
      session_id: 'sess-should-not-blind-replay-orphan',
      write_paths: [cwdDeadWrite],
    });
    const jRo = buildSeededJob('job-dead-ro', 'b-dead', cwdDeadRo, nowIso, {
      permission_mode: 'read-only',
      readonly_tier: 1,
    });
    const jVmOk = buildSeededJob('job-vm-ok', 'b-dead', cwdVmOk, nowIso, {
      write_paths: [cwdVmOk],
      completion_manifest: { path: okManifest, expected_files: ['good.txt'] },
    });
    const jVmResume = buildSeededJob('job-vm-resume', 'b-dead', cwdVmResume, nowIso, {
      write_paths: [cwdVmResume],
      session_id: 'sess-vm-track-a',
      completion_manifest: { path: resumeManifest, expected_files: ['bad.txt'] },
    });
    const jVmFail = buildSeededJob('job-vm-fail', 'b-dead', cwdVmFail, nowIso, {
      write_paths: [cwdVmFail],
      completion_manifest: { path: failManifest, expected_files: ['bad2.txt'] },
    });

    const allSeeded = [jWrite, jRo, jVmOk, jVmResume, jVmFail];
    await seedLedger.admitBatch(
      { batch_id: 'b-dead', created_at: nowIso, host: 'agy', job_ids: allSeeded.map((j) => j.job_id) },
      allSeeded,
    );

    for (const job of allSeeded) {
      await seedLedger.casJob(job.job_id, 0, {
        to: 'running',
        patch: {
          started_at: nowIso,
          updated_at: nowIso,
          active_fingerprint: deadFp,
          attempts: [{
            attempt: 1,
            status: 'running',
            started_at: nowIso,
            reason: 'initial_dispatch',
            progress_made: false,
            ...(job.session_id !== undefined ? { session_id: job.session_id } : {}),
            side_effect_evidence: { kind: 'none', tool_call_count: 0, stream_complete: false },
            process_fingerprint: deadFp,
          }],
        },
      });
    }
    for (const vmJob of [jVmOk, jVmResume, jVmFail]) {
      await seedLedger.casJob(vmJob.job_id, 1, {
        to: 'verifying_manifest',
        patch: {
          updated_at: nowIso,
          // Exercise both present active_fingerprint (jVmOk/jVmResume) and cleared active_fingerprint (jVmFail)
          ...(vmJob.job_id === jVmFail.job_id ? { active_fingerprint: undefined } : {}),
        },
      });
    }

    const yamlStore = new YamlConfigStore(homePaths);
    const driver = new MockEngineDriver({
      defaultScript: { result: { ok: true, final_answer: 'recovered-rerun-ok', progress_made: true } },
    });
    const { orchestrator: orch } = createSadockOrchestrator({
      homePaths,
      clock,
      configStore: makeConfigStore(yamlStore, { slots: 6, maxTrackA: 2, maxTrackB: 1 }),
      drivers: [driver],
      allowMockEngine: true,
      isProcessAlive: async () => false,
    });
    t.after(async () => {
      await orch.shutdown();
      rmSync(root, { recursive: true, force: true });
    });

    await orch.recover();

    const snap = await orch.wait({
      job_ids: allSeeded.map((j) => j.job_id),
      wait_timeout_sec: 0,
    });
    const byId = new Map(snap.jobs.map((j) => [j.job_id, j]));

    assert.equal(byId.get(jWrite.job_id)?.status, 'failed');
    assert.equal(byId.get(jWrite.job_id)?.error_code, 'ORPHAN_LOST');
    assert.equal(byId.get(jRo.job_id)?.status, 'retry_b');
    assert.equal(byId.get(jVmOk.job_id)?.status, 'succeeded');
    assert.equal(byId.get(jVmResume.job_id)?.status, 'auto_resume_a');
    assert.equal(byId.get(jVmFail.job_id)?.status, 'failed');
    assert.equal(byId.get(jVmFail.job_id)?.error_code, 'EMPTY_RESPONSE');

    // Advancing 5s lets both retry_b (Tier 1 read-only) and auto_resume_a (Track A with session_id) complete
    await clock.advance(5_000, async () => {
      await flushMicrotasks();
      await settleOrchestrator(orch);
    });
    const afterRetry = await orch.wait({
      job_ids: [jRo.job_id, jVmResume.job_id],
      wait_timeout_sec: 0,
    });
    assert.deepEqual(afterRetry.jobs.map((j) => j.status), ['succeeded', 'succeeded']);
  });

  it('①c enforces P0-1 sessionless positive-evidence gate on SESSION_BUSY/RetryB and P2 WAL final-line CRC fail-closed', async (t: TestContext) => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), 'sadock-w4-p01-wal-'));
    const homePaths = resolveHomePaths(join(root, 'home'));
    const clock = new ControlledClock();
    const yamlStore = new YamlConfigStore(homePaths);

    const outcomesByModel: Record<string, EngineAttemptOutcome> = {
      'busy-truncated': {
        ok: false,
        error_code: 'SESSION_BUSY',
        error_message: 'busy without session or complete proof',
        modified_files: [],
        progress_made: false,
        side_effect_evidence: { kind: 'stream_terminated', tool_call_count: 0, stream_complete: false },
      },
      'transport-truncated': {
        ok: false,
        error_code: 'TRANSPORT',
        error_message: 'truncated stream with 0 observed calls',
        modified_files: [],
        progress_made: false,
        side_effect_evidence: { kind: 'stream_terminated', tool_call_count: 0, stream_complete: false },
      },
      'transport-bad-archive': {
        ok: false,
        error_code: 'TRANSPORT',
        error_message: 'unverified archive',
        modified_files: [],
        progress_made: false,
        side_effect_evidence: {
          kind: 'archive_verified',
          tool_call_count: 0,
          stream_complete: false,
          archive_check: { frames: 2, bytes: 128, checksum_verified: false, terminator_found: true },
        },
      },
      'tier2-ro-none': {
        ok: false,
        error_code: 'SESSION_BUSY',
        error_message: 'tier 2 read-only without proof',
        modified_files: [],
        progress_made: false,
        side_effect_evidence: { kind: 'none', tool_call_count: 0, stream_complete: false },
      },
      'busy-proven': {
        ok: false,
        error_code: 'SESSION_BUSY',
        error_message: 'rejected before turn',
        modified_files: [],
        progress_made: false,
        side_effect_evidence: { kind: 'rejected_before_turn', tool_call_count: 0, stream_complete: false },
      },
      'transport-proven': {
        ok: false,
        error_code: 'TRANSPORT',
        error_message: 'cleanly terminated zero-call stream',
        modified_files: [],
        progress_made: false,
        side_effect_evidence: { kind: 'stream_terminated', tool_call_count: 0, stream_complete: true },
      },
    };

    const spawnedByJob = new Map<string, number>();
    const driver = new MockEngineDriver({
      defaultScript: {
        result: (ctx: EngineAttemptContext) => {
          spawnedByJob.set(ctx.jobId, (spawnedByJob.get(ctx.jobId) ?? 0) + 1);
          if (ctx.attempt > 1) {
            return { ok: true, final_answer: 'retried-cleanly', progress_made: true };
          }
          return outcomesByModel[ctx.model] ?? { ok: true, progress_made: true };
        },
      },
    });

    const { orchestrator: orch } = createSadockOrchestrator({
      homePaths,
      clock,
      configStore: makeConfigStore(yamlStore, { slots: 6, maxTrackB: 1 }),
      drivers: [driver],
      allowMockEngine: true,
    });
    t.after(async () => {
      await orch.shutdown();
      rmSync(root, { recursive: true, force: true });
    });

    const d1 = subDir(root, 'd1');
    const d2 = subDir(root, 'd2');
    const d3 = subDir(root, 'd3');
    const d4 = subDir(root, 'd4');
    const d5 = subDir(root, 'd5');
    const d6 = subDir(root, 'd6');

    const dispatched = await orch.dispatchInternal({
      trust: TRUST,
      wait_timeout_sec: 0,
      tasks: [
        { name: 't1', engine: 'mock', model: 'busy-truncated', prompt: 'p', cwd: d1, permission_mode: 'workspace-write', idempotency_key: 'k1', write_paths: [d1] },
        { name: 't2', engine: 'mock', model: 'transport-truncated', prompt: 'p', cwd: d2, permission_mode: 'workspace-write', idempotency_key: 'k2', write_paths: [d2] },
        { name: 't3', engine: 'mock', model: 'transport-bad-archive', prompt: 'p', cwd: d3, permission_mode: 'workspace-write', idempotency_key: 'k3', write_paths: [d3] },
        { name: 't4', engine: 'mock', model: 'tier2-ro-none', prompt: 'p', cwd: d4, permission_mode: 'read-only', idempotency_key: 'k4', metadata: { readonly_tier: 2 } },
        { name: 't5', engine: 'mock', model: 'busy-proven', prompt: 'p', cwd: d5, permission_mode: 'workspace-write', idempotency_key: 'k5', write_paths: [d5] },
        { name: 't6', engine: 'mock', model: 'transport-proven', prompt: 'p', cwd: d6, permission_mode: 'workspace-write', idempotency_key: 'k6', write_paths: [d6] },
      ],
    });
    await flushMicrotasks();
    await settleOrchestrator(orch);

    const ids = dispatched.jobs.map((j) => j.job_id);
    const statesAfterFirst = (await orch.wait({ job_ids: ids, wait_timeout_sec: 0 })).jobs.map((j) => j.status);
    assert.deepEqual(
      statesAfterFirst,
      ['failed', 'failed', 'failed', 'failed', 'retry_b', 'retry_b'],
      'Unproven sessionless writers and Tier 2 read-only tasks must fail closed without entering retry_b',
    );

    await clock.advance(5_000, async () => {
      await flushMicrotasks();
      await settleOrchestrator(orch);
    });
    const statesAfterRetry = (await orch.wait({ job_ids: ids, wait_timeout_sec: 0 })).jobs.map((j) => j.status);
    assert.deepEqual(statesAfterRetry, ['failed', 'failed', 'failed', 'failed', 'succeeded', 'succeeded']);
    for (const failedId of ids.slice(0, 4)) {
      assert.equal(spawnedByJob.get(failedId), 1, 'Failed sessionless task must never spawn a 2nd attempt');
    }

    // P2 WAL check: tampering with the LAST newline-terminated WAL line must throw INTERNAL_ERROR (500)
    const walRoot = join(root, 'wal-last-line');
    const walStore = new JsonlLedgerStore(walRoot);
    await walStore.init();
    const walJob = buildSeededJob('job-wal-tail', 'b-wal', d1, clock.nowIso(), { permission_mode: 'read-only' });
    await walStore.admitBatch({ batch_id: 'b-wal', created_at: clock.nowIso(), host: 'agy', job_ids: [walJob.job_id] }, [walJob]);
    const walPath = join(walRoot, 'events.jsonl');
    const rawWal = await readFile(walPath, 'utf8');
    assert.equal(rawWal.endsWith('\n'), true);
    const tamperedWal = rawWal.replace('prompt for job-wal-tail', 'tampered-last-line-with-newline');
    assert.notEqual(tamperedWal, rawWal);
    await writeFile(walPath, tamperedWal, 'utf8');

    const reloadedCorruptTail = new JsonlLedgerStore(walRoot);
    await expectSadockReject(reloadedCorruptTail.init(), 'INTERNAL_ERROR', 500);

    // Restoring the valid line + appending a partial torn fragment WITHOUT '\n' truncates cleanly
    await writeFile(walPath, rawWal, 'utf8');
    await appendFile(walPath, '{"seq":2,"ts":"2026-06-01');
    const reloadedTornTail = new JsonlLedgerStore(walRoot);
    await reloadedTornTail.init();
    assert.equal((await reloadedTornTail.getJob('job-wal-tail'))?.job_id, 'job-wal-tail');
    assert.equal(await readFile(walPath, 'utf8'), rawWal);
  });

  it('② appJobAction("retry") rejects cross-batch overlapping active writers with WRITE_SET_CONFLICT (409)', async (t: TestContext) => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), 'sadock-w4-retry-lock-'));
    const homePaths = resolveHomePaths(join(root, 'home'));
    const clock = new ControlledClock();
    const yamlStore = new YamlConfigStore(homePaths);
    const holderGate = createDeferred<EngineAttemptOutcome>();
    let allowFailModelToSucceed = false;

    const driver = new MockEngineDriver({
      defaultScript: {
        result: (ctx: EngineAttemptContext) => {
          if (ctx.model === 'fail-once') {
            if (!allowFailModelToSucceed) {
              return { ok: false, error_code: 'INVALID_REQUEST', error_message: 'boom' };
            }
            return { ok: true, final_answer: 'manual-retry-succeeded', progress_made: true };
          }
          if (ctx.model === 'ro-fail-once') {
            return ctx.attempt === 1
              ? { ok: false, error_code: 'INVALID_REQUEST', error_message: 'ro-boom' }
              : { ok: true, final_answer: 'ro-ok', progress_made: true };
          }
          if (ctx.model === 'holder') return holderGate.promise;
          return { ok: true, progress_made: true };
        },
      },
    });

    const { orchestrator: orch } = createSadockOrchestrator({
      homePaths,
      clock,
      configStore: makeConfigStore(yamlStore, { slots: 4 }),
      drivers: [driver],
      allowMockEngine: true,
    });
    t.after(async () => {
      holderGate.resolve({ ok: true, modified_files: [], progress_made: true, side_effect_evidence: { kind: 'none', tool_call_count: 0, stream_complete: true } });
      await orch.shutdown();
      rmSync(root, { recursive: true, force: true });
    });

    const sharedCwd = subDir(root, 'shared-workspace');

    // Batch 1: single writer omitting write_paths (locks entire sharedCwd), fails immediately
    const b1 = await orch.dispatchInternal({
      trust: TRUST,
      wait_timeout_sec: 0,
      tasks: [{
        name: 'writer-failed',
        engine: 'mock',
        model: 'fail-once',
        prompt: 'initial failing write',
        cwd: sharedCwd,
        permission_mode: 'workspace-write',
        idempotency_key: 'retry-writer-1',
      }],
    });
    // Also a read-only task on sharedCwd that fails once
    const bRo = await orch.dispatchInternal({
      trust: TRUST,
      wait_timeout_sec: 0,
      tasks: [{
        name: 'ro-failed',
        engine: 'mock',
        model: 'ro-fail-once',
        prompt: 'read-only check',
        cwd: sharedCwd,
        permission_mode: 'read-only',
        idempotency_key: 'retry-ro-1',
      }],
    });
    await flushMicrotasks();
    await settleOrchestrator(orch);

    const failedWriterId = b1.jobs[0]!.job_id;
    const failedRoId = bRo.jobs[0]!.job_id;
    assert.equal((await orch.wait({ job_ids: [failedWriterId], wait_timeout_sec: 0 })).jobs[0]!.status, 'failed');
    assert.equal((await orch.wait({ job_ids: [failedRoId], wait_timeout_sec: 0 })).jobs[0]!.status, 'failed');

    // Batch 2: another writer acquires a sub-path inside sharedCwd while failedWriterId is terminal
    const b2 = await orch.dispatchInternal({
      trust: TRUST,
      wait_timeout_sec: 0,
      tasks: [{
        name: 'writer-holder',
        engine: 'mock',
        model: 'holder',
        prompt: 'hold subpath lock',
        cwd: sharedCwd,
        permission_mode: 'workspace-write',
        idempotency_key: 'holder-writer-2',
        write_paths: [join(sharedCwd, 'packages', 'core', 'index.ts')],
      }],
    });
    await flushMicrotasks();
    await settleOrchestrator(orch);
    const holderId = b2.jobs[0]!.job_id;
    assert.equal((await orch.wait({ job_ids: [holderId], wait_timeout_sec: 0 })).jobs[0]!.status, 'running');

    // Retrying failedWriterId while holderId is non-terminal MUST throw WRITE_SET_CONFLICT (409)
    await expectSadockReject(
      orch.appJobAction({ action: 'retry', target_id: failedWriterId }),
      'WRITE_SET_CONFLICT',
      409,
    );
    assert.equal(
      (await orch.wait({ job_ids: [failedWriterId], wait_timeout_sec: 0 })).jobs[0]!.status,
      'failed',
      'Rejected manual retry must leave failedWriterId in failed status',
    );

    // Read-only manual retry on the same sharedCwd never conflicts with holderId
    const roRetry = await orch.appJobAction({ action: 'retry', target_id: failedRoId });
    assert.equal(roRetry.ok, true);
    await flushMicrotasks();
    await settleOrchestrator(orch);
    assert.equal((await orch.wait({ job_ids: [failedRoId], wait_timeout_sec: 0 })).jobs[0]!.status, 'succeeded');

    // Once holderId completes, manual retry of failedWriterId succeeds cleanly
    allowFailModelToSucceed = true;
    holderGate.resolve({
      ok: true,
      modified_files: ['packages/core/index.ts'],
      progress_made: true,
      side_effect_evidence: { kind: 'stream_terminated', tool_call_count: 1, stream_complete: true },
    });
    await flushMicrotasks();
    await settleOrchestrator(orch);
    assert.equal((await orch.wait({ job_ids: [holderId], wait_timeout_sec: 0 })).jobs[0]!.status, 'succeeded');

    const retryOk = await orch.appJobAction({ action: 'retry', target_id: failedWriterId });
    assert.equal(retryOk.ok, true);
    await flushMicrotasks();
    await settleOrchestrator(orch);
    const finalWriter = (await orch.wait({ job_ids: [failedWriterId], wait_timeout_sec: 0 })).jobs[0]!;
    assert.equal(finalWriter.status, 'succeeded');
    assert.equal(finalWriter.final_answer, 'manual-retry-succeeded');
  });

  it('③ AbortSignal interrupts dispatch/wait polling only and never kills or tombstones background jobs', async (t: TestContext) => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), 'sadock-w4-abort-'));
    const homePaths = resolveHomePaths(join(root, 'home'));
    const yamlStore = new YamlConfigStore(homePaths);
    const scheduler = new TwoLevelSlotScheduler();
    const started = createDeferred<void>();
    const finishBg = createDeferred<EngineAttemptOutcome>();
    let stopInvocations = 0;

    const baseDriver = new MockEngineDriver({
      defaultScript: { result: () => finishBg.promise },
    });
    const driver: IEngineDriver = {
      engine: baseDriver.engine,
      probe: (opts) => baseDriver.probe(opts),
      listModels: (opts) => baseDriver.listModels(opts),
      spawnAttempt: async (ctx) => {
        const handle = await baseDriver.spawnAttempt(ctx);
        started.resolve();
        return {
          ...handle,
          stop: async (reason?: string) => {
            stopInvocations += 1;
            await handle.stop(reason);
          },
        };
      },
    };

    const { orchestrator: orch } = createSadockOrchestrator({
      homePaths,
      scheduler,
      configStore: makeConfigStore(yamlStore, { slots: 2 }),
      drivers: [driver],
      allowMockEngine: true,
    });
    t.after(async () => {
      finishBg.resolve({
        ok: true,
        final_answer: 'cleanup',
        modified_files: [],
        progress_made: true,
        side_effect_evidence: { kind: 'stream_terminated', tool_call_count: 0, stream_complete: true },
      });
      await orch.shutdown();
      rmSync(root, { recursive: true, force: true });
    });

    const workCwd = subDir(root, 'bg-work');
    const dispatchAc = new AbortController();
    const dispatchPromise = orch.dispatchInternal(
      {
        trust: TRUST,
        wait_timeout_sec: 60,
        tasks: [{
          name: 'bg-survivor',
          engine: 'mock',
          model: 'bg-m',
          prompt: 'long running task',
          cwd: workCwd,
          permission_mode: 'workspace-write',
          idempotency_key: 'bg-abort-test-1',
        }],
      },
      dispatchAc.signal,
    );

    await started.promise;
    dispatchAc.abort();
    const dispatched = await dispatchPromise;
    const jobId = dispatched.jobs[0]!.job_id;
    assert.equal(dispatched.all_terminal, false);
    assert.deepEqual(dispatched.running_job_ids, [jobId]);
    assert.equal(stopInvocations, 0);
    assert.equal(scheduler.isActive(jobId), true);

    // Abort a subsequent long-poll wait() as well
    const waitAc = new AbortController();
    setTimeout(() => waitAc.abort(), 15);
    const abortedWait = await orch.wait({ job_ids: [jobId], wait_timeout_sec: 60 }, waitAc.signal);
    assert.equal(abortedWait.all_terminal, false);
    assert.deepEqual(abortedWait.running_job_ids, [jobId]);
    assert.equal(abortedWait.jobs[0]!.status, 'running');
    assert.equal(stopInvocations, 0, 'Aborting wait() must never call handle.stop()');
    assert.equal(scheduler.isActive(jobId), true);

    // Background job finishes normally afterwards
    finishBg.resolve({
      ok: true,
      final_answer: 'background completed intact',
      modified_files: ['done.txt'],
      progress_made: true,
      side_effect_evidence: { kind: 'stream_terminated', tool_call_count: 1, stream_complete: true },
    });
    const completed = await orch.wait({ job_ids: [jobId], wait_timeout_sec: 5 });
    assert.equal(completed.all_terminal, true);
    assert.equal(completed.all_succeeded, true);
    assert.equal(completed.jobs[0]!.status, 'succeeded');
    assert.equal(completed.jobs[0]!.final_answer, 'background completed intact');
    assert.equal(stopInvocations, 0);
  });

  it('④ keeps dispatch/wait < 128KiB, dashboard < 32KiB, and emits strictly bare loopback dashboard_url', async (t: TestContext) => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), 'sadock-w4-budget-'));
    const homePaths = resolveHomePaths(join(root, 'home'));
    const clock = new ControlledClock();
    const yamlStore = new YamlConfigStore(homePaths);

    // 48 KiB multi-byte UTF-8 + emoji + JSON-escape heavy payload per job (12 * 48 KiB > 576 KiB raw)
    const hugeChunk = '审计报告🚀🧪"escaped"\n'.repeat(2_400);
    const driver = new MockEngineDriver({
      defaultScript: {
        result: {
          ok: true,
          final_answer: hugeChunk,
          progress_made: true,
        },
      },
    });

    const { orchestrator: orch } = createSadockOrchestrator({
      homePaths,
      clock,
      configStore: makeConfigStore(yamlStore, { slots: 12 }),
      drivers: [driver],
      allowMockEngine: true,
      daemonInfo: {
        pid: process.pid,
        host: '127.0.0.1',
        port: 47621,
        started_at: clock.nowIso(),
        version: '0.0.1',
        base_url: 'http://127.0.0.1:47621/',
      },
    });
    t.after(async () => {
      await orch.shutdown();
      rmSync(root, { recursive: true, force: true });
    });

    const batchTasks = Array.from({ length: 12 }, (_, idx) => ({
      name: `heavy-task-${idx}-${'名称'.repeat(80)}`,
      engine: 'mock' as const,
      model: `heavy-model-${idx}`,
      prompt: 'generate huge report',
      cwd: subDir(root, `c-${idx}`),
      permission_mode: 'read-only' as const,
      idempotency_key: `heavy-key-${idx}`,
    }));

    const firstDispatch = await orch.dispatchInternal({
      trust: TRUST,
      wait_timeout_sec: 0,
      tasks: batchTasks,
    });
    await flushMicrotasks();
    await settleOrchestrator(orch);

    // Replay idempotency batch now that all 12 jobs carry huge final_answer strings
    const replayedDispatch = await orch.dispatchInternal({
      trust: TRUST,
      wait_timeout_sec: 0,
      tasks: batchTasks,
    });
    const dispatchBytes = Buffer.byteLength(JSON.stringify(replayedDispatch), 'utf8');
    assert.ok(
      dispatchBytes < MAX_STRUCTURED_CONTENT_BYTES,
      `dispatch payload ${dispatchBytes} must be < ${MAX_STRUCTURED_CONTENT_BYTES}`,
    );
    DispatchOutputSchema.parse(replayedDispatch);
    assert.match(replayedDispatch.dashboard_url, /^http:\/\/127\.0\.0\.1:\d+\/$/);
    assert.equal(/[?#@]|token|code/i.test(replayedDispatch.dashboard_url), false);

    const jobIds = replayedDispatch.jobs.map((j) => j.job_id);
    const waitResp = await orch.wait({ job_ids: jobIds, wait_timeout_sec: 0 });
    const waitBytes = Buffer.byteLength(JSON.stringify(waitResp), 'utf8');
    assert.ok(
      waitBytes < MAX_STRUCTURED_CONTENT_BYTES,
      `wait payload ${waitBytes} must be < ${MAX_STRUCTURED_CONTENT_BYTES}`,
    );
    WaitOutputSchema.parse(waitResp);

    // Admit 3 more 12-job batches with long names/models (48 jobs total) to stress dashboard 32KiB cap
    for (let b = 1; b <= 3; b += 1) {
      await orch.dispatchInternal({
        trust: TRUST,
        wait_timeout_sec: 0,
        tasks: Array.from({ length: 12 }, (_, idx) => ({
          name: `dash-${b}-${idx}-${'longLabel'.repeat(120)}`,
          engine: 'mock' as const,
          model: `model-${b}-${idx}-${'m'.repeat(300)}`,
          prompt: 'dashboard stress',
          cwd: subDir(root, `db-${b}-${idx}`),
          permission_mode: 'read-only' as const,
          idempotency_key: `dash-key-${b}-${idx}`,
        })),
      });
    }
    await flushMicrotasks();
    await settleOrchestrator(orch);

    const dashResp = await orch.dashboard();
    const dashBytes = Buffer.byteLength(JSON.stringify(dashResp), 'utf8');
    assert.ok(
      dashBytes < MAX_DASHBOARD_PAYLOAD_BYTES,
      `dashboard payload ${dashBytes} must be < ${MAX_DASHBOARD_PAYLOAD_BYTES}`,
    );
    DashboardOutputSchema.parse(dashResp);
    assert.equal(dashResp.dashboard_url, 'http://127.0.0.1:47621/');
  });

  it('⑤ passes 300-seed randomized event interleaving property test (zero tombstone resurrections, 100% within 24 PRD edges)', async () => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), 'sadock-w4-fuzz300-'));
    const yamlHome = resolveHomePaths(join(root, 'template-home'));
    const baseYamlStore = new YamlConfigStore(yamlHome);
    const configStore = makeConfigStore(baseYamlStore, { slots: 3, maxTrackA: 2, maxTrackB: 1 });

    const aggregateVisited = new Set<JobStatus>();
    let totalTransitions = 0;
    let totalTombstoned = 0;
    let totalManualRetries = 0;

    interface InFlightAttempt {
      readonly jobId: string;
      readonly ctx: EngineAttemptContext;
      settled: boolean;
      stopParked: boolean;
      readonly outcomeDeferred: Deferred<EngineAttemptOutcome>;
      readonly stopGate: Deferred<void>;
    }

    try {
      for (let seed = 1; seed <= 300; seed += 1) {
        const rng = createMulberry32(seed * 0x9e3779b9);
        const seedDir = subDir(root, `s-${seed}`);
        const ledgerDir = join(seedDir, 'ledger');
        // Mirror first 12 seeds onto real disk JsonlLedgerStore; all 300 enforce full schema & 24-edge checks
        const ledger = new AuditingLedgerStore(ledgerDir, seed <= 12);
        const clock = new ControlledClock();
        const scheduler = new TwoLevelSlotScheduler();
        const inFlight: InFlightAttempt[] = [];
        const knownJobIds: string[] = [];
        const manifestJobs = new Map<string, { cwd: string; manifestPath: string; validFile: string }>();
        let drainingSeed = false;

        const fuzzDriver: IEngineDriver = {
          engine: 'mock',
          probe: async () => ({
            engine: 'dsh',
            available: true,
            source: 'builtin',
            readonly_tier: 1,
            version: 'fuzz',
          }),
          listModels: async () => ({ models: [], non_allowlisted_summary: [] }),
          spawnAttempt: async (ctx: EngineAttemptContext): Promise<RunningAttemptHandle> => {
            const outcomeDeferred = createDeferred<EngineAttemptOutcome>();
            const stopGate = createDeferred<void>();
            const parkOnStop = !drainingSeed && rng() < 0.45;
            const entry: InFlightAttempt = {
              jobId: ctx.jobId,
              ctx,
              settled: drainingSeed,
              stopParked: parkOnStop,
              outcomeDeferred,
              stopGate,
            };
            if (!parkOnStop) stopGate.resolve();
            if (drainingSeed) {
              outcomeDeferred.resolve({
                ok: true,
                final_answer: 'drained',
                modified_files: [],
                progress_made: true,
                side_effect_evidence: { kind: 'stream_terminated', tool_call_count: 0, stream_complete: true },
              });
            }
            inFlight.push(entry);

            const fingerprint: ProcessFingerprint = {
              pid: 70_000 + inFlight.length,
              process_start_time: `fuzz-${seed}-${inFlight.length}`,
            };
            return {
              fingerprint,
              logPaths: ctx.logPaths,
              result: outcomeDeferred.promise,
              stop: async (reason?: string) => {
                await entry.stopGate.promise;
                if (!entry.settled) {
                  entry.settled = true;
                  entry.outcomeDeferred.resolve({
                    ok: false,
                    error_code: 'CANCELLED',
                    error_message: reason ?? 'stopped',
                    modified_files: [],
                    progress_made: false,
                    side_effect_evidence: { kind: 'none', tool_call_count: 0, stream_complete: false },
                  });
                }
              },
            };
          },
        };

        const { orchestrator: orch } = createSadockOrchestrator({
          homePaths: resolveHomePaths(seedDir),
          clock,
          configStore,
          ledgerStore: ledger,
          scheduler,
          drivers: [fuzzDriver],
          manifestPollIntervalMs: 100,
          allowMockEngine: true,
          requestFingerprintFn: computeRequestFingerprint,
        });

        await orch.init();
        let keyCounter = 0;
        const sharedPoolDirs = [subDir(seedDir, 'w0'), subDir(seedDir, 'w1'), subDir(seedDir, 'w2')];
        const pendingOperations: Promise<unknown>[] = [];

        const drainFuzz = async () => {
          await flushMicrotasks(4);
          assert.ok(scheduler.getSlotSummary().active <= 3, `Seed ${seed}: slot cap exceeded`);
          ledger.assertNoOverlappingActiveWriters();
        };

        for (let step = 0; step < 18; step += 1) {
          const action = rng();

          if (action < 0.28 || knownJobIds.length === 0) {
            // Dispatch 1 task (read-only or writable, optionally with completion_manifest or session_id)
            const idKey = `s${seed}-k${++keyCounter}`;
            const isWritable = rng() < 0.65;
            const targetDir = pick(rng, sharedPoolDirs);
            const useManifest = rng() < 0.28;
            const manifestPath = join(targetDir, `manifest-${keyCounter}.json`);
            const validFile = `art-${keyCounter}.txt`;
            const hasSession = rng() < 0.45;

            try {
              const resp = await orch.dispatchInternal({
                trust: TRUST,
                wait_timeout_sec: 0,
                tasks: [{
                  name: `fuzz-${idKey}`,
                  engine: 'mock',
                  model: `m-${seed % 3}`,
                  prompt: `work ${idKey}`,
                  cwd: targetDir,
                  permission_mode: isWritable ? 'workspace-write' : 'read-only',
                  idempotency_key: idKey,
                  ...(hasSession ? { session_id: `sess-${idKey}` } : {}),
                  ...(isWritable && rng() < 0.5 ? { write_paths: [targetDir] } : {}),
                  ...(useManifest
                    ? { completion_manifest: { path: manifestPath, expected_files: [validFile] } }
                    : {}),
                  metadata: { readonly_tier: pick(rng, [1, 2, 3] as const) },
                }],
              });
              const jid = resp.jobs[0]!.job_id;
              knownJobIds.push(jid);
              if (useManifest) {
                manifestJobs.set(jid, { cwd: targetDir, manifestPath, validFile });
              }
            } catch (err) {
              assert.ok(
                err instanceof SadockError &&
                  (err.code === 'WRITE_SET_CONFLICT' || err.code === 'CHANNEL_BREAKER_OPEN'),
                `Seed ${seed}: unexpected dispatch error ${String(err)}`,
              );
            }
          } else if (action < 0.54) {
            // Settle a random in-flight engine attempt
            const live = inFlight.filter((a) => !a.settled);
            if (live.length > 0) {
              const chosen = pick(rng, live);
              chosen.settled = true;
              const roll = rng();
              let outcome: EngineAttemptOutcome;
              const zeroProof: SideEffectEvidence = pick(rng, [
                { kind: 'rejected_before_turn', tool_call_count: 0, stream_complete: false },
                { kind: 'stream_terminated', tool_call_count: 0, stream_complete: true },
                { kind: 'stream_terminated', tool_call_count: 0, stream_complete: false },
                { kind: 'none', tool_call_count: 0, stream_complete: false },
              ]);
              if (roll < 0.24) {
                outcome = {
                  ok: true,
                  final_answer: 'ok',
                  modified_files: [],
                  progress_made: true,
                  side_effect_evidence: { kind: 'stream_terminated', tool_call_count: 1, stream_complete: true },
                };
              } else if (roll < 0.42) {
                outcome = {
                  ok: false,
                  error_code: pick(rng, ['RATE_LIMIT', 'OVERLOAD'] as const),
                  error_message: 'throttled',
                  modified_files: [],
                  progress_made: false,
                  side_effect_evidence: zeroProof,
                };
              } else if (roll < 0.56) {
                outcome = {
                  ok: false,
                  error_code: 'SESSION_BUSY',
                  error_message: 'busy',
                  modified_files: [],
                  progress_made: false,
                  side_effect_evidence: zeroProof,
                };
              } else if (roll < 0.78) {
                const madeProgress = rng() < 0.5;
                const attachSession = rng() < 0.6;
                outcome = {
                  ok: false,
                  error_code: pick(rng, ['TRANSPORT', 'JOB_TIMEOUT', 'SERVER'] as const),
                  error_message: 'transient',
                  modified_files: [],
                  progress_made: madeProgress,
                  ...(attachSession ? { session_id: chosen.ctx.sessionId ?? `sess-gen-${chosen.jobId}` } : {}),
                  side_effect_evidence: madeProgress
                    ? { kind: 'stream_terminated', tool_call_count: 2, stream_complete: false }
                    : zeroProof,
                };
              } else {
                outcome = {
                  ok: false,
                  error_code: pick(rng, ['AUTH', 'QUOTA', 'INVALID_REQUEST'] as const),
                  error_message: 'hard failure',
                  modified_files: [],
                  progress_made: false,
                  side_effect_evidence: zeroProof,
                };
              }
              chosen.outcomeDeferred.resolve(outcome);
            }
          } else if (action < 0.66) {
            // Trigger completion_manifest file write (valid or tampered) to exercise verifying_manifest
            const candidates = [...manifestJobs.entries()];
            if (candidates.length > 0) {
              const [jid, spec] = pick(rng, candidates);
              const job = await ledger.getJob(jid);
              if (job && job.status === 'running') {
                await mkdir(spec.cwd, { recursive: true });
                const body = Buffer.from(`payload-${seed}-${step}`);
                await writeFile(join(spec.cwd, spec.validFile), body);
                const validHash = rng() < 0.6 ? sha256Hex(body) : sha256Hex('mismatch');
                await writeFile(
                  spec.manifestPath,
                  JSON.stringify({
                    completed: true,
                    files: [{ path: spec.validFile, size_bytes: body.length, sha256: validHash }],
                  }),
                  'utf8',
                );
              }
            }
          } else if (action < 0.76) {
            // Unblock a parked stopGate (simulating delayed child process exit during cancel or manifest stop)
            const parked = inFlight.filter((a) => a.stopParked);
            if (parked.length > 0) {
              const chosen = pick(rng, parked);
              chosen.stopParked = false;
              chosen.stopGate.resolve();
            }
          } else if (action < 0.86) {
            // Cancel a random job (may be queued, running, verifying_manifest, backoff_r, retry_b, frozen, or terminal)
            const targetId = pick(rng, knownJobIds);
            const op = orch
              .wait({ job_ids: [targetId], cancel: true, wait_timeout_sec: 0 })
              .catch((err: unknown) => {
                assert.ok(err instanceof SadockError, `Unexpected cancel error: ${String(err)}`);
              });
            pendingOperations.push(op);
          } else if (action < 0.94) {
            // Attempt manual retry or breaker reset
            if (rng() < 0.7) {
              const targetId = pick(rng, knownJobIds);
              try {
                await orch.appJobAction({ action: 'retry', target_id: targetId });
                totalManualRetries += 1;
              } catch (err) {
                assert.ok(
                  err instanceof SadockError &&
                    (err.code === 'INVALID_ARGUMENT' || err.code === 'WRITE_SET_CONFLICT'),
                  `Seed ${seed}: unexpected retry error ${String(err)}`,
                );
              }
            } else {
              await orch.appJobAction({ action: 'reset_breaker', target_id: 'mock' });
            }
          } else {
            // Advance virtual clock across timers (manifest poll, contention/retry_b, backoff_r, breaker cooldown)
            const ms = pick(rng, [120, 250, 5_000, 15_000, 60_000] as const);
            await clock.advance(ms, drainFuzz);
          }

          await drainFuzz();
        }

        // Unblock all remaining stopGates and in-flight attempts, drain timers & operations, and verify final consistency
        drainingSeed = true;
        for (const item of inFlight) {
          item.stopParked = false;
          item.stopGate.resolve();
          if (!item.settled) {
            item.settled = true;
            item.outcomeDeferred.resolve({
              ok: true,
              final_answer: 'drained',
              modified_files: [],
              progress_made: true,
              side_effect_evidence: { kind: 'stream_terminated', tool_call_count: 0, stream_complete: true },
            });
          }
        }
        await Promise.all(pendingOperations);
        await clock.advance(120_000, drainFuzz);
        await flushMicrotasks(8);

        for (const job of await ledger.listJobs()) {
          aggregateVisited.add(job.status);
          if (job.cancel_tombstone) {
            assert.equal(
              job.status,
              'cancelled',
              `Seed ${seed}: tombstoned job ${job.job_id} ended in ${job.status} instead of cancelled`,
            );
          }
          if (TERMINAL_JOB_STATUSES.has(job.status)) {
            assert.equal(
              job.active_fingerprint,
              undefined,
              `Seed ${seed}: terminal job ${job.job_id} leaked active_fingerprint`,
            );
          }
        }

        totalTransitions += ledger.transitions.length;
        totalTombstoned += ledger.everTombstoned.size;
        for (const s of ledger.visitedStatuses) aggregateVisited.add(s);

        await orch.shutdown();
        rmSync(seedDir, { recursive: true, force: true });
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }

    assert.equal(
      aggregateVisited.size,
      JOB_STATUSES.length,
      `Expected all 10 job statuses to be exercised across 300 seeds, got ${[...aggregateVisited].join(',')}`,
    );
    assert.ok(totalTransitions >= 1_500, `Expected rich transition volume, got ${totalTransitions}`);
    assert.ok(totalTombstoned >= 150, `Expected substantial tombstone coverage, got ${totalTombstoned}`);
    assert.ok(totalManualRetries >= 10, `Expected manual_retry coverage, got ${totalManualRetries}`);
  });
});
