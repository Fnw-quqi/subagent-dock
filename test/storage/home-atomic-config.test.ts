import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import {
  SadockError,
  type ProcessFingerprint,
} from '../../src/shared/index.js';
import {
  acquireExclusiveLock,
  atomicWriteFile,
  captureProcessFingerprint,
  ensureHomeDirs,
  isProcessFingerprintAlive,
  resolveHomePaths,
  YamlConfigStore,
  type ProcessInspector,
} from '../../src/storage/index.js';

async function makeTempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'sadock-storage-home-'));
}

function expectSadockError(code: SadockError['code'], statusCode: number) {
  return (error: unknown): boolean =>
    error instanceof SadockError && error.code === code && error.statusCode === statusCode;
}

describe('storage home, atomic files, locks, and config', () => {
  const tempDirs: string[] = [];

  after(async () => {
    await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
  });

  it('isolates SADOCK_HOME paths and rejects host-private .openclaw storage', async () => {
    const root = await makeTempDir();
    tempDirs.push(root);
    const homeA = join(root, 'isolated-a');
    const homeB = join(root, 'isolated-b');
    const pathsA = resolveHomePaths(undefined, { SADOCK_HOME: homeA });
    const pathsB = resolveHomePaths(undefined, { SADOCK_HOME: homeB });

    assert.equal(pathsA.homeDir, homeA);
    assert.equal(pathsA.configPath, join(homeA, 'config.yaml'));
    assert.equal(pathsA.ledgerDir, join(homeA, 'ledger'));
    assert.notEqual(pathsA.homeDir, pathsB.homeDir);
    await ensureHomeDirs(pathsA);
    assert.equal((await stat(pathsA.ledgerDir)).isDirectory(), true);
    assert.equal((await stat(pathsA.backupsDir)).isDirectory(), true);
    await assert.rejects(
      ensureHomeDirs(resolveHomePaths(join(root, '.openclaw'))),
      expectSadockError('INVALID_ARGUMENT', 400),
    );
  });

  it('clears the probe model on null and preserves sibling settings across reloads', async () => {
    const root = await makeTempDir();
    tempDirs.push(root);
    const store = new YamlConfigStore(resolveHomePaths(root));
    const initial = await store.load();
    const saved = await store.saveUiPatch(initial.config_version, { codex: { probe_model: 'relay/model-a' } });
    const updated = await store.saveUiPatch(saved.config.config_version, { codex: { default_mode: 'app-server' } });
    assert.equal((await store.load()).codex.probe_model, 'relay/model-a');
    await store.saveUiPatch(updated.config.config_version, { codex: { probe_model: null } });
    assert.deepEqual((await store.load()).codex, { default_mode: 'app-server' });
    assert.doesNotMatch(await readFile(store.configPath, 'utf8'), /probe_model/);
  });

  it('writes secret files with 0o600 permissions', async () => {
    const root = await makeTempDir();
    tempDirs.push(root);
    const secretPath = join(root, 'daemon.token');

    await atomicWriteFile(secretPath, 'memory-only-secret', { secret: true });

    assert.equal(await readFile(secretPath, 'utf8'), 'memory-only-secret');
    if (process.platform !== 'win32') {
      assert.equal((await stat(secretPath)).mode & 0o777, 0o600);
    }
  });

  it('serializes concurrent lock acquisition to one winner and rejects a live owner', async () => {
    const root = await makeTempDir();
    tempDirs.push(root);
    const lockPath = join(root, 'daemon.lock');
    const payload = { pid: process.pid, started_at: new Date().toISOString() };
    const results = await Promise.allSettled(
      Array.from({ length: 8 }, () => acquireExclusiveLock(lockPath, payload)),
    );
    const winners = results.filter(
      (result): result is PromiseFulfilledResult<Awaited<ReturnType<typeof acquireExclusiveLock>>> =>
        result.status === 'fulfilled',
    );
    const losers = results.filter((result) => result.status === 'rejected');
    assert.equal(winners.length, 1);
    assert.equal(losers.length, 7);
    for (const result of losers) {
      if (result.status === 'rejected') {
        assert.ok(result.reason instanceof SadockError);
        assert.equal(result.reason.code, 'SESSION_BUSY');
      }
    }
    const winner = winners[0];
    assert.ok(winner);
    await winner.value.release();

    const liveLockPath = join(root, 'live.lock');
    const fingerprint: ProcessFingerprint = {
      pid: process.pid,
      process_start_time: 'live-start',
      boot_id: 'live-boot',
    };
    const owner = await acquireExclusiveLock(liveLockPath, {
      pid: process.pid,
      fingerprint,
      started_at: new Date().toISOString(),
    });
    await assert.rejects(
      acquireExclusiveLock(
        liveLockPath,
        { pid: process.pid, started_at: new Date().toISOString() },
        async () => true,
      ),
      expectSadockError('SESSION_BUSY', 409),
    );
    await owner.release();
  });

  it('recovers a dead fingerprint lock without stealing an active lock', async () => {
    const root = await makeTempDir();
    tempDirs.push(root);
    const lockPath = join(root, 'stale.lock');
    const stalePayload = {
      pid: 71,
      fingerprint: { pid: 71, process_start_time: 'old-start', boot_id: 'old-boot' },
      started_at: new Date().toISOString(),
    };
    await writeFile(lockPath, JSON.stringify(stalePayload), { mode: 0o600 });

    const recovered = await acquireExclusiveLock(
      lockPath,
      { pid: process.pid, started_at: new Date().toISOString() },
      async (fingerprint) => {
        assert.deepEqual(fingerprint, stalePayload.fingerprint);
        return false;
      },
    );
    assert.equal(JSON.parse(await readFile(lockPath, 'utf8')).pid, process.pid);
    await recovered.release();
  });

  it('treats changed process start time or boot id as PID reuse', async () => {
    const fingerprint: ProcessFingerprint = {
      pid: 43210,
      process_start_time: 'start-1',
      boot_id: 'boot-1',
    };
    const matchingInspector: ProcessInspector = {
      async getProcessStartTime() { return 'start-1'; },
      async getBootId() { return 'boot-1'; },
      async isProcessRunning() { return true; },
    };
    assert.equal(await isProcessFingerprintAlive(fingerprint, matchingInspector), true);
    assert.deepEqual(await captureProcessFingerprint(43210, matchingInspector), fingerprint);

    const reusedPidInspector: ProcessInspector = {
      ...matchingInspector,
      async getProcessStartTime() { return 'start-2'; },
    };
    assert.equal(await isProcessFingerprintAlive(fingerprint, reusedPidInspector), false);

    const rebootedInspector: ProcessInspector = {
      ...matchingInspector,
      async getBootId() { return 'boot-2'; },
    };
    assert.equal(await isProcessFingerprintAlive(fingerprint, rebootedInspector), false);
  });

  it('initializes defaults, enforces optimistic config versions, backs up, and keeps binaries CLI-only', async () => {
    const root = await makeTempDir();
    tempDirs.push(root);
    const store = new YamlConfigStore(resolveHomePaths(join(root, 'home')));

    const initial = await store.load();
    assert.equal(initial.config_version, 1);
    assert.equal(initial.language, 'zh-CN');
    assert.equal(initial.global_max_concurrent, 12);
    assert.deepEqual(initial.engines_bin, {});

    const saved = await store.saveUiPatch(1, { language: 'en' });
    assert.equal(saved.config.config_version, 2);
    assert.equal(saved.config.language, 'en');
    const backupText = await readFile(saved.backupPath, 'utf8');
    assert.match(backupText, /config_version: 1/);
    assert.equal((await stat(saved.backupPath)).isFile(), true);

    await assert.rejects(
      store.saveUiPatch(1, { language: 'zh-CN' }),
      expectSadockError('CONFIG_VERSION_CONFLICT', 409),
    );
    await assert.rejects(
      store.saveUiPatch(2, { engines_bin: { codex: join(root, 'unsafe-codex') } }),
      expectSadockError('FORBIDDEN_UI_BINARY_EDIT', 403),
    );
    assert.equal((await store.load()).config_version, 2);

    const cliConfig = await store.setEngineBin('codex', join(root, 'bin', 'codex'));
    assert.equal(cliConfig.config_version, 3);
    assert.equal(cliConfig.engines_bin.codex, join(root, 'bin', 'codex'));
    const view = store.toUiView(cliConfig, []);
    assert.equal('engines_bin' in view.config, false);
    assert.equal(view.config.config_version, 3);
    assert.deepEqual(view.engines, []);
  });
});
