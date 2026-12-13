import assert from 'node:assert/strict';
import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import {
  SadockError,
  type BatchRecord,
  type InternalDispatchTaskInput,
  type JobCasTransition,
  type JobRecord,
} from '../../src/shared/index.js';
import { computeRequestFingerprint, JsonlLedgerStore } from '../../src/storage/index.js';

const FIXED_TIME = '2026-01-01T00:00:00.000Z';

async function makeTempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'sadock-storage-ledger-'));
}

function expectSadockError(code: SadockError['code'], statusCode?: number) {
  return (error: unknown): boolean =>
    error instanceof SadockError && error.code === code && (statusCode === undefined || error.statusCode === statusCode);
}

function makeJob(
  jobId: string,
  key: string,
  fingerprint: string,
  overrides: Partial<JobRecord> = {},
): JobRecord {
  return {
    job_id: jobId,
    batch_id: 'batch-default',
    idempotency_key: key,
    request_fingerprint: fingerprint,
    name: `job ${jobId}`,
    engine: 'mock',
    model: 'test-model',
    channel: 'test-channel',
    status: 'queued',
    permission_mode: 'read-only',
    readonly_tier: 1,
    state_version: 0,
    prompt: 'test prompt',
    cwd: tmpdir(),
    cancel_tombstone: false,
    nesting_depth: 0,
    created_at: FIXED_TIME,
    updated_at: FIXED_TIME,
    modified_files: [],
    write_paths: [],
    attempts: [],
    ...overrides,
  };
}

function makeBatch(batchId: string, jobIds: string[] = ['placeholder']): BatchRecord {
  return { batch_id: batchId, created_at: FIXED_TIME, host: 'agy', job_ids: jobIds };
}

describe('JSONL ledger storage contracts', () => {
  const tempDirs: string[] = [];

  after(async () => {
    await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
  });

  it('fingerprints intent independent of object key order, but changes with parameter tampering', () => {
    const first: InternalDispatchTaskInput = {
      name: 'red-team',
      engine: 'codex',
      model: 'model-a',
      prompt: 'inspect storage',
      cwd: tmpdir(),
      permission_mode: 'workspace-write',
      idempotency_key: 'request-a',
      timeout_sec: 90,
      completion_manifest: { path: join(tmpdir(), 'manifest.json'), expected_files: ['a.txt'] },
      metadata: { label: 'ignored' },
    };
    const reordered: InternalDispatchTaskInput = {
      metadata: { label: 'different metadata' },
      completion_manifest: { expected_files: ['a.txt'], path: join(tmpdir(), 'manifest.json') },
      timeout_sec: 90,
      idempotency_key: 'different-key',
      permission_mode: 'workspace-write',
      cwd: tmpdir(),
      prompt: 'inspect storage',
      model: 'model-a',
      engine: 'codex',
      name: 'red-team',
    };
    assert.equal(computeRequestFingerprint(first), computeRequestFingerprint(reordered));
    assert.notEqual(
      computeRequestFingerprint(first),
      computeRequestFingerprint({ ...reordered, prompt: 'tampered prompt' }),
    );
  });

  it('replays matching idempotency keys and rolls back an entire conflicting batch', async () => {
    const root = await makeTempDir();
    tempDirs.push(root);
    const store = new JsonlLedgerStore(join(root, 'ledger'));
    await store.init();
    const original = makeJob('job-original', 'key-existing', 'fingerprint-original', {
      batch_id: 'batch-original',
    });
    await store.admitBatch(makeBatch('batch-original'), [original]);

    const replay = makeJob('job-replay', 'key-existing', 'fingerprint-original', {
      batch_id: 'batch-replay',
    });
    const replayResult = await store.admitBatch(makeBatch('batch-replay'), [replay]);
    assert.deepEqual(replayResult.replayed_job_ids, ['job-original']);
    assert.equal(replayResult.jobs[0]?.job_id, 'job-original');
    assert.equal((await store.listJobs()).length, 1);
    assert.deepEqual((await store.getBatch('batch-replay'))?.job_ids, ['job-original']);

    const walPath = join(root, 'ledger', 'events.jsonl');
    const beforeConflict = await readFile(walPath, 'utf8');
    const stagedNew = makeJob('job-staged', 'key-new', 'fingerprint-new', {
      batch_id: 'batch-conflict',
    });
    const conflicting = makeJob('job-conflict', 'key-existing', 'fingerprint-tampered', {
      batch_id: 'batch-conflict',
    });
    await assert.rejects(
      store.admitBatch(makeBatch('batch-conflict'), [stagedNew, conflicting]),
      expectSadockError('IDEMPOTENCY_CONFLICT', 409),
    );

    assert.equal(await store.getJob('job-staged'), undefined);
    assert.equal(await store.getBatch('batch-conflict'), undefined);
    assert.equal((await store.listJobs()).length, 1);
    assert.equal(await readFile(walPath, 'utf8'), beforeConflict);
  });

  it('CAS rejects stale versions and invalid edges, while undefined patches delete optional fields', async () => {
    const root = await makeTempDir();
    tempDirs.push(root);
    const store = new JsonlLedgerStore(join(root, 'ledger'));
    await store.init();
    const job = makeJob('job-cas', 'key-cas', 'fingerprint-cas', { batch_id: 'batch-cas' });
    await store.admitBatch(makeBatch('batch-cas'), [job]);

    assert.equal(await store.casJob('job-cas', 99, { to: 'running' }), undefined);
    await assert.rejects(
      store.casJob('job-cas', 0, { to: 'succeeded' }),
      expectSadockError('INVALID_ARGUMENT', 400),
    );
    const running = await store.casJob('job-cas', 0, { to: 'running', patch: { session_id: 'session-1' } });
    assert.equal(running?.state_version, 1);
    assert.equal(running?.session_id, 'session-1');

    const deletionPatch = { session_id: undefined } as unknown as NonNullable<JobCasTransition['patch']>;
    const succeeded = await store.casJob('job-cas', 1, { to: 'succeeded', patch: deletionPatch });
    assert.equal(succeeded?.status, 'succeeded');
    assert.equal(succeeded?.state_version, 2);
    assert.equal(Object.hasOwn(succeeded ?? {}, 'session_id'), false);
    assert.equal(Object.hasOwn((await store.getJob('job-cas')) ?? {}, 'session_id'), false);
  });

  it('keeps cancellation tombstones irreversible and performs no terminal cancellation write', async () => {
    const root = await makeTempDir();
    tempDirs.push(root);
    const store = new JsonlLedgerStore(join(root, 'ledger'));
    await store.init();
    const queued = makeJob('job-cancel', 'key-cancel', 'fingerprint-cancel', {
      batch_id: 'batch-cancel',
    });
    const terminal = makeJob('job-terminal', 'key-terminal', 'fingerprint-terminal', {
      batch_id: 'batch-cancel',
      status: 'succeeded',
      state_version: 3,
      ended_at: FIXED_TIME,
    });
    await store.admitBatch(makeBatch('batch-cancel'), [queued, terminal]);

    const tombstoned = await store.markCancelTombstone('job-cancel');
    assert.equal(tombstoned?.cancel_tombstone, true);
    await assert.rejects(
      store.casJob('job-cancel', tombstoned?.state_version ?? -1, { to: 'running' }),
      expectSadockError('INVALID_ARGUMENT', 400),
    );
    const cancelled = await store.casJob('job-cancel', tombstoned?.state_version ?? -1, { to: 'cancelled' });
    assert.equal(cancelled?.status, 'cancelled');
    assert.equal(cancelled?.cancel_tombstone, true);

    const walPath = join(root, 'ledger', 'events.jsonl');
    const snapshotPath = join(root, 'ledger', 'snapshot.json');
    const walBeforeTerminalCancel = await readFile(walPath, 'utf8');
    const snapshotBeforeTerminalCancel = await readFile(snapshotPath, 'utf8');
    const terminalResult = await store.markCancelTombstone('job-terminal');
    assert.equal(terminalResult?.state_version, 3);
    assert.equal(terminalResult?.cancel_tombstone, false);
    assert.equal(await readFile(walPath, 'utf8'), walBeforeTerminalCancel);
    assert.equal(await readFile(snapshotPath, 'utf8'), snapshotBeforeTerminalCancel);
  });

  it('paginates logs by UTF-8 byte budget and resumes at the returned cursor', async () => {
    const root = await makeTempDir();
    tempDirs.push(root);
    const store = new JsonlLedgerStore(join(root, 'ledger'));
    await store.init();
    const job = makeJob('job-logs', 'key-logs', 'fingerprint-logs', { batch_id: 'batch-logs' });
    await store.admitBatch(makeBatch('batch-logs'), [job]);
    await store.appendLog('job-logs', { ts: FIXED_TIME, stream: 'stdout', text: '甲' });
    await store.appendLog('job-logs', { ts: FIXED_TIME, stream: 'stderr', text: '😀' });
    await store.appendLog('job-logs', { ts: FIXED_TIME, stream: 'event', text: 'b' });

    const first = await store.readLogs('job-logs', 0, 4);
    assert.deepEqual(first.entries.map((entry) => entry.text), ['甲']);
    assert.equal(first.hasMore, true);
    assert.equal(first.nextCursor, 2);
    const second = await store.readLogs('job-logs', first.nextCursor, 4);
    assert.deepEqual(second.entries.map((entry) => entry.text), ['😀']);
    assert.equal(second.hasMore, true);
    assert.equal(second.nextCursor, 3);
    const third = await store.readLogs('job-logs', second.nextCursor, 4);
    assert.deepEqual(third.entries.map((entry) => entry.text), ['b']);
    assert.equal(third.hasMore, false);
    assert.equal(third.nextCursor, undefined);
  });

  it('truncates a torn final WAL line on init but fails closed on a corrupted middle CRC', async () => {
    const tornRoot = await makeTempDir();
    tempDirs.push(tornRoot);
    const tornStore = new JsonlLedgerStore(join(tornRoot, 'ledger'));
    await tornStore.init();
    const job = makeJob('job-recovery', 'key-recovery', 'fingerprint-recovery', {
      batch_id: 'batch-recovery',
    });
    await tornStore.admitBatch(makeBatch('batch-recovery'), [job]);
    const tornWalPath = join(tornRoot, 'ledger', 'events.jsonl');
    const completeWal = await readFile(tornWalPath);
    await appendFile(tornWalPath, '{"seq":2,"ts":"power-loss');

    const recovered = new JsonlLedgerStore(join(tornRoot, 'ledger'));
    await recovered.init();
    assert.deepEqual(await readFile(tornWalPath), completeWal);
    assert.equal((await recovered.getJob('job-recovery'))?.request_fingerprint, 'fingerprint-recovery');

    const corruptRoot = await makeTempDir();
    tempDirs.push(corruptRoot);
    const corruptStore = new JsonlLedgerStore(join(corruptRoot, 'ledger'));
    await corruptStore.init();
    const corruptJob = makeJob('job-corrupt', 'key-corrupt', 'fingerprint-one', {
      batch_id: 'batch-corrupt',
    });
    await corruptStore.admitBatch(makeBatch('batch-corrupt'), [corruptJob]);
    await corruptStore.saveBatch({
      batch_id: 'batch-second-event',
      created_at: FIXED_TIME,
      host: 'agy',
      job_ids: ['job-corrupt'],
    });
    const corruptWalPath = join(corruptRoot, 'ledger', 'events.jsonl');
    const lines = (await readFile(corruptWalPath, 'utf8')).trimEnd().split('\n');
    assert.equal(lines.length, 2);
    const firstLine = lines[0];
    assert.ok(firstLine);
    assert.match(firstLine, /fingerprint-one/);
    lines[0] = firstLine.replace('fingerprint-one', 'fingerprint-tampered');
    await writeFile(corruptWalPath, `${lines.join('\n')}\n`);

    const failClosed = new JsonlLedgerStore(join(corruptRoot, 'ledger'));
    await assert.rejects(failClosed.init(), expectSadockError('INTERNAL_ERROR', 500));
  });

  it('prunes expired terminal jobs only and retains non-terminal jobs regardless of age', async () => {
    const root = await makeTempDir();
    tempDirs.push(root);
    const store = new JsonlLedgerStore(join(root, 'ledger'));
    await store.init();
    const expiredTerminal = makeJob('job-expired', 'key-expired', 'fp-expired', {
      batch_id: 'batch-prune',
      status: 'succeeded',
      created_at: '2020-01-01T00:00:00.000Z',
      updated_at: '2020-01-01T00:00:00.000Z',
      ended_at: '2020-01-01T00:00:00.000Z',
    });
    const recentTerminal = makeJob('job-recent', 'key-recent', 'fp-recent', {
      batch_id: 'batch-prune',
      status: 'failed',
      created_at: '2026-01-07T00:00:00.000Z',
      updated_at: '2026-01-07T00:00:00.000Z',
      ended_at: '2026-01-07T00:00:00.000Z',
    });
    const oldNonTerminal = makeJob('job-active-old', 'key-active-old', 'fp-active-old', {
      batch_id: 'batch-prune',
      created_at: '2020-01-01T00:00:00.000Z',
      updated_at: '2020-01-01T00:00:00.000Z',
    });
    await store.admitBatch(makeBatch('batch-prune'), [expiredTerminal, recentTerminal, oldNonTerminal]);

    assert.equal(await store.pruneExpired(7, new Date('2026-01-08T00:00:00.000Z')), 1);
    assert.equal(await store.getJob('job-expired'), undefined);
    assert.equal((await store.getJob('job-recent'))?.status, 'failed');
    assert.equal((await store.getJob('job-active-old'))?.status, 'queued');
  });
});
