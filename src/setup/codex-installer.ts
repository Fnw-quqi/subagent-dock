import { isUtf8 } from 'node:buffer';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { parse as parseToml } from 'smol-toml';
import { SadockError } from '../shared/errors.js';
import {
  MCP_HOST_TOOL_TIMEOUT_SEC,
  type FilePlanAction,
  type HostPathsConfig,
  type HostSetupInstaller,
} from './contracts.js';
import { planSkillCopy, planSkillRemoval } from './skill-sync.js';

const HEADER = '[mcp_servers.subagent-dock]';
const SERVER_HEADER = /^\[\s*(["']?)mcp_servers\1\s*\.\s*(["']?)subagent-dock\2\s*\]\s*(?:#|$)/;
const SERVER_OR_SUBTABLE_HEADER =
  /^\[\s*(["']?)mcp_servers\1\s*\.\s*(["']?)subagent-dock\2(?:\s*\.\s*[^\]]+)?\s*\]\s*(?:#|$)/;
type LaunchPaths = Pick<HostPathsConfig, 'nodeExecPath' | 'cliEntryPath'>;

function isTable(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseServer(text: string): unknown {
  try {
    const servers: unknown = parseToml(text)['mcp_servers'];
    return isTable(servers) ? servers['subagent-dock'] : undefined;
  } catch (cause) {
    throw new SadockError('INVALID_REQUEST', 'Invalid Codex config.toml; refusing to modify it.', { cause });
  }
}

function matchesServer(server: unknown, paths: LaunchPaths): boolean {
  if (!isTable(server)) return false;
  const args = server['args'];
  return server['command'] === paths.nodeExecPath &&
    Array.isArray(args) && args.length === 3 &&
    args[0] === paths.cliEntryPath && args[1] === 'mcp' && args[2] === '--host=codex' &&
    server['tool_timeout_sec'] === MCP_HOST_TOOL_TIMEOUT_SEC;
}

function tomlString(value: string): string {
  // JSON string escapes are TOML basic-string escapes; TOML also forbids literal DEL.
  return JSON.stringify(value).replaceAll('\u007f', '\\u007f');
}

// The whole document has already parsed. A prefix ending inside a multiline
// string or array is incomplete, even when the following line looks like a header.
function completePrefix(prefix: string): boolean {
  try {
    parseToml(prefix);
    return true;
  } catch {
    return false;
  }
}

function replaceSection(text: string, block: string, eol: string, headerPattern: RegExp = SERVER_HEADER): string {
  let start: number | undefined;
  let offset = 0;
  let commentsAndBlanks = '';
  for (const line of text.split(/(?<=\n)/)) {
    const at = offset;
    offset += line.length;
    const trimmed = line.trim();
    if (start === undefined) {
      if (headerPattern.test(trimmed) && completePrefix(text.slice(0, at))) start = at;
      continue;
    }

    const header = trimmed.startsWith('[');
    if (!header && trimmed !== '' && !trimmed.startsWith('#')) continue;
    if (!completePrefix(text.slice(start, at))) continue;
    if (header) {
      return text.slice(0, start) + block + commentsAndBlanks + text.slice(at);
    }
    commentsAndBlanks += line;
  }

  if (start !== undefined) return text.slice(0, start) + block + commentsAndBlanks;
  if (!block) return text;
  const separator = text.length && !text.endsWith('\n') ? eol : '';
  return text + separator + block;
}

function editConfig(text: string, paths: LaunchPaths | null, syncOnly = false): string {
  const current = parseServer(text);
  if (paths === null && current === undefined) return text;
  if (paths && syncOnly && matchesServer(current, paths)) return text;

  const eol = text.match(/\r?\n/)?.[0] ?? '\n';
  if (paths === null) {
    let next = text;
    for (let guard = 0; guard < 32; guard += 1) {
      const stripped = replaceSection(next, '', eol, SERVER_OR_SUBTABLE_HEADER);
      if (stripped === next) break;
      next = stripped;
    }
    const remaining = parseServer(next);
    if (remaining !== undefined) {
      throw new SadockError('INVALID_REQUEST', `Codex ${HEADER} failed TOML uninstall round-trip validation.`);
    }
    return next;
  }

  const block = [
    HEADER,
    `command = ${tomlString(paths.nodeExecPath)}`,
    `args = [${tomlString(paths.cliEntryPath)}, "mcp", "--host=codex"]`,
    `tool_timeout_sec = ${MCP_HOST_TOOL_TIMEOUT_SEC}`,
    '',
  ].join(eol);
  const next = replaceSection(text, block, eol, SERVER_HEADER);
  const updated = parseServer(next);
  if (!matchesServer(updated, paths)) {
    throw new SadockError('INVALID_REQUEST', `Codex ${HEADER} failed TOML round-trip validation.`);
  }
  return next;
}

export function patchCodexConfigToml(existingToml: string, nodeExecPath: string, cliEntryPath: string): string {
  return editConfig(existingToml, { nodeExecPath, cliEntryPath });
}

export function unpatchCodexConfigToml(existingToml: string): string {
  return editConfig(existingToml, null);
}

async function planConfig(
  paths: HostPathsConfig,
  operation: 'install' | 'sync' | 'uninstall',
): Promise<FilePlanAction> {
  const path = join(paths.codexHomeDir, 'config.toml');
  const current = await stat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (current && !current.isFile()) {
    throw new SadockError('INVALID_REQUEST', `Expected a regular file at ${path}.`);
  }
  const bytes = current ? await readFile(path) : undefined;
  if (bytes && !isUtf8(bytes)) {
    throw new SadockError('INVALID_REQUEST', 'Codex config.toml is not valid UTF-8.');
  }
  const original = bytes?.toString('utf8') ?? '';
  const nextContent = operation === 'uninstall'
    ? unpatchCodexConfigToml(original)
    : editConfig(original, paths, operation === 'sync');
  const preserveMode = current
    ? current.mode & 0o777
    : operation === 'uninstall' ? undefined : 0o600;
  if (nextContent === original) {
    return { host: 'codex', path, kind: 'noop', preserveMode, previewDiff: `unchanged ${HEADER}` };
  }
  return {
    host: 'codex',
    path,
    kind: current ? 'update' : 'create',
    preserveMode,
    nextContent,
    previewDiff: operation === 'uninstall'
      ? `- ${HEADER}`
      : `+ ${HEADER} tool_timeout_sec = ${MCP_HOST_TOOL_TIMEOUT_SEC}`,
  };
}

export function createCodexInstaller(): HostSetupInstaller {
  return {
    host: 'codex',
    async planInstall(paths, options) {
      const skill = join(paths.codexHomeDir, 'skills', 'subagent-dock', 'SKILL.md');
      if (options?.syncOnly === true) {
        return [await planSkillCopy('codex', paths.skillSourcePath, skill, paths.version)];
      }
      return Promise.all([
        planConfig(paths, 'install'),
        planSkillCopy('codex', paths.skillSourcePath, skill, paths.version),
      ]);
    },
    async planUninstall(paths) {
      const dir = join(paths.codexHomeDir, 'skills', 'subagent-dock');
      return Promise.all([
        planConfig(paths, 'uninstall'),
        planSkillRemoval('codex', join(dir, 'SKILL.md'), dir),
      ]);
    },
  };
}

export const codexInstaller: HostSetupInstaller = createCodexInstaller();
