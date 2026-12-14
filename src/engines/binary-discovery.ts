import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import crossSpawn from 'cross-spawn';
import { ENV_CODEX_BIN, ENV_DSH_BIN } from '../shared/constants.js';
import type { EngineKind } from '../shared/types.js';
import type { BinaryDiscoveryOptions, DiscoveredBinaryInfo, IBinaryDiscovery } from './contracts.js';

type Candidate = { path: string; source: 'env' | 'config' | 'path' | 'bundle' };
const WINDOWS_EXTENSIONS = ['.exe', '.cmd', '.bat'];

function unquote(value: string): string {
  return value.trim().replace(/^"(.*)"$/, '$1');
}

function* candidates(engine: EngineKind, options: BinaryDiscoveryOptions): Generator<Candidate> {
  const platform = options.platform ?? process.platform;
  const windows = platform === 'win32';
  const env = options.env ?? process.env;
  // A supplied env can be a plain object, unlike Windows' case-insensitive process.env.
  function variable(key: string): string {
    const name = windows && env[key] === undefined
      ? Object.keys(env).find((k) => k.toUpperCase() === key) ?? key
      : key;
    const value = env[name] ?? '';
    return key === 'PATH' ? value : unquote(value);
  }

  const pathExt = variable('PATHEXT').toLowerCase().split(';')
    .map((ext) => ext.trim()).filter((ext) => WINDOWS_EXTENSIONS.includes(ext));
  const extensions = pathExt.length ? pathExt : WINDOWS_EXTENSIONS;
  function* expand(base: string, source: Candidate['source']): Generator<Candidate> {
    if (!base) return;
    const path = resolve(base);
    if (!windows || WINDOWS_EXTENSIONS.some((ext) => path.toLowerCase().endsWith(ext))) {
      yield { path, source };
      return;
    }
    for (const ext of extensions) yield { path: path + ext, source };
  }

  yield* expand(variable(engine === 'dsh' ? ENV_DSH_BIN : ENV_CODEX_BIN), 'env');
  yield* expand(unquote(options.binOverride ?? ''), 'config');
  for (const entry of variable('PATH').split(windows ? ';' : ':')) {
    const directory = unquote(entry);
    if (directory) yield* expand(join(directory, engine), 'path');
  }

  if (platform === 'darwin') {
    if (engine === 'dsh') {
      yield* expand('/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh', 'bundle');
      yield* expand('/Applications/DeepSeek Harness.app/Contents/MacOS/dsh', 'bundle');
      yield* expand('/Applications/DeepSeek Harness.app/Contents/Resources/bin/dsh', 'bundle');
    } else {
      yield* expand('/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex', 'bundle');
      yield* expand('/Applications/Codex.app/Contents/Resources/codex-cli/bin/codex', 'bundle');
      yield* expand('/Applications/ChatGPT.app/Contents/Resources/codex', 'bundle');
    }
    for (const directory of ['/opt/homebrew/bin', '/usr/local/bin']) {
      yield* expand(join(directory, engine), 'bundle');
    }
  } else if (windows) {
    const local = variable('LOCALAPPDATA');
    const apps = engine === 'dsh' ? ['DeepSeek Harness', 'dsh'] : ['Codex', 'ChatGPT', 'OpenAI/Codex'];
    for (const root of [local && join(local, 'Programs'), variable('PROGRAMFILES')]) {
      if (!root) continue;
      yield* expand(join(root, engine), 'bundle');
      for (const app of apps) {
        for (const subdir of ['', 'bin', 'resources', 'resources/bin']) {
          yield* expand(join(root, app, subdir, engine), 'bundle');
        }
      }
    }
    const roaming = variable('APPDATA');
    if (roaming) yield* expand(join(roaming, 'npm', engine), 'bundle');
  }
}

function versionToken(value: string): string | undefined {
  return /(?:^|[^\d])((?:v)?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)(?:$|[^\w.-])/.exec(value)?.[1];
}

/** Codex reports `codex-cli 0.177.4`; callers need the semantic version only. */
export function normalizeEngineVersion(engine: EngineKind, value: string): string {
  const trimmed = value.trim();
  if (engine !== 'codex') return trimmed;
  const token = versionToken(trimmed);
  if (token) return token.replace(/^v(?=\d)/, '');
  return trimmed.replace(/^codex-cli\s+/i, '').trim();
}

interface Semver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly (number | string)[];
}

function parseSemver(value: string | undefined): Semver | undefined {
  const token = value === undefined ? undefined : versionToken(value);
  if (!token) return undefined;
  const normalized = token.replace(/^v(?=\d)/, '');
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(normalized);
  if (!match) return undefined;
  const prerelease = match[4] === undefined
    ? []
    : match[4].split('.').map((part) => /^\d+$/.test(part) ? Number(part) : part);
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]), prerelease };
}

function compareParsedSemver(left: Semver, right: Semver): number {
  for (const [a, b] of [[left.major, right.major], [left.minor, right.minor], [left.patch, right.patch]] as const) {
    if (a !== b) return a > b ? 1 : -1;
  }
  if (left.prerelease.length === 0 && right.prerelease.length > 0) return 1;
  if (left.prerelease.length > 0 && right.prerelease.length === 0) return -1;
  for (let i = 0; i < Math.max(left.prerelease.length, right.prerelease.length); i += 1) {
    const a = left.prerelease[i];
    const b = right.prerelease[i];
    if (a === undefined && b === undefined) continue;
    if (a === undefined) return -1;
    if (b === undefined) return 1;
    if (a === b) continue;
    if (typeof a === 'number' && typeof b === 'string') return -1;
    if (typeof a === 'string' && typeof b === 'number') return 1;
    return a > b ? 1 : -1;
  }
  return 0;
}

/** Compare semantic versions embedded in CLI banners, including prerelease ordering. */
export function compareSemver(left: string | undefined, right: string | undefined): number {
  const a = parseSemver(left);
  const b = parseSemver(right);
  if (!a || !b) return 0;
  return compareParsedSemver(a, b);
}

/** Pick the highest known semantic version while preserving input order for ties/unknowns. */
export function selectHighestSemver<T extends { readonly version?: string | undefined }>(items: readonly T[]): T | undefined {
  if (items.length === 0) return undefined;
  const known = items.filter((item) => parseSemver(item.version) !== undefined);
  if (known.length === 0) return items[0];
  let best = known[0]!;
  for (const item of known.slice(1)) {
    if (compareSemver(item.version, best.version) > 0) best = item;
  }
  return best;
}

function probeVersion(path: string, env: NodeJS.ProcessEnv, engine: EngineKind, platform: NodeJS.Platform): Promise<string | undefined> {
  return new Promise((resolveVersion) => {
    const detached = platform !== 'win32';
    const child = crossSpawn(path, ['--version'], {
      env, detached, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    // Keep draining both pipes even if a noisy CLI exceeds the diagnostic limit.
    let stdout = '';
    let stderr = '';
    child.stdout?.setEncoding('utf8').on('data', (text: string) => {
      if (stdout.length < 8192) stdout = (stdout + text).trimStart().slice(0, 8192);
    });
    child.stderr?.setEncoding('utf8').on('data', (text: string) => {
      if (stderr.length < 8192) stderr = (stderr + text).trimStart().slice(0, 8192);
    });
    const timer = setTimeout(() => {
      try {
        if (detached && child.pid) process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch { /* The process may have exited just before the deadline. */ }
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolveVersion(undefined);
    }, 5_000);
    child.once('error', () => {
      clearTimeout(timer);
      resolveVersion(undefined);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      const line = (stdout || stderr).split(/[\r\n]/).map((part) => part.trim()).find(Boolean);
      resolveVersion(code === 0 && line ? normalizeEngineVersion(engine, line) : undefined);
    });
  });
}

async function inspectCandidate(
  candidate: Candidate,
  engine: EngineKind,
  options: BinaryDiscoveryOptions,
  windows: boolean,
  platform: NodeJS.Platform,
): Promise<DiscoveredBinaryInfo | undefined> {
  let mtime: number;
  try {
    const file = await stat(candidate.path);
    if (!file.isFile()) return undefined;
    await access(candidate.path, windows ? constants.F_OK : constants.X_OK);
    mtime = file.mtimeMs;
  } catch {
    return undefined;
  }
  const version = options.probeVersion === false
    ? undefined
    : await probeVersion(candidate.path, options.env ?? process.env, engine, platform).catch(() => undefined);
  return {
    engine, available: true, source: candidate.source, readonly_tier: 1,
    resolved_bin: candidate.path, binary_mtime_ms: mtime,
    ...(version ? { version } : {}),
  };
}

export async function discoverEngineBinary(
  engine: EngineKind,
  options: BinaryDiscoveryOptions = {},
): Promise<DiscoveredBinaryInfo> {
  const platform = options.platform ?? process.platform;
  const windows = (options.platform ?? process.platform) === 'win32';
  const seen = new Set<string>();
  const uniqueCandidates: Candidate[] = [];
  for (const candidate of candidates(engine, options)) {
    if (seen.has(candidate.path)) continue;
    seen.add(candidate.path);
    uniqueCandidates.push(candidate);
  }

  if (engine === 'dsh' && platform === 'darwin') {
    // Explicit env/config overrides remain authoritative. Only an absent/invalid explicit
    // candidate falls through to the PATH-vs-App-Bundle semantic-version comparison.
    for (const candidate of uniqueCandidates) {
      if (candidate.source !== 'env' && candidate.source !== 'config') continue;
      const found = await inspectCandidate(candidate, engine, options, windows, platform);
      if (found) return found;
    }
    const discovered: DiscoveredBinaryInfo[] = [];
    for (const candidate of uniqueCandidates) {
      if (candidate.source !== 'path' && candidate.source !== 'bundle') continue;
      const found = await inspectCandidate(candidate, engine, options, windows, platform);
      if (found) discovered.push(found);
    }
    const preferred = selectHighestSemver(discovered);
    if (preferred) return preferred;
  } else {
    for (const candidate of uniqueCandidates) {
      const found = await inspectCandidate(candidate, engine, options, windows, platform);
      if (found) return found;
    }
  }
  return { engine, available: false, source: 'missing', readonly_tier: 1 };
}

export class DefaultBinaryDiscovery implements IBinaryDiscovery {
  discover(engine: EngineKind, options?: BinaryDiscoveryOptions): Promise<DiscoveredBinaryInfo> {
    return discoverEngineBinary(engine, options);
  }
}
