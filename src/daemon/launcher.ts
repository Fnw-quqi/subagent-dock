import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DaemonInfoSchema, SadockError, VERSION, type DaemonInfo, type HomePaths } from '../shared/index.js';
import {
  acquireExclusiveLock,
  captureProcessFingerprint,
  ensureHomeDirs,
  resolveHomePaths,
} from '../storage/index.js';
import type { EnsureDaemonOptions, IDaemonRpcClient } from './contracts.js';
import { HttpDaemonClient, ResilientDaemonClient } from './client.js';

const sleep = (ms: number): Promise<void> => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

export async function probeRunningDaemon(
  homePaths: HomePaths,
  options?: { fetchImpl?: typeof fetch | undefined },
): Promise<{ client: HttpDaemonClient; info: DaemonInfo; token: string } | undefined> {
  try {
    const [stateContent, tokenContent] = await Promise.all([
      readFile(homePaths.daemonStatePath, 'utf8'),
      readFile(homePaths.daemonTokenPath, 'utf8'),
    ]);
    const state: unknown = JSON.parse(stateContent);
    const parsedInfo = DaemonInfoSchema.safeParse(state);
    const token = tokenContent.trim();
    if (!parsedInfo.success || token.length === 0) return undefined;

    const info = parsedInfo.data;
    const client = new HttpDaemonClient({
      baseUrl: info.base_url,
      token,
      info,
      ...(options?.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
    });
    const health = await client.checkHealth();
    if (health.ok !== true || health.version !== VERSION) return undefined;
    await client.appGetConfig();
    return { client, info, token };
  } catch {
    return undefined;
  }
}

async function spawnDaemon(options: EnsureDaemonOptions, homePaths: HomePaths): Promise<void> {
  if (options.spawnDaemonProcess !== undefined) {
    await options.spawnDaemonProcess({
      homePaths,
      ...(options.preferredPort !== undefined ? { preferredPort: options.preferredPort } : {}),
      ...(options.idleShutdownMs !== undefined ? { idleShutdownMs: options.idleShutdownMs } : {}),
    });
    return;
  }

  const cliEntryPath = options.cliEntryPath
    ?? resolve(dirname(fileURLToPath(import.meta.url)), '../cli.js');
  const args = [
    cliEntryPath,
    '__daemon',
    '--home',
    homePaths.homeDir,
    ...(options.preferredPort ? ['--port', String(options.preferredPort)] : []),
    ...(options.idleShutdownMs ? ['--idle-ms', String(options.idleShutdownMs)] : []),
  ];
  await new Promise<void>((resolveSpawn, rejectSpawn) => {
    const child = spawn(process.execPath, args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.once('error', rejectSpawn);
    child.once('spawn', () => {
      child.unref();
      resolveSpawn();
    });
  });
}

async function waitForDaemon(
  homePaths: HomePaths,
  timeoutMs: number,
  fetchImpl: typeof fetch | undefined,
): Promise<{ client: HttpDaemonClient; info: DaemonInfo; token: string } | undefined> {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  let delayMs = 20;
  while (true) {
    const daemon = await probeRunningDaemon(homePaths, fetchImpl === undefined ? undefined : { fetchImpl });
    if (daemon !== undefined) return daemon;
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) return undefined;
    await sleep(Math.min(delayMs, remainingMs));
    delayMs = Math.min(200, delayMs * 2);
  }
}

async function ensureRawDaemonClient(settings: EnsureDaemonOptions): Promise<HttpDaemonClient> {
  const resolved = resolveHomePaths(settings.homeDir);
  const homePaths = settings.homePaths ?? resolved;
  await ensureHomeDirs(homePaths);

  let daemon = await probeRunningDaemon(
    homePaths,
    settings.fetchImpl === undefined ? undefined : { fetchImpl: settings.fetchImpl },
  );
  if (daemon === undefined) {
    let lock: Awaited<ReturnType<typeof acquireExclusiveLock>> | undefined;
    try {
      const fingerprint = await captureProcessFingerprint(process.pid);
      lock = await acquireExclusiveLock(
        join(homePaths.homeDir, 'daemon-spawn.lock'),
        {
          pid: process.pid,
          started_at: new Date().toISOString(),
          ...(fingerprint !== undefined ? { fingerprint } : {}),
        },
        settings.isProcessAlive,
      );
    } catch (error) {
      if (!(error instanceof SadockError) || error.code !== 'SESSION_BUSY') throw error;
    }

    if (lock !== undefined) {
      try {
        daemon = await probeRunningDaemon(
          homePaths,
          settings.fetchImpl === undefined ? undefined : { fetchImpl: settings.fetchImpl },
        );
        if (daemon === undefined) {
          await spawnDaemon(settings, homePaths);
          daemon = await waitForDaemon(
            homePaths,
            settings.spawnTimeoutMs ?? 10_000,
            settings.fetchImpl,
          );
        }
      } finally {
        await lock.release();
      }
    } else {
      daemon = await waitForDaemon(
        homePaths,
        settings.spawnTimeoutMs ?? 10_000,
        settings.fetchImpl,
      );
    }
  }

  if (daemon === undefined) {
    throw new SadockError('DAEMON_UNAVAILABLE', 'Timed out waiting for the local daemon to become ready');
  }
  return daemon.client;
}

export async function ensureDaemonRunning(options?: EnsureDaemonOptions): Promise<IDaemonRpcClient> {
  const settings: EnsureDaemonOptions = options ?? {};
  const initialClient = await ensureRawDaemonClient(settings);
  return new ResilientDaemonClient({
    initialClient,
    reconnect: () => ensureRawDaemonClient(settings),
  });
}
