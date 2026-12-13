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

function probeVersion(path: string, env: NodeJS.ProcessEnv): Promise<string | undefined> {
  return new Promise((resolveVersion) => {
    const detached = process.platform !== 'win32';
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
      resolveVersion(code === 0 ? line : undefined);
    });
  });
}

export async function discoverEngineBinary(
  engine: EngineKind,
  options: BinaryDiscoveryOptions = {},
): Promise<DiscoveredBinaryInfo> {
  const windows = (options.platform ?? process.platform) === 'win32';
  const seen = new Set<string>();
  for (const { path, source } of candidates(engine, options)) {
    if (seen.has(path)) continue;
    seen.add(path);
    let mtime: number;
    try {
      const file = await stat(path);
      if (!file.isFile()) continue;
      await access(path, windows ? constants.F_OK : constants.X_OK);
      mtime = file.mtimeMs;
    } catch {
      continue; // A stale override must not hide a valid lower-priority installation.
    }
    const version = options.probeVersion === false
      ? undefined
      : await probeVersion(path, options.env ?? process.env).catch(() => undefined);
    return {
      engine, available: true, source, readonly_tier: 1,
      resolved_bin: path, binary_mtime_ms: mtime,
      ...(version ? { version } : {}),
    };
  }
  return { engine, available: false, source: 'missing', readonly_tier: 1 };
}

export class DefaultBinaryDiscovery implements IBinaryDiscovery {
  discover(engine: EngineKind, options?: BinaryDiscoveryOptions): Promise<DiscoveredBinaryInfo> {
    return discoverEngineBinary(engine, options);
  }
}
