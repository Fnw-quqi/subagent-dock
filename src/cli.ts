#!/usr/bin/env node
/**
 * subagent-dock (`sadock`) CLI entry point.
 *
 * Cross-platform direct-execution detection (macOS, Linux, Windows `.cmd` shims,
 * npm bin symlinks, and paths containing spaces). See docs/PRD.md §7 Gate 7.
 */

import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  executeAsyncCliSubcommand,
  isImplementedAsyncSubcommand,
  openUrlInDefaultBrowser,
  type CliIo,
} from './cli/commands.js';
import {
  ensureDaemonRunning,
  loadDashboardHtml,
  startSadockDaemon,
  type CliDaemonBindings,
} from './daemon/index.js';
import { CLI_NAME, PACKAGE_NAME, VERSION } from './shared/constants.js';

export { VERSION, type CliIo };

const PLANNED_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'mcp',
  'ui',
  'setup',
  'uninstall',
  'config',
]);

function pathsEqual(left: string, right: string): boolean {
  return process.platform === 'win32'
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

/**
 * Determine whether this module is being executed directly as the Node entry
 * point, handling symlinks, spaces in paths, relative argv[1], and Windows paths.
 */
export function isDirectExecution(
  metaUrl: string,
  argv1: string | undefined,
): boolean {
  if (!argv1) {
    return false;
  }

  let modulePath: string;
  try {
    modulePath = resolve(fileURLToPath(metaUrl));
  } catch {
    return false;
  }

  const entryPath = resolve(argv1);

  try {
    return pathsEqual(realpathSync(modulePath), realpathSync(entryPath));
  } catch {
    return pathsEqual(modulePath, entryPath);
  }
}

function buildUsageBanner(): string {
  return [
    `${PACKAGE_NAME} (${CLI_NAME} v${VERSION}) — multi-engine subagent orchestrator / 多引擎子代理编排器`,
    `Status: v${VERSION} foundation scaffold (v0.1 subcommands in phased rollout).`,
    '',
    `Usage / 用法: ${CLI_NAME} <command> [options]`,
    '',
    'Planned v0.1 subcommands / 规划中的 v0.1 子命令:',
    '  mcp        Run stdio MCP bridge (--host=agy|codex|dsh) / 启动 stdio MCP 桥接',
    '  ui         Open local Web dashboard / 打开本机 Web 看板',
    '  setup      Configure AGY/Codex/DSH hosts safely / 三端安全接入配置',
    '  uninstall  Remove host integrations / 移除宿主接入配置',
    '  config     Manage local CLI config & binary overrides / 管理本地配置与二进制路径',
    '',
    'Options / 选项:',
    '  -v, --version  Print version / 显示版本号',
    '  -h, --help     Show this help / 显示帮助信息',
  ].join('\n');
}

export function runCli(
  argv: readonly string[] = [],
  io: CliIo = {},
): number {
  const stdout = io.stdout ?? ((line: string) => console.log(line));
  const stderr = io.stderr ?? ((line: string) => console.error(line));

  const first = argv[0];

  if (first === undefined || first === '--help' || first === '-h') {
    stdout(buildUsageBanner());
    return 0;
  }

  if (first === '--version' || first === '-v') {
    stdout(`${CLI_NAME} v${VERSION}`);
    return 0;
  }

  if (isImplementedAsyncSubcommand(first)) {
    stderr(
      `${CLI_NAME}: subcommand "${first}" requires async execution via runCliAsync(). Run "${CLI_NAME} --help" for usage.`,
    );
    return 1;
  }

  if (PLANNED_SUBCOMMANDS.has(first)) {
    stderr(
      `${CLI_NAME}: subcommand "${first}" is planned for v0.1 and not yet implemented in v${VERSION}. Run "${CLI_NAME} --help" for usage.`,
    );
    return 1;
  }

  stderr(
    `${CLI_NAME}: unknown command or flag "${first}". Run "${CLI_NAME} --help" for usage.`,
  );
  return 1;
}

const DEFAULT_CLI_BINDINGS: CliDaemonBindings = {
  ensureDaemonRunning,
  startSadockDaemon,
  loadDashboardHtml,
  openExternalUrl: openUrlInDefaultBrowser,
};

export async function runCliAsync(
  argv: readonly string[] = [],
  io: CliIo = {},
  bindings: Partial<CliDaemonBindings> = {},
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  const first = argv[0];
  if (isImplementedAsyncSubcommand(first)) {
    const resolvedBindings: CliDaemonBindings = {
      ensureDaemonRunning: bindings.ensureDaemonRunning ?? DEFAULT_CLI_BINDINGS.ensureDaemonRunning,
      startSadockDaemon: bindings.startSadockDaemon ?? DEFAULT_CLI_BINDINGS.startSadockDaemon,
      loadDashboardHtml: bindings.loadDashboardHtml ?? DEFAULT_CLI_BINDINGS.loadDashboardHtml,
      openExternalUrl: bindings.openExternalUrl ?? DEFAULT_CLI_BINDINGS.openExternalUrl,
    };
    return executeAsyncCliSubcommand(argv, io, resolvedBindings, env);
  }
  return runCli(argv, io);
}

if (isDirectExecution(import.meta.url, process.argv[1])) {
  void runCliAsync(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err: unknown) => {
      const detail = err instanceof Error ? err.message : String(err);
      console.error(`${CLI_NAME}: ${detail}`);
      process.exitCode = 1;
    },
  );
}
