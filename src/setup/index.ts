import { randomBytes } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import {
  chmod,
  lstat,
  mkdir,
  readFile,
  readlink,
  rm,
  rmdir,
  stat,
  symlink,
  unlink,
} from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BACKUPS_DIRNAME,
  DEFAULT_HOME_DIRNAME,
  ENV_SADOCK_HOME,
  VERSION,
  createSadockError,
} from '../shared/index.js';
import { atomicWriteFile } from '../storage/fs-atomic.js';
import { agyInstaller } from './agy-installer.js';
import { codexInstaller } from './codex-installer.js';
import {
  SETUP_TARGET_HOSTS,
  type BackupManifest,
  type BackupRecordEntry,
  type FileActionKind,
  type FilePlanAction,
  type HostPathsConfig,
  type HostSetupInstaller,
  type SetupRunOptions,
  type SetupRunResult,
  type SetupTargetHost,
  type UninstallRunOptions,
} from './contracts.js';
import { dshInstaller } from './dsh-installer.js';

export * from './contracts.js';
export * from './skill-sync.js';
export * from './agy-installer.js';
export * from './codex-installer.js';
export * from './dsh-installer.js';
export * from '../dsh-plugin/index.js';

export const ENV_AGY_CONFIG_DIR = 'AGY_CONFIG_DIR';
export const ENV_CODEX_HOME = 'CODEX_HOME';
export const ENV_DSH_HOME = 'DSH_HOME';

const HOST_INSTALLERS: Readonly<Record<SetupTargetHost, HostSetupInstaller>> = {
  agy: agyInstaller,
  codex: codexInstaller,
  dsh: dshInstaller,
};

const VALID_SETUP_HOSTS: ReadonlySet<string> = new Set<string>(SETUP_TARGET_HOSTS);

function nonEmpty(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function toAbsolutePath(rawPath: string): string {
  if (/^[A-Za-z]:[\\/]/.test(rawPath) || rawPath.startsWith('\\\\')) {
    return process.platform === 'win32' ? resolve(rawPath) : rawPath;
  }
  return resolve(rawPath);
}

function tryRealpath(targetPath: string): string {
  try {
    return realpathSync(targetPath);
  } catch {
    return targetPath;
  }
}

function resolvePackageRoot(): string {
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  let cursor = moduleDir;
  for (let depth = 0; depth < 6; depth += 1) {
    if (existsSync(join(cursor, 'package.json'))) {
      return tryRealpath(cursor);
    }
    const parent = dirname(cursor);
    if (parent === cursor) {
      break;
    }
    cursor = parent;
  }
  return tryRealpath(resolve(moduleDir, '..', '..'));
}

function resolveDefaultNodeExecPath(): string {
  try {
    return realpathSync(process.execPath);
  } catch {
    return resolve(process.execPath);
  }
}

export function resolveHostPathsConfig(
  overrides?: Partial<HostPathsConfig>,
  env: NodeJS.ProcessEnv = process.env,
): HostPathsConfig {
  const rawOsHome = nonEmpty(env.HOME) ?? nonEmpty(env.USERPROFILE) ?? homedir();
  const osHome = toAbsolutePath(rawOsHome);
  const pkgRoot = resolvePackageRoot();

  const agyConfigDir = toAbsolutePath(
    nonEmpty(overrides?.agyConfigDir) ??
      nonEmpty(env[ENV_AGY_CONFIG_DIR]) ??
      join(osHome, '.gemini', 'config'),
  );
  const codexHomeDir = toAbsolutePath(
    nonEmpty(overrides?.codexHomeDir) ??
      nonEmpty(env[ENV_CODEX_HOME]) ??
      join(osHome, '.codex'),
  );
  const dshHomeDir = toAbsolutePath(
    nonEmpty(overrides?.dshHomeDir) ??
      nonEmpty(env[ENV_DSH_HOME]) ??
      join(osHome, '.dsh'),
  );
  const sadockHomeDir = toAbsolutePath(
    nonEmpty(overrides?.sadockHomeDir) ??
      nonEmpty(env[ENV_SADOCK_HOME]) ??
      join(osHome, DEFAULT_HOME_DIRNAME),
  );

  const overrideNode = nonEmpty(overrides?.nodeExecPath);
  const nodeExecPath =
    overrideNode !== undefined ? toAbsolutePath(overrideNode) : resolveDefaultNodeExecPath();

  const overrideCli = nonEmpty(overrides?.cliEntryPath);
  const cliEntryPath =
    overrideCli !== undefined
      ? toAbsolutePath(overrideCli)
      : tryRealpath(join(pkgRoot, 'dist', 'cli.js'));

  const overrideSkill = nonEmpty(overrides?.skillSourcePath);
  const skillSourcePath =
    overrideSkill !== undefined
      ? toAbsolutePath(overrideSkill)
      : tryRealpath(join(pkgRoot, 'skills', 'subagent-dock', 'SKILL.md'));

  const version = nonEmpty(overrides?.version) ?? VERSION;

  return {
    agyConfigDir,
    codexHomeDir,
    dshHomeDir,
    sadockHomeDir,
    nodeExecPath,
    cliEntryPath,
    skillSourcePath,
    version,
  };
}

function normalizeTargetHosts(
  hosts: readonly SetupTargetHost[] | undefined,
): SetupTargetHost[] {
  const source = hosts ?? SETUP_TARGET_HOSTS;
  const seen = new Set<SetupTargetHost>();
  const normalized: SetupTargetHost[] = [];

  for (const host of source) {
    if (!VALID_SETUP_HOSTS.has(host)) {
      throw createSadockError(
        'INVALID_ARGUMENT',
        `Unsupported setup target host "${String(host)}"; expected one of: ${SETUP_TARGET_HOSTS.join(', ')}.`,
      );
    }
    if (!seen.has(host)) {
      seen.add(host);
      normalized.push(host);
    }
  }
  return normalized;
}

interface InternalRollbackEntry {
  readonly record: BackupRecordEntry;
  readonly symlinkTarget?: string | undefined;
  readonly existingAncestorDir: string;
}

async function pathExistsViaLstat(targetPath: string): Promise<boolean> {
  try {
    await lstat(targetPath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return false;
    }
    throw error;
  }
}

async function findExistingAncestorDir(targetPath: string): Promise<string> {
  let cursor = resolve(dirname(targetPath));
  for (;;) {
    if (await pathExistsViaLstat(cursor)) {
      return cursor;
    }
    const parent = dirname(cursor);
    if (parent === cursor) {
      return cursor;
    }
    cursor = parent;
  }
}

function formatCompactIsoTimestamp(date: Date): string {
  return date.toISOString().replace(/[-:.]/g, '');
}

function sanitizeBackupBasename(rawPath: string): string {
  const base = basename(rawPath).replace(/[^A-Za-z0-9._-]/g, '_');
  return base.length > 0 ? base : 'target';
}

async function createBackupSnapshot(
  operation: 'setup' | 'uninstall',
  hosts: readonly SetupTargetHost[],
  sadockHomeDir: string,
  mutatingActions: readonly FilePlanAction[],
): Promise<{
  readonly backupDir: string;
  readonly rollbackByPath: ReadonlyMap<string, InternalRollbackEntry>;
}> {
  const now = new Date();
  const suffix = randomBytes(4).toString('hex');
  const folderName = `${operation}-${formatCompactIsoTimestamp(now)}-${suffix}`;
  const backupDir = join(sadockHomeDir, BACKUPS_DIRNAME, folderName);

  await mkdir(backupDir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    await chmod(backupDir, 0o700);
  }

  const entries: BackupRecordEntry[] = [];
  const rollbackByPath = new Map<string, InternalRollbackEntry>();

  let index = 0;
  for (const action of mutatingActions) {
    const targetKey = resolve(action.path);
    if (rollbackByPath.has(targetKey)) {
      continue;
    }

    const existingAncestorDir = await findExistingAncestorDir(action.path);
    let linkStats: Awaited<ReturnType<typeof lstat>> | undefined;
    try {
      linkStats = await lstat(action.path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
    }

    if (linkStats === undefined) {
      const record: BackupRecordEntry = {
        originalPath: action.path,
        existed: false,
      };
      entries.push(record);
      rollbackByPath.set(targetKey, {
        record,
        existingAncestorDir,
      });
      index += 1;
      continue;
    }

    if (linkStats.isSymbolicLink()) {
      const symlinkTarget = await readlink(action.path);
      let backupFile: string | undefined;
      let mode: number | undefined;
      try {
        const targetStats = await stat(action.path);
        if (targetStats.isFile()) {
          const bytes = await readFile(action.path);
          mode = targetStats.mode & 0o777;
          backupFile = join(
            backupDir,
            `${String(index).padStart(2, '0')}-${action.host}-${sanitizeBackupBasename(action.path)}.bak`,
          );
          await atomicWriteFile(backupFile, bytes, { mode: 0o600, secret: true });
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw error;
        }
      }

      const record: BackupRecordEntry = {
        originalPath: action.path,
        existed: true,
        ...(backupFile !== undefined ? { backupFile } : {}),
        ...(mode !== undefined ? { mode } : {}),
      };
      entries.push(record);
      rollbackByPath.set(targetKey, {
        record,
        symlinkTarget,
        existingAncestorDir,
      });
      index += 1;
      continue;
    }

    const bytes = await readFile(action.path);
    const mode = Number(linkStats.mode) & 0o777;
    const backupFile = join(
      backupDir,
      `${String(index).padStart(2, '0')}-${action.host}-${sanitizeBackupBasename(action.path)}.bak`,
    );
    await atomicWriteFile(backupFile, bytes, { mode: 0o600, secret: true });

    const record: BackupRecordEntry = {
      originalPath: action.path,
      existed: true,
      backupFile,
      mode,
    };
    entries.push(record);
    rollbackByPath.set(targetKey, {
      record,
      existingAncestorDir,
    });
    index += 1;
  }

  const manifest: BackupManifest = {
    operation,
    createdAt: now.toISOString(),
    hosts,
    backupDir,
    entries,
  };

  const manifestPath = join(backupDir, 'manifest.json');
  await atomicWriteFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, {
    mode: 0o600,
    secret: true,
  });
  if (process.platform !== 'win32') {
    await chmod(manifestPath, 0o600);
  }

  return { backupDir, rollbackByPath };
}

function isSubpathOrEqual(parentDir: string, candidateDir: string): boolean {
  const normalizedParent = resolve(parentDir);
  const normalizedCandidate = resolve(candidateDir);
  if (normalizedParent === normalizedCandidate) {
    return true;
  }
  const rel = relative(normalizedParent, normalizedCandidate);
  return rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel);
}

function collectManagedDirChain(
  startDir: string,
  stopDirs: readonly string[],
): string[] {
  const resolvedStart = resolve(startDir);
  const matchingStops = stopDirs
    .map((dir) => resolve(dir))
    .filter((stopDir) => isSubpathOrEqual(stopDir, resolvedStart));

  if (matchingStops.length === 0) {
    return [];
  }

  matchingStops.sort((left, right) => left.length - right.length);
  const shallowestStop = matchingStops[0]!;

  const chain: string[] = [];
  let cursor = resolvedStart;
  for (;;) {
    chain.push(cursor);
    if (cursor === shallowestStop) {
      break;
    }
    const parent = dirname(cursor);
    if (parent === cursor) {
      break;
    }
    cursor = parent;
  }
  return chain;
}

async function tryRemoveEmptyDirectories(dirs: readonly string[]): Promise<void> {
  const unique = [...new Set(dirs.map((dir) => resolve(dir)))];
  unique.sort((left, right) => right.length - left.length);

  for (const dir of unique) {
    try {
      await rmdir(dir);
    } catch {
      // Ignore ENOENT / ENOTEMPTY / EEXIST / EPERM / EBUSY on non-empty or missing dirs.
    }
  }
}

async function rollbackTouchedFiles(
  touchedKeys: readonly string[],
  rollbackByPath: ReadonlyMap<string, InternalRollbackEntry>,
): Promise<string[]> {
  const failures: string[] = [];
  for (let i = touchedKeys.length - 1; i >= 0; i -= 1) {
    const key = touchedKeys[i]!;
    const entry = rollbackByPath.get(key);
    if (entry === undefined) {
      continue;
    }

    const { record, symlinkTarget, existingAncestorDir } = entry;

    try {
      const currentStat = await lstat(record.originalPath).catch(() => undefined);
      if (currentStat?.isSymbolicLink()) {
        await unlink(record.originalPath).catch(() => undefined);
      }

      if (!record.existed) {
        await rm(record.originalPath, { force: true }).catch(() => undefined);
        let cursor = resolve(dirname(record.originalPath));
        while (cursor !== existingAncestorDir && isSubpathOrEqual(existingAncestorDir, cursor)) {
          await rmdir(cursor).catch(() => undefined);
          const parent = dirname(cursor);
          if (parent === cursor) {
            break;
          }
          cursor = parent;
        }
        continue;
      }

      await mkdir(dirname(record.originalPath), { recursive: true });

      if (symlinkTarget !== undefined) {
        await rm(record.originalPath, { force: true }).catch(() => undefined);
        await symlink(symlinkTarget, record.originalPath);
        continue;
      }

      if (record.backupFile !== undefined) {
        const backupBytes = await readFile(record.backupFile);
        await atomicWriteFile(
          record.originalPath,
          backupBytes,
          record.mode !== undefined ? { mode: record.mode } : {},
        );
        if (record.mode !== undefined && process.platform !== 'win32') {
          await chmod(record.originalPath, record.mode);
        }
      }
    } catch (rollbackErr) {
      // Record per-entry failure while still attempting remaining touched paths.
      const detail = rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr);
      failures.push(`${record.originalPath}: ${detail}`);
    }
  }
  return failures;
}

async function applyMutatingActions(
  mutatingActions: readonly FilePlanAction[],
  rollbackByPath: ReadonlyMap<string, InternalRollbackEntry>,
): Promise<void> {
  const touchedKeys: string[] = [];
  const touchedSet = new Set<string>();
  const allStopDirs: string[] = [];

  for (const action of mutatingActions) {
    if (action.kind === 'remove' && action.removeDirIfEmpty !== undefined) {
      allStopDirs.push(action.removeDirIfEmpty);
    }
  }

  try {
    for (const action of mutatingActions) {
      if (action.kind === 'noop') {
        continue;
      }

      const targetKey = resolve(action.path);
      if (!touchedSet.has(targetKey)) {
        touchedSet.add(targetKey);
        touchedKeys.push(targetKey);
      }

      if (action.kind === 'create' || action.kind === 'update') {
        if (action.nextContent === undefined) {
          throw createSadockError(
            'INTERNAL_ERROR',
            `Setup action "${action.kind}" for "${action.path}" is missing nextContent.`,
          );
        }

        await mkdir(dirname(action.path), { recursive: true });

        let existingStat: Awaited<ReturnType<typeof lstat>> | undefined;
        try {
          existingStat = await lstat(action.path);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
            throw error;
          }
        }

        if (existingStat?.isSymbolicLink()) {
          await unlink(action.path);
        }

        await atomicWriteFile(
          action.path,
          action.nextContent,
          action.preserveMode !== undefined ? { mode: action.preserveMode } : {},
        );

        if (action.preserveMode !== undefined && process.platform !== 'win32') {
          await chmod(action.path, action.preserveMode);
        }

        const verifiedStat = await lstat(action.path);
        if (verifiedStat.isSymbolicLink() !== false) {
          throw createSadockError(
            'INTERNAL_ERROR',
            `Zero-symlink verification failed after writing "${action.path}".`,
          );
        }
        continue;
      }

      if (action.kind === 'remove') {
        await rm(action.path, { force: true });
        if (action.removeDirIfEmpty !== undefined) {
          const chain = collectManagedDirChain(dirname(action.path), [
            action.removeDirIfEmpty,
          ]);
          chain.push(resolve(action.removeDirIfEmpty));
          await tryRemoveEmptyDirectories(chain);
        }
      }
    }

    if (allStopDirs.length > 0) {
      const postCleanupCandidates: string[] = [...allStopDirs];
      for (const action of mutatingActions) {
        if (action.kind === 'remove') {
          postCleanupCandidates.push(
            ...collectManagedDirChain(dirname(action.path), allStopDirs),
          );
        }
      }
      await tryRemoveEmptyDirectories(postCleanupCandidates);
    }
  } catch (error) {
    const rollbackFailures = await rollbackTouchedFiles(touchedKeys, rollbackByPath);
    if (rollbackFailures.length > 0) {
      const origMsg = error instanceof Error ? error.message : String(error);
      throw createSadockError(
        'INTERNAL_ERROR',
        `${origMsg} (rollback encountered ${rollbackFailures.length} failure(s): ${rollbackFailures.join('; ')})`,
        {
          cause: error,
          details: { rollback_failures: rollbackFailures },
        },
      );
    }
    throw error;
  }
}

function formatActionTag(kind: FileActionKind): string {
  switch (kind) {
    case 'create':
      return '[新建 / CREATE]';
    case 'update':
      return '[更新 / UPDATE]';
    case 'remove':
      return '[移除 / REMOVE]';
    case 'noop':
      return '[无变更 / NOOP]';
  }
}

function buildSummaryLines(params: {
  readonly operation: 'setup' | 'uninstall';
  readonly dryRun: boolean;
  readonly sync: boolean;
  readonly hosts: readonly SetupTargetHost[];
  readonly paths: HostPathsConfig;
  readonly actions: readonly FilePlanAction[];
  readonly backupDir?: string | undefined;
}): string[] {
  const { operation, dryRun, sync, hosts, paths, actions, backupDir } = params;
  const hostLabel = hosts.length > 0 ? hosts.join(', ') : 'none';
  const lines: string[] = [];

  if (operation === 'setup') {
    if (dryRun) {
      lines.push(
        sync
          ? `[预演模式 / Dry Run] Subagent Dock (v${paths.version}) 技能模板同步预览 / Skill sync preview (${hostLabel})`
          : `[预演模式 / Dry Run] Subagent Dock (v${paths.version}) 宿主接入变更预览 / Host setup preview (${hostLabel})`,
      );
    } else {
      lines.push(
        sync
          ? `Subagent Dock (v${paths.version}) 技能模板同步已完成 / Skill sync completed (${hostLabel})`
          : `Subagent Dock (v${paths.version}) 宿主接入已完成 / Host setup completed (${hostLabel})`,
      );
    }
  } else if (dryRun) {
    lines.push(
      `[预演模式 / Dry Run] Subagent Dock (v${paths.version}) 宿主卸载变更预览 / Host uninstall preview (${hostLabel})`,
    );
  } else {
    lines.push(
      `Subagent Dock (v${paths.version}) 宿主接入已移除 / Host integration removed (${hostLabel})`,
    );
  }

  const counts: Record<FileActionKind, number> = {
    create: 0,
    update: 0,
    remove: 0,
    noop: 0,
  };
  for (const action of actions) {
    counts[action.kind] += 1;
  }
  lines.push(
    `变更统计 / Plan summary: create=${counts.create}, update=${counts.update}, remove=${counts.remove}, noop=${counts.noop}`,
  );

  for (const action of actions) {
    lines.push(`  ${formatActionTag(action.kind)} (${action.host}) ${action.path}`);
    const trimmedPreview = action.previewDiff.trim();
    if (trimmedPreview.length > 0 && (dryRun || action.kind !== 'noop')) {
      for (const diffLine of trimmedPreview.split(/\r?\n/)) {
        lines.push(`    ${diffLine}`);
      }
    }
  }

  if (backupDir !== undefined) {
    lines.push(`备份快照（0600 manifest.json） / Backup snapshot: ${backupDir}`);
  } else if (dryRun) {
    lines.push(
      '预演完成：未写入任何文件或创建目录 / Dry-run complete: zero files written and zero directories created.',
    );
  } else {
    lines.push(
      '所有目标配置均已是最新状态，无需写入或备份 / All target files are already up to date; no disk writes required.',
    );
  }

  if (operation === 'setup') {
    if (hosts.includes('agy')) {
      const agyPluginDir = join(paths.agyConfigDir, 'plugins', 'subagent-dock');
      lines.push(
        `[Antigravity] 插件目录 / Plugin dir: ${agyPluginDir} — 请在插件管理器中确认启用 / Enable in Plugins Manager: [subagent-dock](customization://subagent-dock)`,
      );
    }
    if (hosts.includes('codex')) {
      lines.push(
        sync
          ? '[Codex] 已同步带版本戳的真实 SKILL.md 文件（零软链接） / Synced version-stamped real SKILL.md file (zero symlinks).'
          : '[Codex] 已写入 [mcp_servers.subagent-dock]（tool_timeout_sec = 180）与 SKILL.md，重开 Codex 会话即可生效 / Configured [mcp_servers.subagent-dock] (180s timeout) & SKILL.md; restart Codex session to activate.',
      );
    }
    if (hosts.includes('dsh') && sync) {
      lines.push('[DSH] 同步带版本戳的真实 SKILL.md 文件（零软链接） / Sync version-stamped SKILL.md (zero symlinks).');
    } else if (hosts.includes('dsh')) {
      const profilesFor = (file: string) => ['desktop', 'web'].filter((profile) =>
        actions.some((action) => action.host === 'dsh' && action.path === join(paths.dshHomeDir, 'profiles', profile, file)),
      ).join(', ');
      const uiProfiles = profilesFor('package.json');
      lines.push(
        `[DSH] MCP 挂载 / MCP connector (${profilesFor('cordis.patch.yml')}, 180s, Plugins → Connectors)`,
        ...(uiProfiles ? [`[DSH] 原生右侧栏 UI 插件 / Native right-sidebar UI plugin (${uiProfiles}, Plugins → Installed)`] : []),
        '[DSH] 不改动 headless/acp，安装后请重启 DSH / headless/acp untouched. Restart DSH after setup.',
      );
    }
    if (hosts.includes('codex') || hosts.includes('dsh')) {
      lines.push(
        '[DEPRECATION] v0.2.0 将移除 --host=codex、--host=dsh 和 dsh-plugin-subagent-dock。其他 MCP 客户端请使用标准 mcp_config.json 配置。',
        '[DEPRECATION] v0.2.0 will remove --host=codex, --host=dsh and dsh-plugin-subagent-dock. Use standard mcp_config.json for other MCP clients.',
      );
    }
  }

  return lines;
}

export async function runSadockSetup(
  options?: SetupRunOptions,
): Promise<SetupRunResult> {
  const hosts = normalizeTargetHosts(options?.hosts);
  const dryRun = options?.dryRun === true;
  const sync = options?.sync === true;
  const paths = resolveHostPathsConfig(options?.paths, options?.env);

  const actions: FilePlanAction[] = [];
  for (const host of hosts) {
    const installer = HOST_INSTALLERS[host];
    const planned = await installer.planInstall(paths, { syncOnly: options?.sync });
    actions.push(...planned);
  }

  const mutatingActions = actions.filter((action) => action.kind !== 'noop');
  let backupDir: string | undefined;

  if (!dryRun && mutatingActions.length > 0) {
    const snapshot = await createBackupSnapshot(
      'setup',
      hosts,
      paths.sadockHomeDir,
      mutatingActions,
    );
    backupDir = snapshot.backupDir;
    await applyMutatingActions(mutatingActions, snapshot.rollbackByPath);
  }

  const summaryLines = buildSummaryLines({
    operation: 'setup',
    dryRun,
    sync,
    hosts,
    paths,
    actions,
    backupDir,
  });

  return {
    operation: 'setup',
    dryRun,
    hosts,
    paths,
    actions,
    ...(backupDir !== undefined ? { backupDir } : {}),
    summaryLines,
  };
}

export async function runSadockUninstall(
  options?: UninstallRunOptions,
): Promise<SetupRunResult> {
  const hosts = normalizeTargetHosts(options?.hosts);
  const dryRun = options?.dryRun === true;
  const paths = resolveHostPathsConfig(options?.paths, options?.env);

  const actions: FilePlanAction[] = [];
  for (const host of hosts) {
    const installer = HOST_INSTALLERS[host];
    const planned = await installer.planUninstall(paths);
    actions.push(...planned);
  }

  const mutatingActions = actions.filter((action) => action.kind !== 'noop');
  let backupDir: string | undefined;

  if (!dryRun && mutatingActions.length > 0) {
    const snapshot = await createBackupSnapshot(
      'uninstall',
      hosts,
      paths.sadockHomeDir,
      mutatingActions,
    );
    backupDir = snapshot.backupDir;
    await applyMutatingActions(mutatingActions, snapshot.rollbackByPath);
  }

  const summaryLines = buildSummaryLines({
    operation: 'uninstall',
    dryRun,
    sync: false,
    hosts,
    paths,
    actions,
    backupDir,
  });

  return {
    operation: 'uninstall',
    dryRun,
    hosts,
    paths,
    actions,
    ...(backupDir !== undefined ? { backupDir } : {}),
    summaryLines,
  };
}
