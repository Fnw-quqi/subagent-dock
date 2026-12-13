import { mkdir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  BACKUPS_DIRNAME,
  CONFIG_FILENAME,
  DAEMON_LOCK_FILENAME,
  DAEMON_STATE_FILENAME,
  DAEMON_TOKEN_FILENAME,
  DEFAULT_HOME_DIRNAME,
  ENV_SADOCK_HOME,
  LEDGER_DIRNAME,
} from '../shared/constants.js';
import { SadockError } from '../shared/errors.js';
import { HomePathsSchema } from '../shared/schemas/common.js';
import type { HomePaths } from '../shared/types.js';

export function resolveHomePaths(
  overrideHomeDir?: string,
  env: NodeJS.ProcessEnv = process.env,
): HomePaths {
  const homeDir = resolve(overrideHomeDir || env[ENV_SADOCK_HOME] || join(homedir(), DEFAULT_HOME_DIRNAME));
  return HomePathsSchema.parse({
    homeDir,
    configPath: join(homeDir, CONFIG_FILENAME),
    daemonStatePath: join(homeDir, DAEMON_STATE_FILENAME),
    daemonLockPath: join(homeDir, DAEMON_LOCK_FILENAME),
    daemonTokenPath: join(homeDir, DAEMON_TOKEN_FILENAME),
    ledgerDir: join(homeDir, LEDGER_DIRNAME),
    backupsDir: join(homeDir, BACKUPS_DIRNAME),
  });
}

function assertIsolated(path: string): void {
  if (!isAbsolute(path) || path.split(sep).some((part) => part.toLowerCase() === '.openclaw')) {
    throw new SadockError('INVALID_ARGUMENT', 'Expected an isolated sadock home directory.');
  }
}

async function ensureDirectory(dir: string): Promise<void> {
  // Check the existing prefix before recursive mkdir follows a directory alias.
  let prefix = dir;
  for (;;) {
    try {
      assertIsolated(await realpath(prefix));
      break;
    } catch (error) {
      const parent = resolve(prefix, '..');
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === prefix) throw error;
      prefix = parent;
    }
  }
  await mkdir(dir, { recursive: true, mode: 0o700 });
}

export async function ensureHomeDirs(paths: HomePaths): Promise<HomePaths> {
  const home = HomePathsSchema.parse(paths);
  for (const path of Object.values(home)) {
    assertIsolated(path);
    const child = relative(home.homeDir, path);
    if (isAbsolute(child) || child === '..' || child.startsWith(`..${sep}`)) {
      throw new SadockError('INVALID_ARGUMENT', 'Storage paths must stay inside the sadock home.');
    }
  }
  await ensureDirectory(home.homeDir);
  await Promise.all([ensureDirectory(home.ledgerDir), ensureDirectory(home.backupsDir)]);
  return home;
}
