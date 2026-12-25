import { execFile } from 'node:child_process';
import {
  AbsolutePathSchema,
  CLI_NAME,
  CodexModelSlugSchema,
  DashboardUrlSchema,
  EngineKindSchema,
  HOST_KINDS,
  HostKindSchema,
  PortSchema,
  PositiveIntSchema,
  createSadockError,
  type HostKind,
} from '../shared/index.js';
import { YamlConfigStore, ensureHomeDirs, resolveHomePaths } from '../storage/index.js';
import { createDefaultEngineDrivers } from '../engines/index.js';
import type { CliDaemonBindings } from '../daemon/contracts.js';
import { runSadockMcpStdio } from '../mcp/index.js';
import {
  SETUP_TARGET_HOSTS,
  runSadockSetup,
  runSadockUninstall,
  type SetupTargetHost,
} from '../setup/index.js';

export interface CliIo {
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
}

export const IMPLEMENTED_ASYNC_SUBCOMMANDS = [
  'mcp',
  'ui',
  'setup',
  'uninstall',
  'config',
  '__daemon',
] as const;
export type ImplementedAsyncSubcommand = (typeof IMPLEMENTED_ASYNC_SUBCOMMANDS)[number];

const IMPLEMENTED_SET: ReadonlySet<string> = new Set<string>(IMPLEMENTED_ASYNC_SUBCOMMANDS);

export function isImplementedAsyncSubcommand(
  arg: string | undefined,
): arg is ImplementedAsyncSubcommand {
  return arg !== undefined && IMPLEMENTED_SET.has(arg);
}

function execFileAsync(
  command: string,
  args: readonly string[],
  options: { windowsHide?: boolean } = {},
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    execFile(command, [...args], options, (err) => {
      if (err) {
        reject(err);
        return;
      }
      resolve();
    });
  });
}

/**
 * Opens an http(s) URL in the OS default browser without invoking a command shell
 * (prevents `#`/`&` argument injection on Windows).
 */
export async function openUrlInDefaultBrowser(
  url: string,
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch (err) {
    throw createSadockError('INVALID_ARGUMENT', `Invalid URL for browser launch: ${url}`, {
      cause: err,
    });
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw createSadockError(
      'INVALID_ARGUMENT',
      `Refusing to open non-http(s) URL protocol: ${parsed.protocol}`,
    );
  }

  if (platform === 'darwin') {
    await execFileAsync('open', [url]);
    return;
  }
  if (platform === 'win32') {
    await execFileAsync('rundll32.exe', ['url.dll,FileProtocolHandler', url], {
      windowsHide: true,
    });
    return;
  }
  await execFileAsync('xdg-open', [url]);
}

function parsePositiveIntOption(raw: string, flagName: string): number | undefined {
  if (!/^\d+$/.test(raw)) return undefined;
  const num = Number(raw);
  const parsed = PositiveIntSchema.safeParse(num);
  if (!parsed.success) return undefined;
  if (flagName === '--port' && !PortSchema.safeParse(num).success) return undefined;
  return parsed.data;
}

function extractOptionValue(
  args: readonly string[],
  index: number,
  flagName: string,
): { value: string | undefined; nextIndex: number; error?: string } {
  const token = args[index];
  if (token === undefined) {
    return { value: undefined, nextIndex: index };
  }
  const prefix = `${flagName}=`;
  if (token.startsWith(prefix)) {
    const val = token.slice(prefix.length);
    if (val.length === 0) {
      return {
        value: undefined,
        nextIndex: index,
        error: `选项 ${flagName} 缺少参数值 / Missing value for option ${flagName}.`,
      };
    }
    return { value: val, nextIndex: index };
  }
  if (token === flagName) {
    const next = args[index + 1];
    if (next === undefined || next.startsWith('-')) {
      return {
        value: undefined,
        nextIndex: index,
        error: `选项 ${flagName} 缺少参数值 / Missing value for option ${flagName}.`,
      };
    }
    return { value: next, nextIndex: index + 1 };
  }
  return { value: undefined, nextIndex: index };
}

function formatErrorLine(prefix: string, err: unknown): string {
  const detail = err instanceof Error ? err.message : String(err);
  return `${prefix}: ${detail}`;
}

function extractBareDashboardUrl(launchUrl: string): string {
  const parsed = new URL(launchUrl);
  const bare = `${parsed.origin}/`;
  if (!DashboardUrlSchema.safeParse(bare).success) {
    throw createSadockError(
      'INTERNAL_ERROR',
      `Daemon returned a non-loopback launch URL origin: ${parsed.origin}`,
    );
  }
  return bare;
}

async function runMcpCommand(
  args: readonly string[],
  stdout: (line: string) => void,
  stderr: (line: string) => void,
  bindings: CliDaemonBindings,
  env: NodeJS.ProcessEnv,
): Promise<number> {
  let rawHost: string | undefined;
  let homeDir: string | undefined;

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (token === '--help' || token === '-h') {
      stdout(
        `Usage / 用法: ${CLI_NAME} mcp [--host=${HOST_KINDS.join('|')}] [--home=<dir>]`,
      );
      return 0;
    }
    if (token === '--host' || token.startsWith('--host=')) {
      const extracted = extractOptionValue(args, i, '--host');
      if (extracted.error) {
        stderr(`${CLI_NAME} mcp: ${extracted.error}`);
        return 1;
      }
      rawHost = extracted.value;
      i = extracted.nextIndex;
      continue;
    }
    if (token === '--home' || token.startsWith('--home=')) {
      const extracted = extractOptionValue(args, i, '--home');
      if (extracted.error) {
        stderr(`${CLI_NAME} mcp: ${extracted.error}`);
        return 1;
      }
      homeDir = extracted.value;
      i = extracted.nextIndex;
      continue;
    }
    stderr(
      `${CLI_NAME} mcp: 未知参数 "${token}" / Unknown argument "${token}". 用法 / Usage: ${CLI_NAME} mcp [--host=${HOST_KINDS.join('|')}] [--home=<dir>]`,
    );
    return 1;
  }

  let host: HostKind = 'legacy';
  if (rawHost !== undefined) {
    const parsedHost = HostKindSchema.safeParse(rawHost);
    if (!parsedHost.success) {
      stderr(
        `${CLI_NAME} mcp: 非法宿主 "${rawHost}"，仅支持 ${HOST_KINDS.join(' | ')} / Invalid --host "${rawHost}"; expected one of: ${HOST_KINDS.join(', ')}.`,
      );
      return 1;
    }
    host = parsedHost.data;
  }

  const homePaths = resolveHomePaths(homeDir, env);
  const client = await bindings.ensureDaemonRunning({
    homeDir: homePaths.homeDir,
    homePaths,
  });

  await runSadockMcpStdio({
    host,
    client,
    env,
    loadDashboardHtml: bindings.loadDashboardHtml,
  });
  return 0;
}

async function runUiCommand(
  args: readonly string[],
  stdout: (line: string) => void,
  stderr: (line: string) => void,
  bindings: CliDaemonBindings,
  env: NodeJS.ProcessEnv,
): Promise<number> {
  let noOpen = false;
  let homeDir: string | undefined;
  let preferredPort: number | undefined;

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (token === '--help' || token === '-h') {
      stdout(`Usage / 用法: ${CLI_NAME} ui [--no-open] [--home=<dir>] [--port=<n>]`);
      return 0;
    }
    if (token === '--no-open') {
      noOpen = true;
      continue;
    }
    if (token === '--home' || token.startsWith('--home=')) {
      const extracted = extractOptionValue(args, i, '--home');
      if (extracted.error) {
        stderr(`${CLI_NAME} ui: ${extracted.error}`);
        return 1;
      }
      homeDir = extracted.value;
      i = extracted.nextIndex;
      continue;
    }
    if (token === '--port' || token.startsWith('--port=')) {
      const extracted = extractOptionValue(args, i, '--port');
      if (extracted.error) {
        stderr(`${CLI_NAME} ui: ${extracted.error}`);
        return 1;
      }
      const port = parsePositiveIntOption(extracted.value ?? '', '--port');
      if (port === undefined) {
        stderr(
          `${CLI_NAME} ui: 非法端口号 "${extracted.value}"（需为 1-65535 整数） / Invalid --port "${extracted.value}" (expected integer 1-65535).`,
        );
        return 1;
      }
      preferredPort = port;
      i = extracted.nextIndex;
      continue;
    }
    stderr(
      `${CLI_NAME} ui: 未知参数 "${token}" / Unknown argument "${token}". 用法 / Usage: ${CLI_NAME} ui [--no-open] [--home=<dir>] [--port=<n>]`,
    );
    return 1;
  }

  const homePaths = resolveHomePaths(homeDir, env);
  const client = await bindings.ensureDaemonRunning({
    homeDir: homePaths.homeDir,
    homePaths,
    ...(preferredPort !== undefined ? { preferredPort } : {}),
  });

  const launch = await client.mintLaunchCode();
  const bareUrl = extractBareDashboardUrl(launch.url);

  if (!noOpen) {
    const openExternal = bindings.openExternalUrl ?? openUrlInDefaultBrowser;
    try {
      await openExternal(launch.url);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      stderr(
        `${CLI_NAME} ui: 无法自动打开默认浏览器，请手动访问下方地址并输入一次性口令 / Could not open default browser automatically; open the URL below manually and enter the one-time code (${reason}).`,
      );
    }
  }

  const rawTtlSec = Math.round((launch.expires_at_ms - Date.now()) / 1000);
  const ttlSec = rawTtlSec >= 1 && rawTtlSec <= 300 ? rawTtlSec : 60;

  stdout(
    [
      `Subagent Dock 面板地址 / Dashboard URL: ${bareUrl}`,
      `一次性备用口令 / One-time fallback code (${ttlSec}s): ${launch.code}`,
    ].join('\n'),
  );
  return 0;
}

const SETUP_TARGET_HOST_SET: ReadonlySet<string> = new Set<string>(SETUP_TARGET_HOSTS);

function parseSetupHostsValues(
  rawValues: readonly string[],
): { hosts: SetupTargetHost[]; error?: undefined } | { hosts?: undefined; error: string } {
  if (rawValues.length === 0) {
    return { hosts: [...SETUP_TARGET_HOSTS] };
  }

  const seen = new Set<SetupTargetHost>();
  const resolved: SetupTargetHost[] = [];

  for (const raw of rawValues) {
    const segments = raw.split(',').map((item) => item.trim());
    for (const segment of segments) {
      if (segment.length === 0) {
        return {
          error: `非法宿主参数 "${raw}"，仅支持 all | agy | codex | dsh（支持逗号分隔） / Invalid --host "${raw}"; expected all, agy, codex, or dsh (comma-separated allowed).`,
        };
      }
      if (segment === 'all') {
        for (const host of SETUP_TARGET_HOSTS) {
          if (!seen.has(host)) {
            seen.add(host);
            resolved.push(host);
          }
        }
        continue;
      }
      if (SETUP_TARGET_HOST_SET.has(segment)) {
        const typedHost = segment as SetupTargetHost;
        if (!seen.has(typedHost)) {
          seen.add(typedHost);
          resolved.push(typedHost);
        }
        continue;
      }
      return {
        error: `非法宿主 "${segment}"，仅支持 all | ${SETUP_TARGET_HOSTS.join(' | ')} / Invalid --host "${segment}"; expected one of: all, ${SETUP_TARGET_HOSTS.join(', ')}.`,
      };
    }
  }

  return { hosts: resolved };
}

async function runSetupCommand(
  args: readonly string[],
  stdout: (line: string) => void,
  stderr: (line: string) => void,
  env: NodeJS.ProcessEnv,
): Promise<number> {
  const usage = `Usage / 用法: ${CLI_NAME} setup [--host=all|agy|codex|dsh] [--dry-run] [--sync] [--home=<dir>]`;
  const rawHostValues: string[] = [];
  let dryRun = false;
  let sync = false;
  let homeDir: string | undefined;

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (token === '--help' || token === '-h') {
      stdout(usage);
      return 0;
    }
    if (token === '--dry-run') {
      dryRun = true;
      continue;
    }
    if (token === '--sync') {
      sync = true;
      continue;
    }
    if (token === '--host' || token.startsWith('--host=')) {
      const extracted = extractOptionValue(args, i, '--host');
      if (extracted.error) {
        stderr(`${CLI_NAME} setup: ${extracted.error}`);
        return 1;
      }
      if (extracted.value !== undefined) {
        rawHostValues.push(extracted.value);
      }
      i = extracted.nextIndex;
      continue;
    }
    if (token === '--home' || token.startsWith('--home=')) {
      const extracted = extractOptionValue(args, i, '--home');
      if (extracted.error) {
        stderr(`${CLI_NAME} setup: ${extracted.error}`);
        return 1;
      }
      homeDir = extracted.value;
      i = extracted.nextIndex;
      continue;
    }
    stderr(
      `${CLI_NAME} setup: 未知参数 "${token}" / Unknown argument "${token}". ${usage}`,
    );
    return 1;
  }

  const parsedHosts = parseSetupHostsValues(rawHostValues);
  if (parsedHosts.error !== undefined) {
    stderr(`${CLI_NAME} setup: ${parsedHosts.error}`);
    return 1;
  }

  const result = await runSadockSetup({
    hosts: parsedHosts.hosts,
    dryRun,
    sync,
    ...(homeDir !== undefined ? { paths: { sadockHomeDir: homeDir } } : {}),
    env,
  });

  stdout(result.summaryLines.join('\n'));
  return 0;
}

async function runUninstallCommand(
  args: readonly string[],
  stdout: (line: string) => void,
  stderr: (line: string) => void,
  env: NodeJS.ProcessEnv,
): Promise<number> {
  const usage = `Usage / 用法: ${CLI_NAME} uninstall [--host=all|agy|codex|dsh] [--dry-run] [--home=<dir>]`;
  const rawHostValues: string[] = [];
  let dryRun = false;
  let homeDir: string | undefined;

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (token === '--help' || token === '-h') {
      stdout(usage);
      return 0;
    }
    if (token === '--dry-run') {
      dryRun = true;
      continue;
    }
    if (token === '--host' || token.startsWith('--host=')) {
      const extracted = extractOptionValue(args, i, '--host');
      if (extracted.error) {
        stderr(`${CLI_NAME} uninstall: ${extracted.error}`);
        return 1;
      }
      if (extracted.value !== undefined) {
        rawHostValues.push(extracted.value);
      }
      i = extracted.nextIndex;
      continue;
    }
    if (token === '--home' || token.startsWith('--home=')) {
      const extracted = extractOptionValue(args, i, '--home');
      if (extracted.error) {
        stderr(`${CLI_NAME} uninstall: ${extracted.error}`);
        return 1;
      }
      homeDir = extracted.value;
      i = extracted.nextIndex;
      continue;
    }
    stderr(
      `${CLI_NAME} uninstall: 未知参数 "${token}" / Unknown argument "${token}". ${usage}`,
    );
    return 1;
  }

  const parsedHosts = parseSetupHostsValues(rawHostValues);
  if (parsedHosts.error !== undefined) {
    stderr(`${CLI_NAME} uninstall: ${parsedHosts.error}`);
    return 1;
  }

  const result = await runSadockUninstall({
    hosts: parsedHosts.hosts,
    dryRun,
    ...(homeDir !== undefined ? { paths: { sadockHomeDir: homeDir } } : {}),
    env,
  });

  stdout(result.summaryLines.join('\n'));
  return 0;
}

async function runConfigCommand(
  args: readonly string[],
  stdout: (line: string) => void,
  stderr: (line: string) => void,
  env: NodeJS.ProcessEnv,
): Promise<number> {
  let homeDir: string | undefined;
  let clearFlag = false;
  let verifySandboxFlag = false;
  let codexModel: string | undefined;
  let helpFlag = false;
  const positional: string[] = [];

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (token === '--help' || token === '-h') {
      helpFlag = true;
      continue;
    }
    if (token === '--clear') {
      clearFlag = true;
      continue;
    }
    if (token === '--verify-sandbox') {
      verifySandboxFlag = true;
      continue;
    }
    if (token === '--codex-model' || token.startsWith('--codex-model=')) {
      const extracted = extractOptionValue(args, i, '--codex-model');
      const value = extracted.value;
      if (value === undefined || !CodexModelSlugSchema.safeParse(value).success) {
        stderr(extracted.error ?? 'Invalid value for --codex-model.');
        return 1;
      }
      codexModel = value.trim();
      i = extracted.nextIndex;
      continue;
    }
    if (token === '--home' || token.startsWith('--home=')) {
      const extracted = extractOptionValue(args, i, '--home');
      if (extracted.error) {
        stderr(`${CLI_NAME} config: ${extracted.error}`);
        return 1;
      }
      homeDir = extracted.value;
      i = extracted.nextIndex;
      continue;
    }
    if (token.startsWith('-')) {
      stderr(
        `${CLI_NAME} config: 未知选项 "${token}" / Unknown option "${token}".`,
      );
      return 1;
    }
    positional.push(token);
  }

  const usage = [
    `Usage / 用法:`,
    `  ${CLI_NAME} config show [--home=<dir>]`,
    `  ${CLI_NAME} config probe [--verify-sandbox] [--codex-model=<slug>] [--home=<dir>]`,
    `  ${CLI_NAME} config set-bin <dsh|codex> <absPath|--clear> [--home=<dir>]`,
  ].join('\n');

  if (helpFlag) {
    stdout(usage);
    return 0;
  }

  const action = positional[0];
  if (codexModel !== undefined && action !== 'probe') {
    stderr('--codex-model is only valid for config probe.');
    return 1;
  }
  if (action === undefined) {
    stderr(`${CLI_NAME} config: 缺少子动作（show | probe | set-bin） / Missing action (show | probe | set-bin).\n${usage}`);
    return 1;
  }

  const homePaths = resolveHomePaths(homeDir, env);
  await ensureHomeDirs(homePaths);
  const store = new YamlConfigStore(homePaths);

  if (action === 'show') {
    if (clearFlag || positional.length > 1) {
      stderr(`${CLI_NAME} config show: 不接受多余参数 / Unexpected extra arguments.\n${usage}`);
      return 1;
    }
    const config = await store.load();
    stdout(JSON.stringify(config, null, 2));
    return 0;
  }

  if (action === 'probe') {
    if (clearFlag || positional.length > 1) {
      stderr(`${CLI_NAME} config probe: 不接受多余参数 / Unexpected extra arguments.\n${usage}`);
      return 1;
    }
    const config = await store.load();
    const drivers = createDefaultEngineDrivers({
      homeDir: homePaths.homeDir,
    });
    const [dshProbe, codexProbe] = await Promise.all([
      drivers.dsh.probe({ forceRefresh: true, binOverride: config.engines_bin.dsh }),
      drivers.codex.probe({
        forceRefresh: true, binOverride: config.engines_bin.codex,
        verifySandbox: verifySandboxFlag, codexModel: codexModel ?? config.codex.probe_model,
      }),
    ]);
    stdout(JSON.stringify({ engines: [dshProbe, codexProbe] }, null, 2));
    return 0;
  }

  if (action === 'set-bin') {
    const rawEngine = positional[1];
    const parsedEngine = EngineKindSchema.safeParse(rawEngine);
    if (!parsedEngine.success) {
      stderr(
        `${CLI_NAME} config set-bin: 引擎名必须为 dsh 或 codex（收到 "${rawEngine ?? ''}"） / Engine must be "dsh" or "codex" (got "${rawEngine ?? ''}").`,
      );
      return 1;
    }
    const engine = parsedEngine.data;

    if (clearFlag) {
      if (positional.length > 2) {
        stderr(
          `${CLI_NAME} config set-bin: 使用 --clear 时不能同时提供路径参数 / Cannot combine --clear with a binary path argument.`,
        );
        return 1;
      }
      const updated = await store.setEngineBin(engine, null);
      stdout(
        `Cleared ${engine} binary override (config_version=${updated.config_version}) / 已清除 ${engine} 二进制覆盖路径（配置版本 v${updated.config_version}）`,
      );
      return 0;
    }

    const rawPath = positional[2];
    if (rawPath === undefined || positional.length > 3) {
      stderr(
        `${CLI_NAME} config set-bin: 请提供绝对路径或 --clear / Provide an absolute binary path or --clear.\n${usage}`,
      );
      return 1;
    }
    const parsedPath = AbsolutePathSchema.safeParse(rawPath);
    if (!parsedPath.success) {
      stderr(
        `${CLI_NAME} config set-bin: 二进制路径必须为绝对路径 "${rawPath}" / Binary path must be absolute: "${rawPath}".`,
      );
      return 1;
    }

    const updated = await store.setEngineBin(engine, parsedPath.data);
    stdout(
      `Updated ${engine} binary override to ${parsedPath.data} (config_version=${updated.config_version}) / 已更新 ${engine} 二进制路径（配置版本 v${updated.config_version}）`,
    );
    return 0;
  }

  stderr(
    `${CLI_NAME} config: 未知子动作 "${action}" / Unknown config action "${action}".\n${usage}`,
  );
  return 1;
}

async function runInternalDaemonCommand(
  args: readonly string[],
  stderr: (line: string) => void,
  bindings: CliDaemonBindings,
  env: NodeJS.ProcessEnv,
): Promise<number> {
  let homeDir: string | undefined;
  let preferredPort: number | undefined;
  let idleShutdownMs: number | undefined;

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (token === '--home' || token.startsWith('--home=')) {
      const extracted = extractOptionValue(args, i, '--home');
      if (extracted.error) {
        stderr(`${CLI_NAME} __daemon: ${extracted.error}`);
        return 1;
      }
      homeDir = extracted.value;
      i = extracted.nextIndex;
      continue;
    }
    if (token === '--port' || token.startsWith('--port=')) {
      const extracted = extractOptionValue(args, i, '--port');
      if (extracted.error) {
        stderr(`${CLI_NAME} __daemon: ${extracted.error}`);
        return 1;
      }
      const port = parsePositiveIntOption(extracted.value ?? '', '--port');
      if (port === undefined) {
        stderr(
          `${CLI_NAME} __daemon: 非法端口号 "${extracted.value}" / Invalid --port "${extracted.value}".`,
        );
        return 1;
      }
      preferredPort = port;
      i = extracted.nextIndex;
      continue;
    }
    if (token === '--idle-ms' || token.startsWith('--idle-ms=')) {
      const extracted = extractOptionValue(args, i, '--idle-ms');
      if (extracted.error) {
        stderr(`${CLI_NAME} __daemon: ${extracted.error}`);
        return 1;
      }
      const idleMs = parsePositiveIntOption(extracted.value ?? '', '--idle-ms');
      if (idleMs === undefined) {
        stderr(
          `${CLI_NAME} __daemon: 非法空闲超时 "${extracted.value}" / Invalid --idle-ms "${extracted.value}".`,
        );
        return 1;
      }
      idleShutdownMs = idleMs;
      i = extracted.nextIndex;
      continue;
    }
    stderr(`${CLI_NAME} __daemon: 未知参数 "${token}" / Unknown argument "${token}".`);
    return 1;
  }

  const homePaths = resolveHomePaths(homeDir, env);
  const handle = await bindings.startSadockDaemon({
    homeDir: homePaths.homeDir,
    homePaths,
    ...(preferredPort !== undefined ? { preferredPort } : {}),
    ...(idleShutdownMs !== undefined ? { idleShutdownMs } : {}),
  });

  let shuttingDown = false;
  const onSignal = (): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    void handle.shutdown().catch(() => undefined);
  };

  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  try {
    await handle.waitForStop();
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }

  return 0;
}

export async function executeAsyncCliSubcommand(
  argv: readonly string[],
  io: CliIo,
  bindings: CliDaemonBindings,
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  const stdout = io.stdout ?? ((line: string) => console.log(line));
  const stderr = io.stderr ?? ((line: string) => console.error(line));

  const subcommand = argv[0];
  const rest = argv.slice(1);

  if (!isImplementedAsyncSubcommand(subcommand)) {
    stderr(
      `${CLI_NAME}: 不支持的异步子命令 "${subcommand ?? ''}" / Unsupported async subcommand "${subcommand ?? ''}".`,
    );
    return 1;
  }

  try {
    switch (subcommand) {
      case 'mcp':
        return await runMcpCommand(rest, stdout, stderr, bindings, env);
      case 'ui':
        return await runUiCommand(rest, stdout, stderr, bindings, env);
      case 'setup':
        return await runSetupCommand(rest, stdout, stderr, env);
      case 'uninstall':
        return await runUninstallCommand(rest, stdout, stderr, env);
      case 'config':
        return await runConfigCommand(rest, stdout, stderr, env);
      case '__daemon':
        return await runInternalDaemonCommand(rest, stderr, bindings, env);
    }
  } catch (err) {
    stderr(formatErrorLine(`${CLI_NAME} ${subcommand}`, err));
    return 1;
  }
}
