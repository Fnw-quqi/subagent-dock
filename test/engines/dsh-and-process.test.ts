/// <reference path="../../src/engines/cross-spawn.d.ts" />
/** M3 Wave 2 red-team station #6: binary discovery, process-tree cleanup, DSH headless protocol. */
import assert from 'node:assert/strict';
import { constants as fsConstants } from 'node:fs';
import { access, chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { constants as zlibConstants, zstdCompressSync } from 'node:zlib';
import { parse as parseYaml } from 'yaml';
import {
  canEnterBackoffR,
  createSadockOrchestrator,
  resolveHomePaths,
  SadockError,
  YamlConfigStore,
  buildDshHeadlessArgs,
  classifyDshError,
  createDshStreamState,
  CrossPlatformProcessRunner,
  DefaultBinaryDiscovery,
  DshHeadlessDriver,
  DshZstdArchiveVerifier,
  normalizeModifiedPath,
  parseDshDumpConfig,
  parseDshJsonLine,
  type DiscoveredBinaryInfo,
  type EngineAttemptContext,
  type IConfigStore,
  type ManagedProcessExit,
  type ManagedProcessSpec,
  type SadockConfig,
} from '../../src/index.js';

const ZSTD_PARAMS = {
  [zlibConstants.ZSTD_c_checksumFlag]: 1,
  [zlibConstants.ZSTD_c_contentSizeFlag]: 1,
};

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

function argValue(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path, fsConstants.F_OK);
    return true;
  } catch {
    return false;
  }
}

function workspace(t: TestContext): { dir(): Promise<string>; pid(pid: number): void } {
  const pids = new Set<number>();
  let dir = '';
  const ready = (async () => {
    const root = await realpath(tmpdir());
    dir = await mkdtemp(join(root, 'sadock-m3-dsh-'));
    return dir;
  })();
  t.after(async () => {
    for (const pid of pids) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* already reaped */ }
    }
    if (dir) await rm(dir, { recursive: true, force: true });
  });
  return { dir: () => ready, pid(pid: number) { pids.add(pid); } };
}

async function writeExec(path: string, body: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, body, { mode: 0o755 });
  await chmod(path, 0o755);
}

function shVersion(line: string): string {
  return `#!/bin/sh\nprintf '%s\\n' ${JSON.stringify(line)}\n`;
}

async function writeVersionCommand(path: string, line: string): Promise<string> {
  const commandPath = process.platform === 'win32' ? `${path}.cmd` : path;
  const body = process.platform === 'win32' ? `@echo off\r\necho ${line}\r\n` : shVersion(line);
  await writeExec(commandPath, body);
  return commandPath;
}

async function waitForFile(path: string, ms = 3_000): Promise<string> {
  const start = Date.now();
  for (;;) {
    const text = await readFile(path, 'utf8').catch(() => '');
    if (text.trim().length > 0) return text;
    if (Date.now() - start > ms) assert.fail(`timed out waiting for ${path}`);
    await delay(15);
  }
}

async function untilText(path: string, needle: string, ms = 2_000): Promise<string> {
  const start = Date.now();
  for (;;) {
    const text = await readFile(path, 'utf8').catch(() => '');
    if (text.includes(needle)) return text;
    if (Date.now() - start > ms) assert.fail(`timed out waiting for ${needle} in ${path}; got ${JSON.stringify(text)}`);
    await delay(15);
  }
}

function zstdFrame(jsonl: string): Buffer {
  return zstdCompressSync(Buffer.from(jsonl), { params: ZSTD_PARAMS });
}

/** Two checksum frames: a start record, then a terminator with zero tool calls. */
function twoFrameArchive(): Buffer {
  return Buffer.concat([
    zstdFrame('{"type":"session_start","session_id":"sid-ok"}\n{"role":"user","content":"ping"}\n'),
    zstdFrame('{"type":"turn_completed","session_id":"sid-ok","final_answer":"done","tool_call_count":0}\n'),
  ]);
}

const baseExit = (patch: Partial<ManagedProcessExit> = {}): ManagedProcessExit => ({
  exitCode: 0, signal: null, timedOut: false, stoppedByCaller: false, durationMs: 1,
  stdoutTail: '', stderrTail: '', cleanupStrategy: 'posix-pgid', ...patch,
});

function attemptCtx(dir: string, patch: Partial<EngineAttemptContext> = {}): EngineAttemptContext {
  return {
    jobId: 'job-rt', batchId: 'batch-rt', attempt: 1, engine: 'dsh', model: 'rt-dsh', channel: 'dsh-rt',
    prompt: 'red-team prompt', cwd: dir, permissionMode: 'workspace-write', readonlyTier: 1,
    writePaths: [dir], strictHardSandbox: false, env: {},
    logPaths: { stdout: join(dir, 'stdout.log'), stderr: join(dir, 'stderr.log') },
    ...patch,
  };
}

class RecordingRunner extends CrossPlatformProcessRunner {
  readonly launched: ManagedProcessSpec[] = [];
  override async spawn(spec: ManagedProcessSpec) {
    this.launched.push(spec);
    return super.spawn(spec);
  }
}

test('DefaultBinaryDiscovery: DSH_BIN/CODEX_BIN beat binOverride, PATH, bundle, then missing', async (t) => {
  const box = workspace(t);
  const dir = await box.dir();
  const discovery = new DefaultBinaryDiscovery();
  const spacedDir = join(dir, 'bin with spaces');
  const envDsh = await writeVersionCommand(join(spacedDir, 'env-dsh'), 'env-dsh 3.1.4');
  const cfgDsh = await writeVersionCommand(join(spacedDir, 'cfg-dsh'), 'cfg-dsh 2.0.0');
  const pathDir = join(dir, 'path');
  const pathDsh = await writeVersionCommand(join(pathDir, 'dsh'), 'path-dsh 1.0.0');
  if (process.platform !== 'win32') await writeExec(join(pathDir, 'dsh.cmd'), '@echo off\r\necho path-dsh 1.0.0\r\n');
  const envCodex = await writeVersionCommand(join(spacedDir, 'env-codex'), 'env-codex 0.9.1');
  const stale = join(dir, 'does-not-exist');
  // Non-executable on POSIX (0o644) and lacks a Windows PATHEXT extension on win32.
  const noexec = join(dir, 'noexec-dsh');
  await writeFile(noexec, shVersion('noexec'), { mode: 0o644 });
  const asDir = join(dir, 'dsh-directory');
  await mkdir(asDir);

  const envHit = await discovery.discover('dsh', {
    binOverride: cfgDsh,
    env: { PATH: pathDir, DSH_BIN: `"${envDsh}"`, CODEX_BIN: envCodex },
  });
  assert.equal(envHit.available, true);
  assert.equal(envHit.source, 'env');
  assert.equal(envHit.version, 'env-dsh 3.1.4');
  assert.equal(envHit.resolved_bin, envDsh);
  assert.equal('binary_path' in envHit, false);
  assert.equal(envHit.binary_mtime_ms, (await stat(envDsh)).mtimeMs);

  const codexHit = await discovery.discover('codex', {
    binOverride: cfgDsh,
    env: { PATH: pathDir, DSH_BIN: envDsh, CODEX_BIN: envCodex },
  });
  assert.equal(codexHit.source, 'env');
  assert.equal(codexHit.version, '0.9.1');
  assert.equal(codexHit.binary_mtime_ms, (await stat(envCodex)).mtimeMs);

  const overrideHit = await discovery.discover('dsh', {
    binOverride: `"${cfgDsh}"`,
    env: { PATH: pathDir, DSH_BIN: stale, CODEX_BIN: envCodex },
  });
  assert.equal(overrideHit.source, 'config');
  assert.equal(overrideHit.version, 'cfg-dsh 2.0.0');
  assert.equal(overrideHit.binary_mtime_ms, (await stat(cfgDsh)).mtimeMs);

  const pathHit = await discovery.discover('dsh', {
    binOverride: stale,
    env: { PATH: [pathDir, join(dir, 'no-such-bin')].join(delimiter), DSH_BIN: noexec, CODEX_BIN: '' },
  });
  assert.equal(pathHit.source, 'path');
  assert.equal(pathHit.resolved_bin, pathDsh);
  assert.equal('binary_path' in pathHit, false);
  assert.equal(pathHit.version, 'path-dsh 1.0.0');
  assert.equal(pathHit.binary_mtime_ms, (await stat(pathDsh)).mtimeMs);

  const directorySkipped = await discovery.discover('dsh', {
    env: { PATH: pathDir, DSH_BIN: asDir },
  });
  assert.equal(directorySkipped.source, 'path');

  const missing = await discovery.discover('dsh', {
    // Use a platform without host bundle fallbacks, even on Macs with DSH installed.
    platform: 'linux',
    binOverride: stale,
    env: { PATH: join(dir, 'empty-path'), DSH_BIN: '', CODEX_BIN: envCodex },
  });
  assert.deepEqual(
    { available: missing.available, source: missing.source, version: missing.version, mtime: missing.binary_mtime_ms },
    { available: false, source: 'missing', version: undefined, mtime: undefined },
  );

  // Bundle is only reachable once env, override and PATH are absent. Win32 roots are injectable.
  const local = join(dir, 'Local');
  const bundle = await writeExec(join(local, 'Programs', 'dsh.cmd'), '@echo off\r\necho bundle-dsh 8.8.8\r\n')
    .then(() => join(local, 'Programs', 'dsh.cmd'));
  const bundleOnly = await discovery.discover('dsh', {
    platform: 'win32',
    binOverride: stale,
    env: {
      PATH: join(dir, 'empty-path'), DSH_BIN: '', PATHEXT: '.COM;.EXE;.BAT;.CMD',
      LOCALAPPDATA: local, PROGRAMFILES: join(dir, 'pf'), APPDATA: join(dir, 'roaming'),
    },
    ...(process.platform === 'win32' ? {} : { probeVersion: false }),
  });
  assert.equal(bundleOnly.source, 'bundle');
  assert.equal(bundleOnly.version, process.platform === 'win32' ? 'bundle-dsh 8.8.8' : undefined);
  assert.equal(bundleOnly.resolved_bin, bundle);
  assert.equal('binary_path' in bundleOnly, false);
  assert.equal(bundleOnly.binary_mtime_ms, (await stat(bundle)).mtimeMs);

  const pathBeatsBundle = await discovery.discover('dsh', {
    platform: 'win32',
    env: {
      PATH: pathDir, DSH_BIN: '', PATHEXT: '.EXE;.CMD;.BAT',
      LOCALAPPDATA: local, PROGRAMFILES: join(dir, 'pf'), APPDATA: join(dir, 'roaming'),
    },
    ...(process.platform === 'win32' ? {} : { probeVersion: false }),
  });
  assert.equal(pathBeatsBundle.source, 'path');
  assert.equal(pathBeatsBundle.version, process.platform === 'win32' ? 'path-dsh 1.0.0' : undefined);
  assert.equal(pathBeatsBundle.resolved_bin, join(pathDir, 'dsh.cmd'));
});

test('CrossPlatformProcessRunner.stop kills the detached grandchild, not only the leader', async (t) => {
  const box = workspace(t);
  const dir = await box.dir();
  const grandFile = join(dir, 'grand.json');
  const parentFile = join(dir, 'parent.json');
  const midScript = join(dir, 'mid.js');
  const parentScript = join(dir, 'parent.js');
  await writeExec(midScript, `
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const grand = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1e9)'], { detached: true, stdio: 'ignore' });
grand.unref();
fs.writeFileSync(process.argv[2], JSON.stringify({ mid: process.pid, grand: grand.pid }));
setInterval(() => {}, 1e9);
`);
  await writeExec(parentScript, `
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const mid = spawn(process.execPath, [process.argv[2], process.argv[3]], { stdio: 'ignore' });
fs.writeFileSync(process.argv[4], JSON.stringify({ parent: process.pid, mid: mid.pid }));
setInterval(() => {}, 1e9);
`);
  const runner = new CrossPlatformProcessRunner();
  const handle = await runner.spawn({
    command: process.execPath,
    args: [parentScript, midScript, grandFile, parentFile],
    cwd: dir,
    killGraceMs: 100,
    logPaths: { stdout: join(dir, 'stdout.log'), stderr: join(dir, 'stderr.log') },
  });
  box.pid(handle.pid);
  const parent = JSON.parse(await untilText(parentFile, 'parent')) as { parent: number; mid: number };
  const grand = JSON.parse(await untilText(grandFile, 'grand')) as { mid: number; grand: number };
  box.pid(parent.mid);
  box.pid(grand.grand);
  assert.equal(handle.pid, parent.parent);
  if (process.platform === 'win32') {
    assert.ok(['win32-job-object', 'win32-taskkill'].includes(handle.cleanupStrategy));
  } else {
    assert.equal(handle.cleanupStrategy, 'posix-pgid');
  }
  assert.equal(alive(parent.parent) && alive(parent.mid) && alive(grand.grand), true);
  await handle.stop('red-team');
  await handle.exit;
  if (process.platform === 'win32') await delay(250);
  assert.equal(alive(parent.parent), false, 'process-group leader survived stop()');
  assert.equal(alive(parent.mid), false, 'in-group child survived stop()');
  assert.equal(alive(grand.grand), false, 'detached grandchild was orphaned by stop()');
});

test('stop() after the leader exits still reaps the orphaned grandchild', async (t) => {
  const box = workspace(t);
  const dir = await box.dir();
  const pidFile = join(dir, 'grand.pid');
  const script = join(dir, 'exit-parent.js');
  await writeExec(script, `
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const grand = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1e9)'], { stdio: 'ignore' });
fs.writeFileSync(process.argv[2], String(grand.pid));
process.exit(0);
`);
  const runner = new CrossPlatformProcessRunner();
  const handle = await runner.spawn({
    command: process.execPath, args: [script, pidFile], cwd: dir, killGraceMs: 50,
  });
  box.pid(handle.pid);
  const grand = Number((await waitForFile(pidFile)).trim());
  assert.ok(Number.isInteger(grand) && grand > 1);
  box.pid(grand);
  await handle.exit;
  assert.equal(alive(handle.pid), false);
  if (process.platform !== 'win32') {
    assert.equal(alive(grand), true, 'precondition: grandchild outlived the leader and still occupies the process group');
  } else {
    assert.ok(['win32-job-object', 'win32-taskkill'].includes(handle.cleanupStrategy));
    if (handle.cleanupStrategy === 'win32-job-object') {
      const deadline = Date.now() + 2_000;
      while (alive(grand) && Date.now() < deadline) await delay(20);
      assert.equal(alive(grand), false, 'closing the Job Object should reap the grandchild when the leader exits');
    }
  }
  await handle.stop('leader-already-exited');
  await delay(200);
  assert.equal(alive(grand), false, 'stop() returned without killing the orphaned grandchild');
});

test('log paths stream to disk, stdinText is delivered intact, timeoutMs sets timedOut', async (t) => {
  const box = workspace(t);
  const dir = await box.dir();
  const runner = new CrossPlatformProcessRunner();
  const stdout = join(dir, 'stdout.log');
  const stderr = join(dir, 'stderr.log');
  const payload = `BEGIN\n${'α'.repeat(2_000)}\n${'x'.repeat(128 * 1024)}\nEND-标记`;
  const echo = join(dir, 'echo.js');
  await writeExec(echo, `
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { buf += chunk; });
process.stdin.on('end', () => {
  process.stdout.write(buf, () => {
    process.stderr.write('BYTES:' + Buffer.byteLength(buf, 'utf8'), () => process.exit(0));
  });
});
`);
  const echoHandle = await runner.spawn({
    command: process.execPath, args: [echo], cwd: dir, stdinText: payload,
    logPaths: { stdout, stderr },
  });
  box.pid(echoHandle.pid);
  const echoExit = await echoHandle.exit;
  assert.equal(echoExit.timedOut, false);
  assert.equal(await readFile(stdout, 'utf8'), payload);
  assert.equal(await readFile(stderr, 'utf8'), `BYTES:${Buffer.byteLength(payload, 'utf8')}`);
  assert.equal(echoExit.stdoutTail, Buffer.from(payload).subarray(-16 * 1024).toString('utf8'));
  assert.equal(echoExit.stderrTail, `BYTES:${Buffer.byteLength(payload, 'utf8')}`);

  const longLineParts: Array<{ text: string; truncated?: boolean }> = [];
  const longLineHandle = await runner.spawn({
    command: process.execPath,
    args: ['-e', "process.stdout.write('x'.repeat(2 * 1024 * 1024))"],
    cwd: dir,
    onStdoutLine: (line, truncated) => longLineParts.push({ text: line, ...(truncated === undefined ? {} : { truncated }) }),
  });
  box.pid(longLineHandle.pid);
  await longLineHandle.exit;
  assert.ok(longLineParts.length >= 2);
  assert.ok(longLineParts.every((part) => part.text.length <= 1024 * 1024));
  assert.ok(longLineParts.every((part) => part.truncated === true));
  assert.equal(longLineParts.map((part) => part.text).join(''), 'x'.repeat(2 * 1024 * 1024));

  const closedStdinHandle = await runner.spawn({
    command: process.execPath,
    args: ['-e', "process.stdin.destroy(); process.stdout.write('closed\\n'); setTimeout(() => process.exit(0), 50)"],
    cwd: dir,
    stdinText: 'x'.repeat(2 * 1024 * 1024),
  });
  box.pid(closedStdinHandle.pid);
  const closedStdinExit = await closedStdinHandle.exit;
  assert.equal(closedStdinExit.exitCode, 0);

  const streamOut = join(dir, 'stream.out');
  const streamErr = join(dir, 'stream.err');
  const streamRelease = join(dir, 'stream.release');
  const stream = join(dir, 'stream.js');
  await writeExec(stream, `
const fs = require('node:fs');
const releaseFile = process.argv[2];
process.stdout.write('OUT-PART-1\\n');
process.stderr.write('ERR-PART-1\\n');
const deadline = Date.now() + 8_000;
const timer = setInterval(() => {
  if (!fs.existsSync(releaseFile) && Date.now() < deadline) return;
  clearInterval(timer);
  process.stdout.write('OUT-PART-2\\n');
  process.stderr.write('ERR-PART-2\\n');
  process.exit(0);
}, 20);
`);
  const streamHandle = await runner.spawn({
    command: process.execPath, args: [stream, streamRelease], cwd: dir,
    logPaths: { stdout: streamOut, stderr: streamErr },
  });
  box.pid(streamHandle.pid);
  await untilText(streamOut, 'OUT-PART-1', 5_000);
  await untilText(streamErr, 'ERR-PART-1', 5_000);
  assert.equal(alive(streamHandle.pid), true, 'first chunk must land before the process exits');
  await writeFile(streamRelease, 'go\n');
  await streamHandle.exit;
  assert.equal(await readFile(streamOut, 'utf8'), 'OUT-PART-1\nOUT-PART-2\n');
  assert.equal(await readFile(streamErr, 'utf8'), 'ERR-PART-1\nERR-PART-2\n');

  const hang = join(dir, 'hang.js');
  await writeExec(hang, `
process.on('SIGTERM', () => {});
process.stdout.write('alive\\n');
process.stderr.write('err-alive\\n');
setInterval(() => {}, 1e9);
`);
  const hangOut = join(dir, 'hang.out');
  const hangErr = join(dir, 'hang.err');
  const hangHandle = await runner.spawn({
    command: process.execPath, args: [hang], cwd: dir,
    timeoutMs: process.platform === 'win32' ? 600 : 200, killGraceMs: 200,
    logPaths: { stdout: hangOut, stderr: hangErr },
  });
  box.pid(hangHandle.pid);
  const hangExit = await hangHandle.exit;
  assert.equal(hangExit.timedOut, true);
  assert.equal(hangExit.stoppedByCaller, false);
  if (process.platform === 'win32') {
    assert.ok(
      hangExit.signal === 'SIGTERM' || hangExit.signal === 'SIGKILL' || (hangExit.exitCode !== null && hangExit.exitCode !== 0),
      `expected forced Windows termination, got exitCode=${String(hangExit.exitCode)} signal=${String(hangExit.signal)}`,
    );
  } else {
    assert.equal(hangExit.signal, 'SIGKILL');
  }
  assert.equal(alive(hangHandle.pid), false);
  assert.match(await readFile(hangOut, 'utf8'), /alive/);
  assert.match(await readFile(hangErr, 'utf8'), /err-alive/);

  const cancelHandle = await runner.spawn({
    command: process.execPath, args: [hang], cwd: dir, timeoutMs: 50, killGraceMs: 200,
  });
  box.pid(cancelHandle.pid);
  const stopPromise = cancelHandle.stop('user-cancel');
  await delay(100);
  await stopPromise;
  const cancelExit = await cancelHandle.exit;
  assert.equal(cancelExit.stoppedByCaller, true);
  assert.equal(cancelExit.timedOut, false);
});

test('parseDshDumpConfig splits allowlisted models from the non-allowlisted summary', () => {
  const catalog = parseDshDumpConfig(`
whitelist:
  openai/gpt-5.4:
    display_name: GPT 5.4
    max_effort: [low, xhigh]
  openai/gpt-4.1-mini:
    display_name: mini
    enabled: false
recommended:
  - model: deepseek-v4
    provider: deepseek
    display_name: DeepSeek V4
models:
  anthropic/claude:
    display_name: Claude
blocklist:
  - model: old-model
    provider: legacy
    display_name: Old
`);
  assert.deepEqual(catalog.models.map((model) => [model.channel, model.provider, model.model, model.display_name, model.max_effort, model.readonly_tier]), [
    ['openai/gpt-5.4', 'openai', 'gpt-5.4', 'GPT 5.4', 'xhigh', 1],
    ['deepseek/deepseek-v4', 'deepseek', 'deepseek-v4', 'DeepSeek V4', 'high', 1],
  ]);
  assert.deepEqual(catalog.non_allowlisted_summary, [
    'openai/gpt-4.1-mini: not allowlisted',
    'anthropic/claude: not allowlisted',
    'legacy/old-model: not allowlisted',
  ]);
  for (const line of catalog.non_allowlisted_summary) {
    assert.equal(catalog.models.some((model) => line.startsWith(`${model.channel}:`)), false);
  }

  const listed = parseDshDumpConfig(`
allowlist:
  - deepseek/deepseek-chat
  - openai/gpt-5
models:
  - anthropic/claude-sonnet
`);
  assert.deepEqual(listed.models.map((model) => model.channel), ['deepseek/deepseek-chat', 'openai/gpt-5']);
  assert.deepEqual(listed.non_allowlisted_summary, ['anthropic/claude-sonnet: not allowlisted']);

  const broken = parseDshDumpConfig('whitelist: [unterminated');
  assert.deepEqual(broken.models, []);
  assert.equal(broken.non_allowlisted_summary.length, 1);
  assert.match(broken.non_allowlisted_summary[0] ?? '', /^yaml_parse_error: /);
});

test('Cordis DSH config dump exposes plugin provider models without a separate allowlist', () => {
  const catalog = parseDshDumpConfig(`
plugins:
  - id: llm-pi-ai
    name: '@deepseek-ai/dsh-llm-pi-ai'
    config:
      runtime: !!js 'runtime value'
      providers:
        deepseek:
          models:
            - deepseek-chat
            - id: deepseek-reasoner
              displayName: DeepSeek Reasoner
`);
  assert.deepEqual(catalog.models.map((model) => [model.provider, model.model, model.display_name]), [
    ['deepseek', 'deepseek-chat', 'deepseek-chat'],
    ['deepseek', 'deepseek-reasoner', 'DeepSeek Reasoner'],
  ]);
  assert.deepEqual(catalog.non_allowlisted_summary, []);
  assert.deepEqual(catalog.non_allowlisted_models, []);
});

test('Cordis catalog ignores unrelated plugin settings and mirrors desktop allowedModels exactly', () => {
  const headless = `
- id: agent-default-model
  config: { provider: provider-a, model: provider-a }
- id: web-search-deepseek
  config: { provider: provider-responses, model: provider-responses }
- id: llm-pi-ai
  config:
    providers:
      provider-responses:
        models:
          - id: provider-responses
            name: Provider Responses
          - id: responses-extra
      provider-a:
        models:
          - id: provider-a
          - id: provider-a-chat
`;
  const desktop = `
- id: subagent-model-selection-settings
  config:
    allowedModels:
      - { provider: provider-a, model: provider-a-chat }
`;
  const catalog = parseDshDumpConfig(headless, desktop);
  assert.deepEqual(catalog.models.map((item) => item.channel), ['provider-a/provider-a-chat']);
  assert.deepEqual(catalog.non_allowlisted_models.map((item) => [item.channel, item.display_name]), [
    ['provider-responses/provider-responses', 'Provider Responses'],
    ['provider-responses/responses-extra', 'responses-extra'],
    ['provider-a/provider-a', 'provider-a'],
  ]);
  assert.deepEqual(catalog.non_allowlisted_summary, [
    'provider-responses/provider-responses: not allowlisted',
    'provider-responses/responses-extra: not allowlisted',
    'provider-a/provider-a: not allowlisted',
  ]);
});

test('parseDshJsonLine accumulates real DSH stream deltas, step usage and final failures', () => {
  const state = createDshStreamState();
  parseDshJsonLine(state, JSON.stringify({ type: 'session', sessionId: 'real-session-1' }));
  parseDshJsonLine(state, JSON.stringify({ type: 'status', phase: 'turn_start' }));
  parseDshJsonLine(state, JSON.stringify({ type: 'text', delta: 'first ' }));
  parseDshJsonLine(state, JSON.stringify({ type: 'text', delta: 'second' }));
  parseDshJsonLine(state, JSON.stringify({ type: 'status', phase: 'step_end', usage: { inputTokens: 7, outputTokens: 3, totalTokens: 10 } }));
  parseDshJsonLine(state, JSON.stringify({ type: 'status', phase: 'step_end', usage: { inputTokens: 5, outputTokens: 2, totalTokens: 7 } }));
  parseDshJsonLine(state, JSON.stringify({ type: 'status', phase: 'turn_end', reason: { kind: 'completed' } }));
  parseDshJsonLine(state, JSON.stringify({ type: 'final', text: 'final answer', reason: { kind: 'completed' } }));
  assert.equal(state.session_id, 'real-session-1');
  assert.equal(state.draft_answer, 'first second', 'stream deltas are joined without injecting newlines');
  assert.equal(state.final_answer, 'final answer');
  assert.deepEqual(state.usage, { input_tokens: 12, output_tokens: 5, total_tokens: 17 });
  assert.equal(state.final_reason, 'completed');
  assert.equal(state.stream_complete, true);
  assert.equal(state.progress_made, true);

  const idField = createDshStreamState();
  parseDshJsonLine(idField, JSON.stringify({ type: 'session', id: 'legacy-session-id' }));
  assert.equal(idField.session_id, 'legacy-session-id');
  parseDshJsonLine(idField, JSON.stringify({ type: 'session', id: '../invalid-session' }));
  assert.equal(idField.session_id, 'legacy-session-id', 'invalid session IDs are ignored');

  const failed = createDshStreamState();
  parseDshJsonLine(failed, JSON.stringify({ type: 'final', text: 'discarded', reason: { kind: 'error', error: { code: 'UNKNOWN', message: 'provider failed' } } }));
  assert.equal(failed.error_code, 'UNKNOWN');
  assert.match(failed.error_text ?? '', /provider failed/);
  assert.equal(failed.final_answer, undefined);

  const failedTurn = createDshStreamState();
  parseDshJsonLine(failedTurn, JSON.stringify({ type: 'status', phase: 'turn_end', reason: { kind: 'error', error: { code: 'TOOL_ERROR', message: 'tool failure' } } }));
  assert.equal(failedTurn.error_code, 'TOOL_ERROR');
  assert.match(failedTurn.error_text ?? '', /tool failure/);
  assert.equal(failedTurn.stream_complete, true);
  assert.equal(failedTurn.progress_made, false);

  const beforeTurn = createDshStreamState();
  parseDshJsonLine(beforeTurn, JSON.stringify({ type: 'error', message: "unknown option '--provider'" }));
  assert.equal(beforeTurn.error_text, "unknown option '--provider'");
  assert.equal(beforeTurn.progress_made, false, 'an early CLI error is not execution progress');
  assert.equal(beforeTurn.stream_complete, false);
});

test('buildDshHeadlessArgs uses patch, session-id and stdin prompt without unsupported flags', () => {
  assert.deepEqual(buildDshHeadlessArgs({
    permissionMode: 'read-only', provider: 'deepseek', model: 'deepseek-v4', reasoningEffort: 'xhigh', sessionId: 'sess-1',
  }, '/tmp/idle.yaml'), [
    '--profile', 'headless', '--patch', '/tmp/idle.yaml', '--json', '--permission-mode', 'read-only', '--approval-policy', 'never',
    '--session-id', 'sess-1', '-',
  ]);
  for (const permissionMode of ['read-only', 'workspace-write', 'danger-full-access'] as const) {
    const args = buildDshHeadlessArgs({ permissionMode, model: 'm' });
    assert.deepEqual(args, ['--profile', 'headless', '--json', '--permission-mode', permissionMode, '--approval-policy', 'never', '-']);
  }
  assert.deepEqual(buildDshHeadlessArgs({ permissionMode: 'workspace-write', model: '' }), [
    '--profile', 'headless', '--json', '--permission-mode', 'workspace-write', '--approval-policy', 'never', '-',
  ]);
  assert.throws(
    () => buildDshHeadlessArgs({ permissionMode: 'read-only', model: 'm' }, '--patch'),
    (error: unknown) => error instanceof SadockError && error.code === 'INVALID_ARGUMENT',
  );
  assert.throws(
    () => buildDshHeadlessArgs({ permissionMode: 'read-only', model: 'm', sessionId: '../escape' }),
    (error: unknown) => error instanceof SadockError && error.code === 'INVALID_ARGUMENT' && error.message.includes('--session-id'),
  );
  assert.throws(
    () => buildDshHeadlessArgs({ permissionMode: '--danger' as 'read-only', model: 'm' }),
    (error: unknown) => error instanceof SadockError && error.code === 'INVALID_ARGUMENT' && error.message.includes('permission-mode'),
  );
});

test('classifyDshError separates 429 quota from rate limit, and thinking exhaustion from unexpected EOF', () => {
  const quota = classifyDshError('HTTP 429 {"error":{"code":"insufficient_quota","message":"exceeded your quota"}}', 1, false);
  const rate = classifyDshError('HTTP 429 {"error":{"code":"rate_limit_exceeded","message":"too many requests"}}', 1, false);
  assert.equal(quota.code, 'QUOTA');
  assert.equal(rate.code, 'RATE_LIMIT');
  assert.notEqual(quota.code, rate.code);
  assert.equal(classifyDshError('{"code":"rate_limit_exceeded"}', 1, false).code, 'RATE_LIMIT');
  assert.equal(classifyDshError('insufficient_quota without a status', 1, false).code, 'QUOTA');
  assert.equal(classifyDshError('HTTP 429 too many requests but insufficient_quota', 1, false).code, 'QUOTA');

  const thinking = classifyDshError('PI_AI_ERROR: 32768 tokens spent on reasoning; 32K thinking exhausted; output was truncated', 1, false);
  const eof = classifyDshError('PI_AI_ERROR: unexpected EOF', 1, false);
  assert.equal(thinking.code, 'PI_AI_ERROR');
  assert.equal(thinking.engine_code, 'spent_on_reasoning');
  assert.equal(eof.code, 'TRANSPORT');
  assert.equal(eof.engine_code, 'unexpected_eof');
  assert.notEqual(eof.code, 'PI_AI_ERROR');

  assert.equal(classifyDshError('HTTP 401 invalid_api_key', 1, false).code, 'AUTH');
  assert.equal(classifyDshError('invalid_api_key', 1, false).code, 'AUTH');
  assert.equal(classifyDshError('cwd_mismatch: working directory mismatch', 1, false).code, 'CWD_MISMATCH');
  assert.equal(classifyDshError('image_offload_required: image not supported', 1, false).code, 'IMAGE_OFFLOAD_REQUIRED');
  assert.equal(classifyDshError('session_busy: session is locked', 1, false).code, 'SESSION_BUSY');
  assert.equal(classifyDshError('HTTP 429 rate limit', 1, true).code, 'JOB_TIMEOUT');
  assert.equal(classifyDshError('HTTP 503 overloaded', 1, false).overload_exhausted_reason, undefined);
  assert.ok(classifyDshError('HTTP 503 overload retries exhausted', 1, false).overload_exhausted_reason);
  assert.equal(classifyDshError('no idea', 7, false).code, 'SERVER');
  assert.equal(classifyDshError('no idea', 0, false).code, 'EMPTY_RESPONSE');
  for (const message of ["unknown option '--provider'", 'unrecognized argument: --resume', 'unexpected argument --x']) {
    assert.equal(classifyDshError(message, 1, false).code, 'INVALID_REQUEST', message);
  }
  for (const message of ['balance exhausted', '账户余额不足', '超出额度']) assert.equal(classifyDshError(message, 1, false).code, 'QUOTA');
  assert.equal(classifyDshError('stream idle timeout', 1, false).code, 'JOB_TIMEOUT');
  assert.equal(classifyDshError('PI_AI_ERROR: Upstream response stream was interrupted', 1, false).code, 'TRANSPORT');
  assert.equal(classifyDshError('PI_AI_ERROR: connection lost', 1, false).code, 'TRANSPORT');
  assert.equal(classifyDshError('PI_AI_ERROR: malformed server-sent event', 1, false).code, 'TRANSPORT');
  assert.equal(
    classifyDshError(
      'PI_AI_ERROR: upstream_error: Upstream service temporarily unavailable, please retry. Other lines were tried automatically and also failed; not related to your account.',
      1,
      false,
    ).code,
    'OVERLOAD',
  );
  assert.equal(classifyDshError('PI_AI_ERROR: upstream_error: bad gateway from upstream', 1, false).code, 'SERVER');
  assert.equal(classifyDshError('PI_AI_ERROR: fatal adapter invariant violation', 1, false).code, 'PI_AI_ERROR');
});

const FIXTURE_DSH_CONFIG = `- id: llm-pi-ai
  config:
    providers:
      deepseek:
        streamIdleTimeoutMs: 600000
        models:
          - id: rt-dsh
            name: RT
          - id: other-dsh
            name: Other
`;

async function fixtureScript(dir: string): Promise<string> {
  const script = join(dir, 'fake-dsh.js');
  await writeExec(script, `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('--version')) { process.stdout.write('fixture-dsh 1.0.0\\n'); process.exit(0); }
if (args.includes('--dump-config')) {
  process.stdout.write(${JSON.stringify(FIXTURE_DSH_CONFIG)});
  process.exit(0);
}
let stdin = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { stdin += chunk; });
process.stdin.on('end', () => {
  const archive = /ARCHIVE=(\\S+)/.exec(stdin);
  if (archive) process.stdout.write(JSON.stringify({ type: 'event', archivePath: archive[1], sessionId: 'sid-ok' }) + '\\n');
  if (stdin.includes('MODE=hang')) {
    process.on('SIGTERM', () => {});
    setInterval(() => {}, 1e9);
    return;
  }
  if (stdin.includes('MODE=rate-live-tool')) {
    process.stdout.write(JSON.stringify({ type: 'toolcall', tool: 'write', input: { path: 'a.txt' } }) + '\\n', () => {
      process.stderr.write('HTTP 429 too many requests\\n');
      process.exit(1);
    });
    return;
  }
  if (stdin.includes('MODE=rate')) {
    process.stderr.write('HTTP 429 too many requests\\n');
    process.exit(1);
  }
  if (stdin.includes('MODE=unknown-option')) {
    process.stdout.write(JSON.stringify({ type: 'error', message: "unknown option '--provider'" }) + '\\n');
    process.exit(1);
  }
  if (stdin.includes('MODE=nested-session')) {
    process.stdout.write(JSON.stringify({ type: 'session', sessionId: 'sid-ok' }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'text', delta: 'nested ' }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'final', text: 'nested answer', reason: { kind: 'completed' } }) + '\\n');
    process.exit(0);
  }
  process.stdout.write(JSON.stringify({ type: 'turn_completed', final_answer: 'ok', streamComplete: true }) + '\\n');
  process.exit(0);
});
`);
  return script;
}

function discoveryFor(script: string) {
  return {
    async discover(): Promise<DiscoveredBinaryInfo> {
      return {
        engine: 'dsh', available: true, source: 'config', readonly_tier: 1, version: 'fixture-dsh 1.0.0', resolved_bin: script,
      };
    },
  };
}

test('streamIdleTimeoutMs patch is removed after success, spawn failure, and timeout', async (t) => {
  const box = workspace(t);
  const dir = await box.dir();
  const script = await fixtureScript(dir);
  const patches: string[] = [];
  const remember = (spec: ManagedProcessSpec): void => {
    const patch = argValue(spec.args, '--patch');
    if (patch !== undefined) patches.push(patch);
  };

  const boom = new DshHeadlessDriver(discoveryFor(script), {
    async runBuffered() { return { ...baseExit(), stdout: FIXTURE_DSH_CONFIG, stderr: '', exitCode: 0 }; },
    async spawn(spec) {
      remember(spec);
      const patch = argValue(spec.args, '--patch');
      assert.equal(typeof patch, 'string');
      assert.equal(await exists(patch ?? ''), true);
      const patchText = await readFile(patch ?? '', 'utf8');
      assert.match(patchText, /- id: llm-pi-ai/);
      assert.match(patchText, /providers:\n\s+deepseek:\n\s+streamIdleTimeoutMs: 1500/);
      const patchEntries = parseYaml(patchText) as Array<{ id: string; config?: Record<string, unknown>; disabled?: boolean }>;
      assert.deepEqual(patchEntries[0], { id: 'agent-default-model', config: { provider: 'deepseek', model: 'rt-dsh' } });
      assert.deepEqual(patchEntries.slice(-5).map((entry) => [entry.id, entry.disabled]), [
        ['tool-subagent', true], ['tool-subagent-fork', true], ['tool-subagent-control', true],
        ['tool-workflow', true], ['user-questions', true],
      ]);
      const idle = patchEntries.find((entry) => entry.id === 'llm-pi-ai')?.config;
      const original = parseYaml(FIXTURE_DSH_CONFIG)[0]?.config as Record<string, unknown>;
      const idleProviders = idle?.providers as Record<string, Record<string, unknown>>;
      const originalProviders = original.providers as Record<string, Record<string, unknown>>;
      assert.deepEqual(idleProviders.deepseek?.models, originalProviders.deepseek?.models);
      assert.equal(idleProviders.deepseek?.streamIdleTimeoutMs, 1500);
      if (process.platform !== 'win32') assert.equal(((await stat(patch ?? '')).mode & 0o777), 0o600);
      throw new Error('spawn exploded');
    },
  }, new DshZstdArchiveVerifier());
  await assert.rejects(
    () => boom.spawnAttempt(attemptCtx(dir, { provider: 'deepseek', streamIdleTimeoutMs: 1_500, prompt: 'boom' })),
    /spawn exploded/,
  );
  assert.equal(patches.length, 1);
  assert.equal(await exists(patches[0] ?? ''), false);

  const runner = new RecordingRunner();
  const driver = new DshHeadlessDriver(discoveryFor(script), runner, new DshZstdArchiveVerifier());
  const ok = await driver.spawnAttempt(attemptCtx(dir, { provider: 'deepseek', streamIdleTimeoutMs: 2_500, prompt: 'MODE=ok' }));
  box.pid(ok.fingerprint.pid);
  const okSpec = runner.launched.at(-1);
  assert.ok(okSpec);
  assert.deepEqual(okSpec.args.slice(0, 3), ['--profile', 'headless', '--patch']);
  assert.ok(okSpec.args.indexOf('--patch') < okSpec.args.indexOf('--json'));
  assert.equal(okSpec.args.at(-1), '-');
  const okPatch = argValue(okSpec.args, '--patch');
  assert.equal(typeof okPatch, 'string');
  assert.match(await readFile(okPatch ?? '', 'utf8'), /streamIdleTimeoutMs: 2500/);
  const okEntries = parseYaml(await readFile(okPatch ?? '', 'utf8')) as Array<{ id: string; config?: Record<string, unknown> }>;
  assert.deepEqual(okEntries[0]?.config, { provider: 'deepseek', model: 'rt-dsh' });
  const okResult = await ok.result;
  assert.equal(okResult.ok, true);
  assert.equal(await exists(okPatch ?? ''), false);

  await mkdir(join(dir, 'hang'));
  const hung = await driver.spawnAttempt(attemptCtx(join(dir, 'hang'), {
    provider: 'deepseek', streamIdleTimeoutMs: 1_250, timeoutMs: 200, prompt: 'MODE=hang',
  }));
  box.pid(hung.fingerprint.pid);
  const hangPatch = argValue(runner.launched.at(-1)?.args ?? [], '--patch');
  assert.equal(await exists(hangPatch ?? ''), true);
  const hangResult = await hung.result;
  assert.equal(hangResult.ok, false);
  assert.equal(hangResult.error_code, 'JOB_TIMEOUT');
  assert.equal(alive(hung.fingerprint.pid), false);
  assert.equal(await exists(hangPatch ?? ''), false);
  for (const patch of [okPatch, hangPatch]) assert.equal(await exists(patch ?? ''), false);
});

test('desktop allowedModels is read by listModels only when a DSH home is configured', async (t) => {
  const box = workspace(t);
  const dir = await box.dir();
  const home = join(dir, 'dsh-home');
  const desktopPath = join(home, 'profiles', 'desktop', 'cordis.patch.yml');
  await mkdir(dirname(desktopPath), { recursive: true });
  await writeFile(desktopPath, `- id: subagent-model-selection-settings
  config:
    allowedModels:
      - { provider: deepseek, model: other-dsh }
`);
  const runner = {
    async runBuffered() { return { ...baseExit(), stdout: FIXTURE_DSH_CONFIG, stderr: '', exitCode: 0 }; },
    async spawn() { throw new Error('listModels must not spawn an attempt'); },
  };
  const withDesktopPolicy = new DshHeadlessDriver(discoveryFor('/fake/dsh'), runner, new DshZstdArchiveVerifier(), home);
  const catalog = await withDesktopPolicy.listModels();
  assert.deepEqual(catalog.models.map((item) => item.channel), ['deepseek/other-dsh']);
  const nonAllowlisted = (catalog as typeof catalog & { readonly non_allowlisted_models?: readonly { channel: string }[] }).non_allowlisted_models;
  assert.deepEqual(nonAllowlisted?.map((item) => item.channel), ['deepseek/rt-dsh']);
  assert.deepEqual(catalog.non_allowlisted_summary, ['deepseek/rt-dsh: not allowlisted']);

  const isolated = new DshHeadlessDriver(discoveryFor('/fake/dsh'), runner, new DshZstdArchiveVerifier());
  assert.deepEqual((await isolated.listModels()).models.map((item) => item.channel), ['deepseek/rt-dsh', 'deepseek/other-dsh']);
});

test('CLI errors do not claim progress and encoded-cwd session archives fail closed on ambiguity', async (t) => {
  const box = workspace(t);
  const dir = await box.dir();
  const script = await fixtureScript(dir);
  const driver = new DshHeadlessDriver(discoveryFor(script), new CrossPlatformProcessRunner(), new DshZstdArchiveVerifier());
  const rejected = await driver.spawnAttempt(attemptCtx(dir, { prompt: 'MODE=unknown-option' }));
  box.pid(rejected.fingerprint.pid);
  const rejectedResult = await rejected.result;
  assert.equal(rejectedResult.ok, false);
  assert.equal(rejectedResult.error_code, 'INVALID_REQUEST');
  assert.equal(rejectedResult.progress_made, false);
  assert.equal(rejectedResult.side_effect_evidence.kind, 'rejected_before_turn');

  const home = join(dir, 'dsh-home');
  const sessions = join(home, 'sessions');
  const encodedCwd = Buffer.from(dir, 'utf8').toString('base64url');
  const sessionDir = join(sessions, encodedCwd, 'sid-ok');
  const archivePath = join(sessionDir, 'session.v4.jsonl.zstd');
  await mkdir(sessionDir, { recursive: true });
  await writeFile(archivePath, twoFrameArchive());
  const symlinkDir = join(sessions, 'symlinked');
  await mkdir(symlinkDir);
  await symlink(sessionDir, join(symlinkDir, 'sid-ok'));

  const homeDriver = new DshHeadlessDriver(discoveryFor(script), new CrossPlatformProcessRunner(), new DshZstdArchiveVerifier(), home);
  const nested = await homeDriver.spawnAttempt(attemptCtx(dir, { prompt: 'MODE=nested-session' }));
  box.pid(nested.fingerprint.pid);
  const nestedResult = await nested.result;
  assert.equal(nestedResult.ok, true);
  assert.equal(nestedResult.session_id, 'sid-ok');
  assert.equal(nestedResult.final_answer, 'nested answer');
  assert.equal(nestedResult.side_effect_evidence.kind, 'archive_verified');

  const legacyHome = join(dir, 'legacy-home');
  const legacyArchive = join(legacyHome, 'sessions', 'sid-ok', 'session.v4.jsonl.zstd');
  await mkdir(dirname(legacyArchive), { recursive: true });
  await writeFile(legacyArchive, twoFrameArchive());
  const legacyDriver = new DshHeadlessDriver(discoveryFor(script), new CrossPlatformProcessRunner(), new DshZstdArchiveVerifier(), legacyHome);
  const legacy = await legacyDriver.spawnAttempt(attemptCtx(dir, { prompt: 'MODE=nested-session' }));
  box.pid(legacy.fingerprint.pid);
  assert.equal((await legacy.result).side_effect_evidence.kind, 'archive_verified', 'legacy sessions/<sid> layout remains supported');

  const duplicate = join(sessions, 'another-encoded-cwd', 'sid-ok', 'session.v4.jsonl.zstd');
  await mkdir(dirname(duplicate), { recursive: true });
  await writeFile(duplicate, twoFrameArchive());
  const ambiguous = await homeDriver.spawnAttempt(attemptCtx(dir, { prompt: 'MODE=nested-session' }));
  box.pid(ambiguous.fingerprint.pid);
  const ambiguousResult = await ambiguous.result;
  assert.equal(ambiguousResult.ok, true);
  assert.equal(ambiguousResult.side_effect_evidence.kind, 'stream_terminated', 'multiple real matches suppress archive adoption');
});

test('verified multi-frame archive admits a writable 429 into BackoffR; a truncated archive does not', async (t) => {
  const box = workspace(t);
  const dir = await box.dir();
  const script = await fixtureScript(dir);
  const full = twoFrameArchive();
  const goodArchive = join(dir, 'good', 'session.v4.jsonl.zstd');
  const badArchive = join(dir, 'bad', 'session.v4.jsonl.zstd');
  await mkdir(dirname(goodArchive), { recursive: true });
  await mkdir(dirname(badArchive), { recursive: true });
  await writeFile(goodArchive, full);
  await writeFile(badArchive, full.subarray(0, full.length - 6));

  const observedLogs: Array<{ stream: string; text: string }> = [];
  const direct = new DshHeadlessDriver(discoveryFor(script), new CrossPlatformProcessRunner(), new DshZstdArchiveVerifier());
  const goodDirect = await direct.spawnAttempt(attemptCtx(join(dir, 'good'), {
    prompt: `MODE=rate ARCHIVE=${goodArchive}`,
    onLog: (entry) => observedLogs.push(entry),
  }));
  box.pid(goodDirect.fingerprint.pid);
  const goodOutcome = await goodDirect.result;
  assert.equal(goodOutcome.ok, false);
  assert.equal(goodOutcome.error_code, 'RATE_LIMIT');
  assert.ok(observedLogs.some((entry) => entry.stream === 'stdout'));
  assert.ok(observedLogs.some((entry) => entry.stream === 'stderr' && entry.text.includes('HTTP 429')));
  assert.equal(goodOutcome.side_effect_evidence.kind, 'archive_verified');
  assert.equal(goodOutcome.side_effect_evidence.tool_call_count, 0);
  assert.equal(goodOutcome.side_effect_evidence.archive_check?.checksum_verified, true);
  assert.equal(goodOutcome.side_effect_evidence.archive_check?.terminator_found, true);
  assert.ok((goodOutcome.side_effect_evidence.archive_check?.frames ?? 0) >= 2);
  assert.equal(canEnterBackoffR({
    readonlyTier: 1, permissionMode: 'workspace-write', evidence: goodOutcome.side_effect_evidence,
  }).allowed, true);

  const liveToolLogs: Array<{ stream: string; text: string }> = [];
  const liveTool = await direct.spawnAttempt(attemptCtx(join(dir, 'good-live-tool'), {
    prompt: `MODE=rate-live-tool ARCHIVE=${goodArchive}`,
    onLog: (entry) => liveToolLogs.push(entry),
  }));
  box.pid(liveTool.fingerprint.pid);
  const liveToolOutcome = await liveTool.result;
  assert.ok(liveToolLogs.some((entry) => entry.text.includes('toolcall')), JSON.stringify(liveToolLogs));
  assert.equal(liveToolOutcome.side_effect_evidence.tool_call_count, 1);
  assert.equal(liveToolOutcome.side_effect_evidence.kind, 'none');
  assert.equal(canEnterBackoffR({
    readonlyTier: 1, permissionMode: 'workspace-write', evidence: liveToolOutcome.side_effect_evidence,
  }).allowed, false);

  const badDirect = await direct.spawnAttempt(attemptCtx(join(dir, 'bad'), {
    prompt: `MODE=rate ARCHIVE=${badArchive}`,
  }));
  box.pid(badDirect.fingerprint.pid);
  const badOutcome = await badDirect.result;
  assert.equal(badOutcome.error_code, 'RATE_LIMIT');
  assert.equal(badOutcome.side_effect_evidence.kind, 'none');
  assert.equal(canEnterBackoffR({
    readonlyTier: 1, permissionMode: 'workspace-write', evidence: badOutcome.side_effect_evidence,
  }).allowed, false);

  const home = resolveHomePaths(join(dir, 'home'));
  const store = new YamlConfigStore(home);
  const configStore: IConfigStore = {
    get configPath() { return store.configPath; },
    async load(): Promise<SadockConfig> {
      const base = await store.load();
      return {
        ...base,
        global_max_concurrent: 4,
        strict_hard_sandbox: false,
        auto_resume: { ...base.auto_resume, enabled: true, max_track_a_rounds: 1, max_track_b_retries: 1 },
        allowlist: [{ engine: 'dsh', model: 'rt-dsh', display_name: 'RT', channel: 'dsh-rt', enabled: true, max_effort: 'high' }],
        channels: { 'dsh-rt': { max_concurrent: 4, stream_idle_timeout_sec: 2 } },
        engines_bin: { dsh: script },
      };
    },
    saveUiPatch: (version, patch) => store.saveUiPatch(version, patch),
    setEngineBin: (engine, path) => store.setEngineBin(engine, path),
    toUiView: (config, engines) => store.toUiView(config, engines),
  };
  const recorder = new RecordingRunner();
  const driver = new DshHeadlessDriver(discoveryFor(script), recorder, new DshZstdArchiveVerifier());
  const { orchestrator } = createSadockOrchestrator({ homePaths: home, configStore, drivers: [driver] });
  t.after(async () => { await orchestrator.shutdown(); });
  const dispatched = await orchestrator.dispatchInternal({
    trust: { host: 'legacy', env_depth: 0 },
    wait_timeout_sec: 0,
    tasks: [
      {
        name: 'good-writer', engine: 'dsh', model: 'rt-dsh', cwd: join(dir, 'good'),
        permission_mode: 'workspace-write', idempotency_key: 'good-key', write_paths: [join(dir, 'good')],
        auto_resume: true, prompt: `MODE=rate ARCHIVE=${goodArchive}`,
      },
      {
        name: 'bad-writer', engine: 'dsh', model: 'rt-dsh', cwd: join(dir, 'bad'),
        permission_mode: 'workspace-write', idempotency_key: 'bad-key', write_paths: [join(dir, 'bad')],
        auto_resume: true, prompt: `MODE=rate ARCHIVE=${badArchive}`,
      },
    ],
  });
  const [goodId, badId] = dispatched.jobs.map((job) => job.job_id) as [string, string];
  const statusOf = async (id: string): Promise<string> =>
    (await orchestrator.wait({ job_ids: [id], wait_timeout_sec: 0 })).jobs[0]?.status ?? 'missing';
  const waitStatus = async (id: string, accept: (status: string) => boolean): Promise<string> => {
    const start = Date.now();
    let status = 'missing';
    while (Date.now() - start < 8_000) {
      status = await statusOf(id);
      if (accept(status)) return status;
      await delay(30);
    }
    return status;
  };
  assert.equal(await waitStatus(goodId, (status) => status === 'backoff_r'), 'backoff_r');
  const goodDetail = await orchestrator.detail({ job_id: goodId, sections: ['attempts'] });
  const goodAttempt = goodDetail.attempts?.[0];
  assert.equal(goodAttempt?.error_code, 'RATE_LIMIT');
  assert.equal(goodAttempt?.retry_class, 'backoff_r');
  assert.equal(goodAttempt?.side_effect_evidence.kind, 'archive_verified');
  assert.equal(goodAttempt?.side_effect_evidence.tool_call_count, 0);
  assert.equal(goodAttempt?.side_effect_evidence.archive_check?.checksum_verified, true);
  assert.equal(goodAttempt?.side_effect_evidence.archive_check?.terminator_found, true);
  assert.ok((goodAttempt?.side_effect_evidence.archive_check?.frames ?? 0) >= 2);

  const badStatus = await waitStatus(badId, (status) => status === 'failed' || status === 'retry_b');
  assert.notEqual(badStatus, 'backoff_r');
  assert.ok(badStatus === 'failed' || badStatus === 'retry_b', `truncated archive must not enter BackoffR, got ${badStatus}`);
  const badDetail = await orchestrator.detail({ job_id: badId, sections: ['attempts'] });
  assert.notEqual(badDetail.attempts?.at(-1)?.side_effect_evidence.kind, 'archive_verified');
  assert.notEqual(badDetail.attempts?.at(-1)?.retry_class, 'backoff_r');

  const patches = recorder.launched.map((spec) => argValue(spec.args, '--patch')).filter((path): path is string => path !== undefined);
  assert.ok(patches.length >= 2);
  for (const patch of patches) assert.equal(await exists(patch), false, `patch left behind: ${patch}`);
});

test('DshHeadlessDriver fail-closes zero-side-effect evidence after turn_start or mismatched archive session_id', async (t) => {
  const box = workspace(t);
  const dir = await box.dir();
  const fakeDsh = join(dir, 'dsh-turn-start');
  await writeExec(fakeDsh, `#!/usr/bin/env node
const lines = [
  { type: 'session', sessionId: 'sid-real' },
  { type: 'status', phase: 'turn_start' },
];
for (const l of lines) process.stdout.write(JSON.stringify(l) + '\\n');
process.stderr.write('429 rate_limit_exceeded\\n');
process.exit(1);
`);
  const driver = new DshHeadlessDriver(
    { async discover() { return { engine: 'dsh', available: true, source: 'env', readonly_tier: 1, resolved_bin: fakeDsh }; } },
    new CrossPlatformProcessRunner(),
    new DshZstdArchiveVerifier(),
    join(dir, 'no-dsh-home'),
  );
  const handle = await driver.spawnAttempt(attemptCtx(dir));
  const outcome = await handle.result;
  assert.equal(outcome.ok, false);
  assert.equal(outcome.error_code, 'RATE_LIMIT');
  assert.equal(outcome.side_effect_evidence.kind, 'none', 'turn_start must prevent rejected_before_turn');

  const mismatchedArchive = join(dir, 'mismatch.v4.jsonl.zstd');
  await writeFile(mismatchedArchive, twoFrameArchive()); // session_id is "sid-ok"
  const fakeMismatch = join(dir, 'dsh-mismatch');
  await writeExec(fakeMismatch, `#!/usr/bin/env node
process.stdout.write(JSON.stringify({ type: 'session', sessionId: 'sid-other', archive_path: ${JSON.stringify(mismatchedArchive)} }) + '\\n');
process.stdout.write(JSON.stringify({ type: 'final', text: 'ok', reason: { kind: 'completed' } }) + '\\n');
process.exit(0);
`);
  const mismatchDriver = new DshHeadlessDriver(
    { async discover() { return { engine: 'dsh', available: true, source: 'env', readonly_tier: 1, resolved_bin: fakeMismatch }; } },
    new CrossPlatformProcessRunner(),
    new DshZstdArchiveVerifier(),
  );
  const mismatchHandle = await mismatchDriver.spawnAttempt(attemptCtx(dir));
  const mismatchOutcome = await mismatchHandle.result;
  assert.equal(mismatchOutcome.ok, false);
  assert.match(mismatchOutcome.error_message ?? '', /session_id_mismatch/);
  assert.equal(mismatchOutcome.side_effect_evidence.kind, 'none');
});

test('DSH apply_patch modified_files extraction works in both live JSONL stream and .zstd session archives without git-status false positives', async () => {
  const cwd = '/Users/example/project';
  const windowsCwd = String.raw`C:\Users\example\project`;
  assert.equal(normalizeModifiedPath('src/ui/views/channels-view.tsx', windowsCwd),
    String.raw`C:\Users\example\project\src\ui\views\channels-view.tsx`);
  assert.equal(normalizeModifiedPath(String.raw`src\ui\views\channels-view.tsx`, windowsCwd),
    String.raw`C:\Users\example\project\src\ui\views\channels-view.tsx`);
  assert.equal(normalizeModifiedPath('C:/Users/example/project/src/ui/views/channels-view.tsx', windowsCwd),
    String.raw`C:\Users\example\project\src\ui\views\channels-view.tsx`);
  assert.equal(normalizeModifiedPath('C:src/ui/views/channels-view.tsx', windowsCwd),
    String.raw`C:\Users\example\project\src\ui\views\channels-view.tsx`);
  assert.equal(normalizeModifiedPath('D:relative.ts', windowsCwd), 'D:relative.ts');
  assert.equal(normalizeModifiedPath('/Users/example/project/src/file.ts', windowsCwd), '/Users/example/project/src/file.ts');
  const streamState = createDshStreamState();
  for (const event of [
    { type: 'session', sessionId: 'session-patch-1', cwd },
    {
      type: 'tool_call',
      callId: 'c-git',
      tool: 'bash',
      input: { command: 'git status --short' },
    },
    {
      type: 'tool_result',
      callId: 'c-git',
      status: 'completed',
      result: ' M unrelated/dirty-file.ts\n M package.json',
    },
    {
      type: 'tool_call',
      callId: 'c-patch',
      tool: 'apply_patch',
      input: {
        patchText: [
          '*** Begin Patch',
          '*** Update File: src/ui/views/channels-view.tsx',
          '@@',
          '*** Add File: src/ui/views/new-helper.ts',
          '*** End Patch',
        ].join('\n'),
      },
    },
    {
      type: 'tool_result',
      callId: 'c-patch',
      status: 'completed',
      result: [
        'Success. Updated the following files:',
        `M ${cwd}/src/ui/views/channels-view.tsx`,
        `A ${cwd}/src/ui/views/new-helper.ts`,
      ].join('\n'),
    },
    { type: 'final', sessionId: 'session-patch-1', reason: { kind: 'completed' }, text: 'done' },
  ]) {
    parseDshJsonLine(streamState, JSON.stringify(event));
  }

  assert.deepEqual(streamState.modified_files, [
    `${cwd}/src/ui/views/channels-view.tsx`,
    `${cwd}/src/ui/views/new-helper.ts`,
  ]);

  const archivePayload = [
    JSON.stringify({ type: 'session', sessionId: 'session-patch-1', cwd }),
    JSON.stringify({
      type: 'tool_call',
      tool: 'apply_patch',
      input: { patchText: '*** Begin Patch\n*** Update File: src/engines/dsh-protocol.ts\n*** End Patch' },
    }),
    JSON.stringify({ type: 'turn_end', status: 'completed', result: 'ok' }),
  ].join('\n') + '\n';
  const zstdBuffer = zstdCompressSync(Buffer.from(archivePayload, 'utf8'), { params: ZSTD_PARAMS });
  const verifier = new DshZstdArchiveVerifier();
  const verified = await verifier.verifyBuffer(zstdBuffer);
  assert.equal(verified.verified, true);
  assert.deepEqual(verified.modified_files, [`${cwd}/src/engines/dsh-protocol.ts`]);
});

test('Windows PowerShell wrapper explicitly uses text output to keep stderr free of CLIXML progress records', async () => {
  const source = await readFile(new URL('../../../src/engines/process-runner.ts', import.meta.url), 'utf8');
  assert.match(source, /\$ProgressPreference = 'SilentlyContinue'/);
  assert.match(source, /'-OutputFormat', 'Text', '-EncodedCommand'/);
});
