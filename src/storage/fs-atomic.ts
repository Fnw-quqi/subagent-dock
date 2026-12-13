import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { open, readFile, rename, rm, stat, unlink, type FileHandle } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { SadockError } from '../shared/errors.js';
import { ProcessFingerprintSchema, PositiveIntSchema, TimestampSchema } from '../shared/schemas/common.js';
import type { ProcessFingerprint } from '../shared/types.js';
import { isProcessFingerprintAlive } from './process-fingerprint.js';

const execFileAsync = promisify(execFile);
const LOCK_RETRIES = 5;

async function setCurrentUserAcl(path: string): Promise<void> {
  const { stdout } = await execFileAsync('whoami.exe', ['/user', '/fo', 'csv', '/nh'], {
    timeout: 5_000,
    windowsHide: true,
  });
  const sid = /"[^"]+","(S-1-[^"]+)"/i.exec(stdout)?.[1];
  if (!sid) throw new Error('Could not determine the current Windows user SID.');
  await execFileAsync('icacls.exe', [path, '/inheritance:r', '/grant:r', `*${sid}:(F)`], {
    timeout: 5_000,
    windowsHide: true,
  });
}

function nonce(): string {
  return randomBytes(12).toString('hex');
}

async function renameWithRetry(source: string, target: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(source, target);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (process.platform !== 'win32' || !['EPERM', 'EBUSY'].includes(code ?? '') || attempt >= LOCK_RETRIES) {
        throw error;
      }
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 15 * (attempt + 1)));
    }
  }
}

export async function atomicWriteFile(
  targetPath: string,
  content: string | Uint8Array,
  options: { mode?: number; secret?: boolean } = {},
): Promise<void> {
  const temporaryPath = join(dirname(targetPath), `.tmp-${process.pid}-${nonce()}`);
  const secret = options.secret ?? false;
  const mode = secret ? 0o600 : (options.mode ?? 0o666);
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(temporaryPath, 'wx', mode);
    if (secret && process.platform !== 'win32') await handle.chmod(0o600);
    if (secret && process.platform === 'win32') await setCurrentUserAcl(temporaryPath);
    await handle.writeFile(content);
    await handle.sync();
    await handle.close();
    handle = undefined;
    await renameWithRetry(temporaryPath, targetPath);
  } catch (error) {
    if (handle) await handle.close().catch(() => undefined);
    await rm(temporaryPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

export interface ExclusiveLockHandle {
  readonly lockPath: string;
  release(): Promise<void>;
}

export type LockPayload = {
  pid: number;
  fingerprint?: ProcessFingerprint;
  started_at: string;
};

function parseLockPayload(raw: string): LockPayload | undefined {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) return undefined;
    const record = parsed as Record<string, unknown>;
    if (!PositiveIntSchema.safeParse(record.pid).success || !TimestampSchema.safeParse(record.started_at).success) {
      return undefined;
    }
    if (record.fingerprint !== undefined && !ProcessFingerprintSchema.safeParse(record.fingerprint).success) {
      return undefined;
    }
    return record as LockPayload;
  } catch {
    return undefined;
  }
}

async function createLock(lockPath: string, content: string): Promise<ExclusiveLockHandle> {
  const handle = await open(lockPath, 'wx', 0o600);
  try {
    if (process.platform === 'win32') await setCurrentUserAcl(lockPath);
    else await handle.chmod(0o600);
    await handle.writeFile(content, 'utf8');
    await handle.sync();
  } catch (error) {
    await handle.close().catch(() => undefined);
    await unlink(lockPath).catch(() => undefined);
    throw error;
  }
  await handle.close();

  let released = false;
  return {
    lockPath,
    async release() {
      if (released) return;
      released = true;
      try {
        const current = await readFile(lockPath, 'utf8');
        if (current === content) await unlink(lockPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    },
  };
}

async function removeDeadLock(lockPath: string, isAlive: (fp: ProcessFingerprint) => Promise<boolean>): Promise<boolean> {
  const reaperPath = `${lockPath}.reaper`;
  let reaper: FileHandle | undefined;
  try {
    reaper = await open(reaperPath, 'wx', 0o600);
    await reaper.writeFile(`${process.pid}:${nonce()}`, 'utf8');
    await reaper.sync();
  } catch (error) {
    if (reaper) await reaper.close().catch(() => undefined);
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }

  try {
    const before = await stat(lockPath);
    const raw = await readFile(lockPath, 'utf8');
    const payload = parseLockPayload(raw);
    if (!payload?.fingerprint || await isAlive(payload.fingerprint)) return false;
    const after = await stat(lockPath);
    if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size || before.mtimeMs !== after.mtimeMs) {
      return false;
    }
    const current = await readFile(lockPath, 'utf8');
    if (current !== raw) return false;
    await unlink(lockPath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
    throw error;
  } finally {
    await reaper.close().catch(() => undefined);
    await rm(reaperPath, { force: true }).catch(() => undefined);
  }
}

export async function acquireExclusiveLock(
  lockPath: string,
  payload: LockPayload,
  isAlive?: (fingerprint: ProcessFingerprint) => Promise<boolean>,
): Promise<ExclusiveLockHandle> {
  const normalized: LockPayload = {
    pid: PositiveIntSchema.parse(payload.pid),
    started_at: TimestampSchema.parse(payload.started_at),
    ...(payload.fingerprint === undefined ? {} : { fingerprint: ProcessFingerprintSchema.parse(payload.fingerprint) }),
  };
  const content = JSON.stringify(normalized);
  try {
    return await createLock(lockPath, content);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }

  const probe = isAlive ?? isProcessFingerprintAlive;
  const removed = await removeDeadLock(lockPath, probe);
  if (removed) {
    try {
      return await createLock(lockPath, content);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  throw new SadockError('SESSION_BUSY', 'Another sadock daemon session already holds the exclusive lock.');
}
