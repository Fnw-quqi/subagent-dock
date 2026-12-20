import { mkdir, open, readFile, readdir, rename, rm } from 'node:fs/promises';
import { type FileHandle } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { crc32 } from 'node:zlib';
import {
  BatchRecordSchema,
  JobLogEntrySchema,
  JobRecordSchema,
  SadockError,
  isTerminalStatus,
  validateJobTransition,
  type BatchAdmissionResult,
  type BatchRecord,
  type ILedgerStore,
  type IdempotencyLookupResult,
  type InternalEngineKind,
  type JobCasPatch,
  type JobCasTransition,
  type JobLogEntry,
  type JobRecord,
  type ProcessFingerprint,
  type ReconciliationResult,
} from '../shared/index.js';

const DEFAULT_LOG_READ_BYTES = 64 * 1024;
const DAY_MS = 24 * 60 * 60 * 1000;
const WAL_TYPES = ['admit_batch', 'cas_job', 'cancel_tombstone', 'save_batch', 'prune_jobs'] as const;
type WalType = (typeof WAL_TYPES)[number];

const IMMUTABLE_JOB_FIELDS: ReadonlySet<string> = new Set([
  'job_id',
  'batch_id',
  'idempotency_key',
  'request_fingerprint',
  'status',
  'state_version',
  'cancel_tombstone',
]);

interface WalRecord {
  seq: number;
  ts: string;
  crc32: number;
  type: WalType;
  payload: Record<string, unknown>;
}

interface SnapshotData {
  last_seq: number;
  jobs: JobRecord[];
  batches: BatchRecord[];
}

interface LineSpan {
  text: string;
  start: number;
}

type ParsedWalLine =
  | { kind: 'ok'; record: WalRecord }
  | { kind: 'bad'; message: string };

type ReconcileCandidate = { jobId: string; fingerprint: ProcessFingerprint };

function corrupt(message: string, cause?: unknown): SadockError {
  if (cause !== undefined) return new SadockError('INTERNAL_ERROR', message, { cause });
  return new SadockError('INTERNAL_ERROR', message);
}

function errnoCode(err: unknown): string | undefined {
  if (typeof err !== 'object' || err === null || !('code' in err)) return undefined;
  const code = (err as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isWalType(value: string): value is WalType {
  return (WAL_TYPES as readonly string[]).includes(value);
}

function cloneJson<T>(value: T): T {
  const text = JSON.stringify(value);
  if (text === undefined) throw new TypeError('Value is not JSON-serializable');
  return JSON.parse(text) as T;
}

function canonicalize(value: unknown, seen: WeakSet<object>): unknown {
  if (value === undefined) return undefined;
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('Non-finite number in ledger JSON');
    return value;
  }
  if (typeof value !== 'object') throw new TypeError('Unsupported ledger JSON value');
  if (seen.has(value)) throw new TypeError('Circular ledger JSON');
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => {
        const next = canonicalize(item, seen);
        return next === undefined ? null : next;
      });
    }
    const record = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      const next = canonicalize(record[key], seen);
      if (next !== undefined) out[key] = next;
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function canonicalJson(value: unknown): string {
  const canonical = canonicalize(value, new WeakSet());
  if (canonical === undefined) throw new TypeError('Empty ledger JSON');
  return JSON.stringify(canonical);
}

function walChecksum(seq: number, ts: string, type: string, payload: unknown): number {
  const json = canonicalJson({ payload, seq, ts, type });
  return crc32(Buffer.from(json, 'utf8')) >>> 0;
}

function splitLines(buf: Buffer): { lines: LineSpan[]; incompleteStart: number | undefined } {
  const lines: LineSpan[] = [];
  let start = 0;
  for (let i = 0; i < buf.length; i += 1) {
    if (buf[i] === 0x0a) {
      lines.push({ text: buf.subarray(start, i).toString('utf8'), start });
      start = i + 1;
    }
  }
  return { lines, incompleteStart: start < buf.length ? start : undefined };
}

function parseWalLine(text: string): ParsedWalLine {
  if (text.length === 0) return { kind: 'bad', message: 'empty WAL line' };
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch {
    return { kind: 'bad', message: 'malformed JSON' };
  }
  if (!isPlainObject(value)) return { kind: 'bad', message: 'WAL entry is not a JSON object' };
  const seq = value['seq'];
  const ts = value['ts'];
  const sum = value['crc32'];
  const type = value['type'];
  if (!Object.hasOwn(value, 'payload')) return { kind: 'bad', message: 'missing payload' };
  const payload = value['payload'];
  if (typeof seq !== 'number' || !Number.isInteger(seq) || seq < 1) {
    return { kind: 'bad', message: 'invalid seq' };
  }
  if (typeof ts !== 'string' || ts.length === 0) return { kind: 'bad', message: 'invalid ts' };
  if (typeof sum !== 'number' || !Number.isInteger(sum) || sum < 0 || sum > 0xffffffff) {
    return { kind: 'bad', message: 'invalid crc32' };
  }
  if (typeof type !== 'string') return { kind: 'bad', message: 'invalid type' };
  let expected: number;
  try {
    expected = walChecksum(seq, ts, type, payload);
  } catch {
    return { kind: 'bad', message: 'unserializable payload for crc32' };
  }
  if (expected !== sum) return { kind: 'bad', message: 'crc32 mismatch' };
  if (!isWalType(type)) return { kind: 'bad', message: `unknown type ${type}` };
  if (!isPlainObject(payload)) return { kind: 'bad', message: 'payload is not an object' };
  return { kind: 'ok', record: { seq, ts, crc32: sum, type, payload } };
}

function applyPatch(current: JobRecord, patch: JobCasPatch | undefined): Record<string, unknown> {
  const draft: Record<string, unknown> = cloneJson(current) as Record<string, unknown>;
  if (patch === undefined) return draft;
  const fields = patch as Record<string, unknown>;
  for (const key of Object.keys(fields)) {
    if (IMMUTABLE_JOB_FIELDS.has(key)) continue;
    const value = fields[key];
    if (value === undefined) delete draft[key];
    else draft[key] = value;
  }
  return draft;
}

async function readOptional(file: string): Promise<Buffer | undefined> {
  try {
    return await readFile(file);
  } catch (err) {
    if (errnoCode(err) === 'ENOENT') return undefined;
    throw err;
  }
}

export class JsonlLedgerStore implements ILedgerStore {
  public readonly ledgerDir: string;
  private readonly jobs = new Map<string, JobRecord>();
  private readonly idempotencyIndex = new Map<string, string>();
  private readonly sessionIndex = new Map<string, string>();
  private readonly batches = new Map<string, BatchRecord>();
  private readonly logCache = new Map<string, JobLogEntry[]>();
  private lastSeq = 0;
  private ready = false;
  private gate: Promise<void> = Promise.resolve();

  public constructor(ledgerDir: string) {
    this.ledgerDir = ledgerDir;
  }

  public async init(): Promise<void> {
    await this.exclusive(async () => {
      this.ready = false;
      this.reset();
      try {
        await this.loadFromDisk();
        this.ready = true;
      } catch (err) {
        this.reset();
        this.ready = false;
        throw err;
      }
    });
  }

  public async lookupIdempotency(
    idempotencyKey: string,
    requestFingerprint: string,
  ): Promise<IdempotencyLookupResult> {
    return this.exclusive(async () => {
      this.assertReady();
      const existing = this.jobByIdempotency(idempotencyKey);
      if (existing === undefined) return { state: 'new' };
      if (existing.request_fingerprint === requestFingerprint) {
        return { state: 'existing_match', existingJob: cloneJson(existing) };
      }
      return { state: 'existing_conflict', existingJob: cloneJson(existing) };
    });
  }

  public async admitBatch(batch: BatchRecord, jobs: readonly JobRecord[]): Promise<BatchAdmissionResult> {
    return this.exclusive(async () => {
      this.assertReady();
      const ordered: JobRecord[] = [];
      const replayed: string[] = [];
      const staged: JobRecord[] = [];
      const stagedIds = new Set<string>();
      const stagedByKey = new Map<string, JobRecord>();

      for (const incoming of jobs) {
        const key = incoming.idempotency_key;
        const canonical = this.jobByIdempotency(key) ?? stagedByKey.get(key);
        if (canonical !== undefined) {
          if (canonical.request_fingerprint !== incoming.request_fingerprint) {
            throw new SadockError(
              'IDEMPOTENCY_CONFLICT',
              `Idempotency conflict for key ${JSON.stringify(key)}`,
              { details: { idempotency_key: key, existing_job_id: canonical.job_id } },
            );
          }
          ordered.push(canonical);
          replayed.push(canonical.job_id);
          continue;
        }
        const parsed = cloneJson(JobRecordSchema.parse(incoming));
        if (this.jobs.has(parsed.job_id) || stagedIds.has(parsed.job_id)) {
          throw new SadockError('INVALID_ARGUMENT', `Duplicate job_id ${parsed.job_id}`);
        }
        staged.push(parsed);
        stagedIds.add(parsed.job_id);
        stagedByKey.set(key, parsed);
        ordered.push(parsed);
      }

      const storedBatch = cloneJson(BatchRecordSchema.parse({
        ...batch,
        job_ids: ordered.map((job) => job.job_id),
      }));
      await this.commit('admit_batch', { batch: storedBatch, jobs: staged });
      return {
        jobs: ordered.map((job) => cloneJson(job)),
        replayed_job_ids: replayed,
      };
    });
  }

  public async casJob(
    jobId: string,
    expectedStateVersion: number,
    transition: JobCasTransition,
  ): Promise<JobRecord | undefined> {
    return this.exclusive(async () => {
      this.assertReady();
      const current = this.jobs.get(jobId);
      if (current === undefined || current.state_version !== expectedStateVersion) return undefined;
      const verdict = validateJobTransition({
        from: current.status,
        to: transition.to,
        cancelTombstone: current.cancel_tombstone,
        trigger: transition.trigger,
      });
      if (!verdict.allowed) {
        throw new SadockError(
          'INVALID_ARGUMENT',
          `Invalid job transition ${current.status} -> ${transition.to} (${verdict.reason ?? 'rejected'})`,
        );
      }
      const draft = applyPatch(current, transition.patch);
      draft['status'] = transition.to;
      draft['state_version'] = current.state_version + 1;
      const next = cloneJson(JobRecordSchema.parse(draft));
      await this.commit('cas_job', { job: next });
      return cloneJson(this.jobs.get(jobId) ?? next);
    });
  }

  public async markCancelTombstone(jobId: string): Promise<JobRecord | undefined> {
    return this.exclusive(async () => {
      this.assertReady();
      const current = this.jobs.get(jobId);
      if (current === undefined) return undefined;
      if (isTerminalStatus(current.status)) return cloneJson(current);
      const next = cloneJson(JobRecordSchema.parse({
        ...current,
        cancel_tombstone: true,
        state_version: current.state_version + 1,
      }));
      await this.commit('cancel_tombstone', { job: next });
      return cloneJson(this.jobs.get(jobId) ?? next);
    });
  }

  public async reconcileNonTerminalJobs(
    probe: (fingerprint: ProcessFingerprint) => Promise<boolean>,
  ): Promise<ReconciliationResult> {
    const candidates = await this.exclusive(async () => {
      this.assertReady();
      const list: ReconcileCandidate[] = [];
      for (const job of this.jobs.values()) {
        if (isTerminalStatus(job.status) || job.active_fingerprint === undefined) continue;
        list.push({ jobId: job.job_id, fingerprint: cloneJson(job.active_fingerprint) });
      }
      return list;
    });
    const adopted: string[] = [];
    const orphaned: string[] = [];
    for (const candidate of candidates) {
      if (await probe(candidate.fingerprint)) adopted.push(candidate.jobId);
      else orphaned.push(candidate.jobId);
    }
    return { adopted_job_ids: adopted, orphaned_job_ids: orphaned };
  }

  public async getJob(jobId: string): Promise<JobRecord | undefined> {
    return this.exclusive(async () => {
      this.assertReady();
      const job = this.jobs.get(jobId);
      return job === undefined ? undefined : cloneJson(job);
    });
  }

  public async getJobByIdempotencyKey(idempotencyKey: string): Promise<JobRecord | undefined> {
    return this.exclusive(async () => {
      this.assertReady();
      const job = this.jobByIdempotency(idempotencyKey);
      return job === undefined ? undefined : cloneJson(job);
    });
  }

  public async getJobBySessionId(sessionId: string): Promise<JobRecord | undefined> {
    return this.exclusive(async () => {
      this.assertReady();
      const jobId = this.sessionIndex.get(sessionId);
      if (jobId === undefined) return undefined;
      const job = this.jobs.get(jobId);
      return job === undefined ? undefined : cloneJson(job);
    });
  }

  public async listJobsBySession(engine: InternalEngineKind, sessionId: string): Promise<JobRecord[]> {
    return this.exclusive(async () => {
      this.assertReady();
      return [...this.jobs.values()]
        .filter((job) => job.engine === engine && job.session_id === sessionId)
        .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at))
        .map((job) => cloneJson(job));
    });
  }

  public async listJobs(): Promise<JobRecord[]> {
    return this.exclusive(async () => {
      this.assertReady();
      return [...this.jobs.values()].map((job) => cloneJson(job));
    });
  }

  public async saveBatch(batch: BatchRecord): Promise<void> {
    await this.exclusive(async () => {
      this.assertReady();
      const stored = cloneJson(BatchRecordSchema.parse(batch));
      await this.commit('save_batch', { batch: stored });
    });
  }

  public async getBatch(batchId: string): Promise<BatchRecord | undefined> {
    return this.exclusive(async () => {
      this.assertReady();
      const batch = this.batches.get(batchId);
      return batch === undefined ? undefined : cloneJson(batch);
    });
  }

  public async appendLog(jobId: string, entry: Omit<JobLogEntry, 'seq'>): Promise<JobLogEntry> {
    return this.exclusive(async () => {
      this.assertReady();
      if (!this.jobs.has(jobId)) throw new SadockError('NOT_FOUND', `Job not found: ${jobId}`);
      const existing = await this.ensureLogs(jobId);
      const last = existing.at(-1);
      const seq = last === undefined ? 1 : last.seq + 1;
      const stored = cloneJson(JobLogEntrySchema.parse({ ...entry, seq }));
      const dir = this.jobLogDir(jobId);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await this.appendDurable(join(dir, 'entries.jsonl'), dir, `${JSON.stringify(stored)}\n`);
      existing.push(stored);
      return cloneJson(stored);
    });
  }

  public async readLogs(
    jobId: string,
    cursor?: number,
    limitBytes?: number,
  ): Promise<{ entries: JobLogEntry[]; nextCursor?: number; hasMore: boolean }> {
    return this.exclusive(async () => {
      this.assertReady();
      if (!this.jobs.has(jobId)) throw new SadockError('NOT_FOUND', `Job not found: ${jobId}`);
      const start = cursor ?? 0;
      if (!Number.isInteger(start) || start < 0) {
        throw new SadockError('INVALID_ARGUMENT', 'cursor must be a non-negative integer');
      }
      const budget = limitBytes === undefined ? DEFAULT_LOG_READ_BYTES : limitBytes;
      if (!Number.isFinite(budget) || budget < 0) {
        throw new SadockError('INVALID_ARGUMENT', 'limitBytes must be a non-negative finite number');
      }
      const all = await this.ensureLogs(jobId);
      const entries: JobLogEntry[] = [];
      let used = 0;
      let hasMore = false;
      let nextCursor: number | undefined;
      for (const entry of all) {
        if (entry.seq < start) continue;
        const size = Buffer.byteLength(entry.text, 'utf8');
        if (entries.length > 0 && (used >= budget || used + size > budget)) {
          hasMore = true;
          nextCursor = entry.seq;
          break;
        }
        entries.push(cloneJson(entry));
        used += size;
      }
      const result: { entries: JobLogEntry[]; nextCursor?: number; hasMore: boolean } = { entries, hasMore };
      if (nextCursor !== undefined) result.nextCursor = nextCursor;
      return result;
    });
  }

  public async pruneExpired(retentionDays: number, now?: Date): Promise<number> {
    return this.exclusive(async () => {
      this.assertReady();
      if (!Number.isFinite(retentionDays) || retentionDays < 0) {
        throw new SadockError('INVALID_ARGUMENT', 'retentionDays must be a non-negative finite number');
      }
      const nowMs = (now ?? new Date()).getTime();
      const maxAgeMs = retentionDays * DAY_MS;
      const doomed: string[] = [];
      for (const job of this.jobs.values()) {
        if (!isTerminalStatus(job.status)) continue;
        const stamp = Date.parse(job.ended_at ?? job.updated_at ?? job.created_at);
        if (!Number.isFinite(stamp)) continue;
        if (nowMs - stamp >= maxAgeMs) doomed.push(job.job_id);
      }
      if (doomed.length === 0) return 0;
      await this.commit('prune_jobs', { job_ids: doomed });
      return doomed.length;
    });
  }

  private async loadFromDisk(): Promise<void> {
    await mkdir(this.ledgerDir, { recursive: true, mode: 0o700 });
    await mkdir(join(this.ledgerDir, 'logs'), { recursive: true, mode: 0o700 });
    await this.cleanupTemps();
    const snapshot = await this.loadSnapshot();
    const records = await this.readWal();
    const first = records[0];
    if (first !== undefined && first.seq > snapshot.last_seq + 1) {
      throw corrupt(`Ledger WAL seq ${first.seq} is ahead of snapshot last_seq ${snapshot.last_seq}`);
    }
    const replay: WalRecord[] = [];
    for (const record of records) {
      if (record.seq > snapshot.last_seq) replay.push(record);
    }
    const replayFirst = replay[0];
    if (replayFirst !== undefined && replayFirst.seq !== snapshot.last_seq + 1) {
      throw corrupt('Ledger WAL has a sequence gap after the snapshot');
    }
    this.reset();
    this.lastSeq = snapshot.last_seq;
    for (const batch of snapshot.batches) this.batches.set(batch.batch_id, batch);
    for (const job of snapshot.jobs) this.rememberJob(job);
    for (const record of replay) {
      await this.applyRecord(record);
      this.lastSeq = record.seq;
    }
    const last = records[records.length - 1];
    const walMax = last === undefined ? 0 : last.seq;
    if (walMax < snapshot.last_seq) await this.truncateWalToZero();
    else if (replay.length > 0) await this.persistSnapshot();
  }

  private async commit(type: WalType, payload: unknown): Promise<void> {
    const stablePayload = cloneJson(payload);
    const seq = this.lastSeq + 1;
    const ts = new Date().toISOString();
    const record: WalRecord = {
      seq,
      ts,
      crc32: walChecksum(seq, ts, type, stablePayload),
      type,
      payload: isPlainObject(stablePayload) ? stablePayload : {},
    };
    if (!isPlainObject(stablePayload)) throw corrupt('Ledger event payload must be an object');
    record.payload = stablePayload;
    record.crc32 = walChecksum(seq, ts, type, record.payload);
    await this.appendDurable(this.walPath(), this.ledgerDir, `${JSON.stringify({
      seq: record.seq,
      ts: record.ts,
      crc32: record.crc32,
      type: record.type,
      payload: record.payload,
    })}\n`);
    this.lastSeq = seq;
    await this.applyRecord(record);
    await this.persistSnapshot();
  }

  private async applyRecord(record: WalRecord): Promise<void> {
    const payload = record.payload;
    switch (record.type) {
      case 'admit_batch': {
        const jobsRaw = payload['jobs'];
        if (!Array.isArray(jobsRaw)) throw corrupt(`Corrupt admit_batch ${record.seq}`);
        let batch: BatchRecord;
        try {
          batch = BatchRecordSchema.parse(payload['batch']);
        } catch (err) {
          throw corrupt(`Corrupt admit_batch ${record.seq}`, err);
        }
        const jobs: JobRecord[] = [];
        for (const jobRaw of jobsRaw) {
          try {
            jobs.push(cloneJson(JobRecordSchema.parse(jobRaw)));
          } catch (err) {
            throw corrupt(`Corrupt admit_batch ${record.seq}`, err);
          }
        }
        for (const job of jobs) this.rememberJob(job);
        this.batches.set(batch.batch_id, batch);
        return;
      }
      case 'cas_job':
      case 'cancel_tombstone': {
        try {
          this.rememberJob(cloneJson(JobRecordSchema.parse(payload['job'])));
        } catch (err) {
          throw corrupt(`Corrupt ${record.type} ${record.seq}`, err);
        }
        return;
      }
      case 'save_batch': {
        try {
          const batch = BatchRecordSchema.parse(payload['batch']);
          this.batches.set(batch.batch_id, batch);
        } catch (err) {
          throw corrupt(`Corrupt save_batch ${record.seq}`, err);
        }
        return;
      }
      case 'prune_jobs': {
        const ids = payload['job_ids'];
        if (!Array.isArray(ids)) throw corrupt(`Corrupt prune_jobs ${record.seq}`);
        const jobIds: string[] = [];
        for (const id of ids) {
          if (typeof id !== 'string' || id.length === 0) throw corrupt(`Corrupt prune_jobs ${record.seq}`);
          jobIds.push(id);
        }
        for (const jobId of jobIds) this.forgetJob(jobId);
        for (const jobId of jobIds) {
          const dir = this.tryJobLogDir(jobId);
          if (dir !== undefined) await rm(dir, { recursive: true, force: true });
        }
        return;
      }
      default: {
        const neverType: never = record.type;
        throw corrupt(`Corrupt ledger event ${String(neverType)}`);
      }
    }
  }

  private async readWal(): Promise<WalRecord[]> {
    const buf = await readOptional(this.walPath());
    if (buf === undefined || buf.length === 0) return [];
    const split = splitLines(buf);
    const records: WalRecord[] = [];
    for (const [index, line] of split.lines.entries()) {
      const parsed = parseWalLine(line.text);
      if (parsed.kind === 'bad') throw corrupt(`Corrupt ledger WAL at line ${index + 1}: ${parsed.message}`);
      const prev = records[records.length - 1];
      if (prev !== undefined && parsed.record.seq !== prev.seq + 1) {
        throw corrupt(
          `Corrupt ledger WAL at line ${index + 1}: expected seq ${prev.seq + 1} but found ${parsed.record.seq}`,
        );
      }
      records.push(parsed.record);
    }
    if (split.incompleteStart !== undefined) {
      await this.truncateFile(this.walPath(), split.incompleteStart);
    }
    return records;
  }

  private async loadSnapshot(): Promise<SnapshotData> {
    const buf = await readOptional(this.snapshotPath());
    if (buf === undefined) return { last_seq: 0, jobs: [], batches: [] };
    let value: unknown;
    try {
      value = JSON.parse(buf.toString('utf8')) as unknown;
    } catch (err) {
      throw corrupt('Corrupt ledger snapshot', err);
    }
    if (!isPlainObject(value)) throw corrupt('Corrupt ledger snapshot');
    const lastSeq = value['last_seq'];
    const jobsRaw = value['jobs'];
    const batchesRaw = value['batches'];
    if (typeof lastSeq !== 'number' || !Number.isInteger(lastSeq) || lastSeq < 0) {
      throw corrupt('Corrupt ledger snapshot sequence');
    }
    if (!Array.isArray(jobsRaw) || !Array.isArray(batchesRaw)) throw corrupt('Corrupt ledger snapshot contents');
    try {
      return {
        last_seq: lastSeq,
        jobs: jobsRaw.map((job) => JobRecordSchema.parse(job)),
        batches: batchesRaw.map((batch) => BatchRecordSchema.parse(batch)),
      };
    } catch (err) {
      throw corrupt('Corrupt ledger snapshot records', err);
    }
  }

  private async persistSnapshot(): Promise<void> {
    const body = canonicalJson({
      batches: [...this.batches.values()],
      jobs: [...this.jobs.values()],
      last_seq: this.lastSeq,
    });
    const tmp = join(
      this.ledgerDir,
      `.snapshot-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.tmp`,
    );
    const bytes = Buffer.from(`${body}\n`, 'utf8');
    let fh: FileHandle | undefined;
    try {
      fh = await open(tmp, 'w', 0o600);
      const written = await fh.write(bytes);
      if (written.bytesWritten !== bytes.length) throw corrupt('Short write to ledger snapshot');
      await fh.sync();
    } catch (err) {
      await rm(tmp, { force: true });
      throw err;
    } finally {
      if (fh !== undefined) await fh.close();
    }
    try {
      await rename(tmp, this.snapshotPath());
    } catch (err) {
      await rm(tmp, { force: true });
      throw err;
    }
    await this.syncDir(this.ledgerDir);
  }

  private async appendDurable(file: string, directory: string, text: string): Promise<void> {
    const bytes = Buffer.from(text, 'utf8');
    const fh = await open(file, 'a', 0o600);
    try {
      const written = await fh.write(bytes);
      if (written.bytesWritten !== bytes.length) throw corrupt(`Short write to ${file}`);
      await fh.sync();
    } finally {
      await fh.close();
    }
    await this.syncDir(directory);
  }

  private async truncateFile(file: string, length: number): Promise<void> {
    const fh = await open(file, 'r+');
    try {
      await fh.truncate(length);
      await fh.sync();
    } finally {
      await fh.close();
    }
  }

  private async truncateWalToZero(): Promise<void> {
    if ((await readOptional(this.walPath())) === undefined) return;
    await this.truncateFile(this.walPath(), 0);
  }

  private async syncDir(dir: string): Promise<void> {
    let fh: FileHandle | undefined;
    try {
      fh = await open(dir, 'r');
      await fh.sync();
    } catch (err) {
      const code = errnoCode(err);
      if (
        code === 'EISDIR' ||
        code === 'EINVAL' ||
        code === 'ENOTSUP' ||
        code === 'EPERM' ||
        code === 'EACCES' ||
        code === 'EBADF' ||
        code === 'ENOENT'
      ) {
        return;
      }
      throw err;
    } finally {
      if (fh !== undefined) await fh.close();
    }
  }

  private async cleanupTemps(): Promise<void> {
    let names: string[];
    try {
      names = await readdir(this.ledgerDir);
    } catch (err) {
      if (errnoCode(err) === 'ENOENT') return;
      throw err;
    }
    for (const name of names) {
      if (name.startsWith('.snapshot-') && name.endsWith('.tmp')) {
        await rm(join(this.ledgerDir, name), { force: true });
      }
    }
  }

  private async ensureLogs(jobId: string): Promise<JobLogEntry[]> {
    const cached = this.logCache.get(jobId);
    if (cached !== undefined) return cached;
    const loaded = await this.readLogFile(jobId);
    this.logCache.set(jobId, loaded);
    return loaded;
  }

  private async readLogFile(jobId: string): Promise<JobLogEntry[]> {
    const file = join(this.jobLogDir(jobId), 'entries.jsonl');
    const buf = await readOptional(file);
    if (buf === undefined || buf.length === 0) return [];
    const split = splitLines(buf);
    if (split.incompleteStart !== undefined) await this.truncateFile(file, split.incompleteStart);
    const entries: JobLogEntry[] = [];
    for (const [index, line] of split.lines.entries()) {
      let value: unknown;
      try {
        value = JSON.parse(line.text) as unknown;
      } catch (err) {
        throw corrupt(`Corrupt job log for ${jobId} at line ${index + 1}`, err);
      }
      try {
        entries.push(JobLogEntrySchema.parse(value));
      } catch (err) {
        throw corrupt(`Corrupt job log for ${jobId} at line ${index + 1}`, err);
      }
    }
    return entries;
  }

  private rememberJob(job: JobRecord): void {
    const previous = this.jobs.get(job.job_id);
    if (previous !== undefined && previous.idempotency_key !== job.idempotency_key) {
      if (this.idempotencyIndex.get(previous.idempotency_key) === job.job_id) {
        this.idempotencyIndex.delete(previous.idempotency_key);
      }
    }
    this.jobs.set(job.job_id, job);
    this.idempotencyIndex.set(job.idempotency_key, job.job_id);
    if (previous?.session_id !== undefined && previous.session_id !== job.session_id &&
        this.sessionIndex.get(previous.session_id) === job.job_id) {
      this.reindexSession(previous.session_id);
    }
    if (job.session_id === undefined) return;
    // A late status update on an older turn must not move the session head backwards.
    if (previous?.session_id === job.session_id && previous.created_at === job.created_at) return;
    const headId = this.sessionIndex.get(job.session_id);
    const head = headId === undefined ? undefined : this.jobs.get(headId);
    if (previous && head) {
      this.reindexSession(job.session_id);
    } else if (!head || Date.parse(job.created_at) >= Date.parse(head.created_at)) {
      this.sessionIndex.set(job.session_id, job.job_id);
    }
  }

  private reindexSession(sessionId: string): void {
    let latest: JobRecord | undefined;
    for (const job of this.jobs.values()) {
      if (job.session_id !== sessionId) continue;
      // Map iteration preserves insertion order, so the last equal timestamp wins.
      if (!latest || Date.parse(job.created_at) >= Date.parse(latest.created_at)) latest = job;
    }
    if (latest) this.sessionIndex.set(sessionId, latest.job_id);
    else this.sessionIndex.delete(sessionId);
  }

  private forgetJob(jobId: string): void {
    const job = this.jobs.get(jobId);
    if (job === undefined) return;
    this.jobs.delete(jobId);
    if (this.idempotencyIndex.get(job.idempotency_key) === jobId) {
      this.idempotencyIndex.delete(job.idempotency_key);
    }
    if (job.session_id !== undefined && this.sessionIndex.get(job.session_id) === jobId) {
      this.reindexSession(job.session_id);
    }
    this.logCache.delete(jobId);
  }

  private jobByIdempotency(key: string): JobRecord | undefined {
    const jobId = this.idempotencyIndex.get(key);
    if (jobId === undefined) return undefined;
    return this.jobs.get(jobId);
  }

  private tryJobLogDir(jobId: string): string | undefined {
    const root = resolve(this.ledgerDir, 'logs');
    const dir = resolve(root, jobId);
    const rel = relative(root, dir);
    if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return undefined;
    return dir;
  }

  private jobLogDir(jobId: string): string {
    const dir = this.tryJobLogDir(jobId);
    if (dir === undefined) throw new SadockError('INVALID_ARGUMENT', 'Job id is not a safe log directory name');
    return dir;
  }

  private walPath(): string {
    return join(this.ledgerDir, 'events.jsonl');
  }

  private snapshotPath(): string {
    return join(this.ledgerDir, 'snapshot.json');
  }

  private reset(): void {
    this.jobs.clear();
    this.idempotencyIndex.clear();
    this.sessionIndex.clear();
    this.batches.clear();
    this.logCache.clear();
    this.lastSeq = 0;
  }

  private assertReady(): void {
    if (!this.ready) throw new SadockError('INTERNAL_ERROR', 'Ledger store is not initialized');
  }

  private exclusive<T>(op: () => Promise<T>): Promise<T> {
    const run = this.gate.then(op, op);
    this.gate = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}
