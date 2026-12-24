import crossSpawn from 'cross-spawn';
import { execFile } from 'node:child_process';
import { mkdir, createWriteStream } from 'node:fs';
import { once } from 'node:events';
import { dirname } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { promisify } from 'node:util';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import type { ProcessFingerprint } from '../shared/types.js';
import { captureProcessFingerprint, isProcessFingerprintAlive } from '../storage/process-fingerprint.js';
import type {
  BufferedProcessResult,
  IProcessRunner,
  ManagedProcessExit,
  ManagedProcessHandle,
  ManagedProcessSpec,
  ProcessCleanupStrategy,
} from './contracts.js';

const mkdirAsync = promisify(mkdir);
const execFileAsync = promisify(execFile);
const MAX_TAIL_BYTES = 16 * 1024;
const MAX_LINE_CHARS = 1024 * 1024;

type FingerprintCapture = (pid: number) => Promise<ProcessFingerprint | undefined>;
type CaptureBuffers = { stdout: Buffer[]; stderr: Buffer[]; stdoutBytes: number; stderrBytes: number; maxBytes: number };
type CachedChildOutput = {
  stdout: Buffer[];
  stderr: Buffer[];
  exit?: { code: number | null; signal: NodeJS.Signals | null };
  close?: { code: number | null; signal: NodeJS.Signals | null };
  hadError: boolean;
};
type PendingChildCapture = {
  take(): CachedChildOutput;
  waitForClose(): Promise<void>;
};
type SpawnState = {
  child: ChildProcess;
  pid: number;
  fingerprint: ProcessFingerprint;
  cleanupStrategy: ProcessCleanupStrategy;
  pending?: PendingChildCapture;
  stripHandshake?: boolean;
};
type WindowsHandshake = { pid: number; strategy: ProcessCleanupStrategy };
type LineAccumulator = { push(chunk: Buffer): void; flush(): void };
async function queryPosixPids(flag: '-P' | '-g', id: number): Promise<number[]> {
  try {
    const { stdout } = await execFileAsync('/usr/bin/pgrep', [flag, String(id)], { timeout: 5_000 });
    return stdout.split(/\r?\n/).map((line) => Number(line.trim())).filter((pid) => Number.isSafeInteger(pid) && pid > 1);
  } catch {
    // pgrep exits nonzero for an empty result and can be unavailable in restricted environments.
    return [];
  }
}

async function processDescendants(rootPid: number): Promise<number[]> {
  const parents = [rootPid];
  const descendants = new Set<number>();
  while (parents.length > 0) {
    const parent = parents.shift()!;
    for (const pid of await queryPosixPids('-P', parent)) {
      if (pid === rootPid || descendants.has(pid)) continue;
      descendants.add(pid);
      parents.push(pid);
    }
  }
  return [...descendants];
}

function signalPid(pid: number, signal: NodeJS.Signals): void {
  try { process.kill(pid, signal); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
}

function signalPosixGroup(pid: number, signal: NodeJS.Signals): void {
  try { process.kill(-pid, signal); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
}

function finishLog(stream: ReturnType<typeof createWriteStream> | undefined): Promise<void> {
  if (!stream || stream.writableFinished || stream.destroyed) return Promise.resolve();
  return new Promise((resolveFinish) => {
    const done = (): void => {
      stream.off('finish', done);
      stream.off('error', done);
      resolveFinish();
    };
    stream.once('finish', done);
    stream.once('error', done);
  });
}

function bufferChildOutput(child: ChildProcess): PendingChildCapture {
  const cached: CachedChildOutput = { stdout: [], stderr: [], hadError: false };
  let closed = false;
  let resolveClosed!: () => void;
  const closePromise = new Promise<void>((resolveClose) => { resolveClosed = resolveClose; });
  const stdout = (chunk: Buffer | string): void => { cached.stdout.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)); };
  const stderr = (chunk: Buffer | string): void => { cached.stderr.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)); };
  const onExit = (code: number | null, signal: NodeJS.Signals | null): void => { cached.exit = { code, signal }; };
  const onClose = (code: number | null, signal: NodeJS.Signals | null): void => {
    cached.close = { code, signal };
    closed = true;
    resolveClosed();
  };
  const onError = (): void => { cached.hadError = true; };
  child.stdout?.on('data', stdout);
  child.stderr?.on('data', stderr);
  child.on('exit', onExit);
  child.on('close', onClose);
  child.on('error', onError);
  return {
    take() {
      child.stdout?.off('data', stdout);
      child.stderr?.off('data', stderr);
      child.off('exit', onExit);
      child.off('close', onClose);
      child.off('error', onError);
      return cached;
    },
    waitForClose() { return closed ? Promise.resolve() : closePromise; },
  };
}

const WINDOWS_JOB_WRAPPER = String.raw`
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'
$payload = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('__SADOCK_PAYLOAD__')) | ConvertFrom-Json
$job = [IntPtr]::Zero
$useJob = $false
try {
  Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Threading.Tasks;
using System.Runtime.InteropServices;
public static class SadockJob {
 [StructLayout(LayoutKind.Sequential)] public struct IoCounters { public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount, ReadTransferCount, WriteTransferCount, OtherTransferCount; }
 [StructLayout(LayoutKind.Sequential)] public struct BasicLimit { public long PerProcessUserTimeLimit, PerJobUserTimeLimit; public uint LimitFlags; public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize; public uint ActiveProcessLimit; public UIntPtr Affinity; public uint PriorityClass, SchedulingClass; }
 [StructLayout(LayoutKind.Sequential)] public struct ExtendedLimit { public BasicLimit BasicLimitInformation; public IoCounters IoInfo; public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed; }
 [DllImport("kernel32.dll", CharSet=CharSet.Unicode)] public static extern IntPtr CreateJobObject(IntPtr security, string name);
 [DllImport("kernel32.dll", SetLastError=true)] public static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref ExtendedLimit info, uint length);
 [DllImport("kernel32.dll", SetLastError=true)] public static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
 [DllImport("kernel32.dll", SetLastError=true)] public static extern bool CloseHandle(IntPtr handle);
 public static bool Configure(IntPtr job) { var info = new ExtendedLimit(); info.BasicLimitInformation.LimitFlags = 0x2000; return SetInformationJobObject(job, 9, ref info, (uint)Marshal.SizeOf(typeof(ExtendedLimit))); }
 public static Task Pump(Stream input, Stream output) { return Task.Run(() => { var buf = new byte[4096]; int n; while ((n = input.Read(buf, 0, buf.Length)) > 0) { output.Write(buf, 0, n); output.Flush(); } }); }
 public static Task PumpInput(Stream input, Stream output, TextWriter closeAfter) { return Task.Run(() => { try { var buf = new byte[4096]; int n; while ((n = input.Read(buf, 0, buf.Length)) > 0) { output.Write(buf, 0, n); output.Flush(); } } catch {} finally { closeAfter.Close(); } }); }
}
'@
  $job = [SadockJob]::CreateJobObject([IntPtr]::Zero, $null)
  if ($job -ne [IntPtr]::Zero -and [SadockJob]::Configure($job)) { $useJob = $true }
} catch { $useJob = $false }
function Quote-Arg([string]$value) {
  if ($value.Length -gt 0 -and $value -notmatch '[\s"]') { return $value }
  $builder = New-Object Text.StringBuilder
  [void]$builder.Append('"'); $slashes = 0
  foreach ($char in $value.ToCharArray()) {
    if ($char -eq '\') { $slashes++; continue }
    if ($char -eq '"') { [void]$builder.Append(('\' * (2 * $slashes + 1))); [void]$builder.Append('"'); $slashes = 0; continue }
    if ($slashes) { [void]$builder.Append(('\' * $slashes)); $slashes = 0 }
    [void]$builder.Append($char)
  }
  if ($slashes) { [void]$builder.Append(('\' * (2 * $slashes))) }
  [void]$builder.Append('"'); return $builder.ToString()
}
$psi = New-Object Diagnostics.ProcessStartInfo
$command = [string]$payload.command
$commandArgs = @($payload.args | ForEach-Object { [string]$_ })
if ($command -match '\.(cmd|bat)$') {
  $cmdLine = (Quote-Arg $command) + ' ' + (($commandArgs | ForEach-Object { Quote-Arg $_ }) -join ' ')
  $psi.FileName = $env:ComSpec
  $psi.Arguments = '/d /s /c "' + $cmdLine + '"'
} else {
  $psi.FileName = $command
  $psi.Arguments = (($commandArgs | ForEach-Object { Quote-Arg $_ }) -join ' ')
}
$psi.WorkingDirectory = [string]$payload.cwd
$psi.UseShellExecute = $false
$psi.CreateNoWindow = $true
$psi.RedirectStandardInput = $true; $psi.RedirectStandardOutput = $true; $psi.RedirectStandardError = $true
foreach ($key in $payload.env.PSObject.Properties.Name) { $psi.EnvironmentVariables[$key] = [string]$payload.env.$key }
$proc = New-Object Diagnostics.Process
$proc.StartInfo = $psi
if (-not $proc.Start()) { exit 127 }
if ($useJob -and -not [SadockJob]::AssignProcessToJobObject($job, $proc.Handle)) { [void][SadockJob]::CloseHandle($job); $job = [IntPtr]::Zero; $useJob = $false }
if ($useJob) { [Console]::Out.WriteLine('__SADOCK_PROCESS__:job:' + $proc.Id) } else { [Console]::Out.WriteLine('__SADOCK_PROCESS__:taskkill:' + $proc.Id) }
[Console]::Out.Flush()
$stdin = [Console]::OpenStandardInput(); $stdout = [Console]::OpenStandardOutput(); $stderr = [Console]::OpenStandardError()
$copyIn = [SadockJob]::PumpInput($stdin, $proc.StandardInput.BaseStream, $proc.StandardInput)
$copyOut = [SadockJob]::Pump($proc.StandardOutput.BaseStream, $stdout)
$copyErr = [SadockJob]::Pump($proc.StandardError.BaseStream, $stderr)
$proc.WaitForExit()
if (-not $useJob) {
  try {
    $pending = New-Object 'System.Collections.Generic.Queue[int]'
    $descendants = New-Object 'System.Collections.Generic.HashSet[int]'
    $pending.Enqueue($proc.Id)
    while ($pending.Count -gt 0) {
      $parentId = $pending.Dequeue()
      $children = Get-CimInstance Win32_Process -Filter "ParentProcessId = $parentId" -ErrorAction SilentlyContinue
      foreach ($childProcess in $children) {
        $childId = [int]$childProcess.ProcessId
        if ($childId -ne $PID -and $descendants.Add($childId)) { $pending.Enqueue($childId) }
      }
    }
    foreach ($descendantId in $descendants) {
      Stop-Process -Id $descendantId -Force -ErrorAction SilentlyContinue
    }
  } catch { }
}
if ($job -ne [IntPtr]::Zero) { [void][SadockJob]::CloseHandle($job); $job = [IntPtr]::Zero }
try { $copyOut.Wait(); $copyErr.Wait(); $copyIn.Wait() } catch {}
$code = $proc.ExitCode
$proc.Dispose()
exit $code
`;

function encodedWrapper(command: string, args: readonly string[], cwd: string, env: Readonly<Record<string, string>>): string {
  const payload = Buffer.from(JSON.stringify({ command, args, cwd, env }), 'utf8').toString('base64');
  const script = WINDOWS_JOB_WRAPPER.replace('__SADOCK_PAYLOAD__', payload);
  return Buffer.from(script, 'utf16le').toString('base64');
}

function addTail(previous: Buffer, chunk: Buffer): Buffer {
  if (chunk.length >= MAX_TAIL_BYTES) return chunk.subarray(chunk.length - MAX_TAIL_BYTES);
  const joined = Buffer.concat([previous, chunk]);
  return joined.length > MAX_TAIL_BYTES ? joined.subarray(joined.length - MAX_TAIL_BYTES) : joined;
}

function captureLimited(buffers: CaptureBuffers | undefined, key: 'stdout' | 'stderr', chunk: Buffer): void {
  if (!buffers) return;
  const bytesKey = key === 'stdout' ? 'stdoutBytes' : 'stderrBytes';
  const remaining = Math.max(0, buffers.maxBytes - buffers[bytesKey]);
  if (!remaining) return;
  const retained = chunk.subarray(0, remaining);
  if (retained.length) {
    buffers[key].push(retained);
    buffers[bytesKey] += retained.length;
  }
}

function makeLineHandler(callback: ((line: string, truncated?: boolean) => void) | undefined): LineAccumulator {
  const decoder = new StringDecoder('utf8');
  let pending = '';
  const emitBounded = (final: boolean): void => {
    while (pending.length >= MAX_LINE_CHARS || (final && pending.length > 0)) {
      const length = pending.length >= MAX_LINE_CHARS ? MAX_LINE_CHARS : pending.length;
      const segment = pending.slice(0, length);
      pending = pending.slice(length);
      callback?.(segment.replace(/\r$/, ''), true);
    }
  };
  const consume = (text: string): void => {
    pending += text;
    for (;;) {
      const newline = pending.indexOf('\n');
      if (newline === -1) break;
      if (newline >= MAX_LINE_CHARS) {
        const segment = pending.slice(0, MAX_LINE_CHARS);
        pending = pending.slice(MAX_LINE_CHARS);
        callback?.(segment, true);
        continue;
      }
      let line = pending.slice(0, newline);
      pending = pending.slice(newline + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      callback?.(line);
    }
    emitBounded(false);
  };
  return {
    push(chunk) {
      if (callback) consume(decoder.write(chunk));
    },
    flush() {
      if (!callback) return;
      consume(decoder.end());
      emitBounded(true);
    },
  };
}

function quotePowerShellPayload(command: string, args: readonly string[], cwd: string, env: Readonly<Record<string, string>>): string {
  return encodedWrapper(command, args, cwd, env);
}

export class CrossPlatformProcessRunner implements IProcessRunner {
  readonly #captureFingerprint: FingerprintCapture;

  constructor(captureFingerprint: FingerprintCapture = captureProcessFingerprint) {
    this.#captureFingerprint = captureFingerprint;
  }

  async spawn(spec: ManagedProcessSpec): Promise<ManagedProcessHandle> {
    return this.#launch(spec);
  }

  async runBuffered(
    spec: Omit<ManagedProcessSpec, 'logPaths'> & { readonly maxBytes?: number | undefined },
  ): Promise<BufferedProcessResult> {
    const maxBytes = Number.isSafeInteger(spec.maxBytes) && (spec.maxBytes ?? 0) >= 0 ? spec.maxBytes ?? 0 : 16 * 1024 * 1024;
    const capture: CaptureBuffers = { stdout: [], stderr: [], stdoutBytes: 0, stderrBytes: 0, maxBytes };
    const { maxBytes: _maxBytes, ...processSpec } = spec;
    const handle = await this.#launch(processSpec, capture);
    const exit = await handle.exit;
    return {
      ...exit,
      stdout: Buffer.concat(capture.stdout).toString('utf8'),
      stderr: Buffer.concat(capture.stderr).toString('utf8'),
    };
  }

  async #launch(spec: ManagedProcessSpec, capture?: CaptureBuffers): Promise<ManagedProcessHandle> {
    if (spec.logPaths) {
      await Promise.all([
        mkdirAsync(dirname(spec.logPaths.stdout), { recursive: true }),
        mkdirAsync(dirname(spec.logPaths.stderr), { recursive: true }),
      ]);
    }
    const startedAt = Date.now();
    const env = { ...process.env, ...spec.env };
    const windows = process.platform === 'win32';
    const options: SpawnOptions = {
      cwd: spec.cwd,
      env,
      detached: !windows,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    };
    let child: ChildProcess;
    let cleanupStrategy: ProcessCleanupStrategy = windows ? 'win32-taskkill' : 'posix-pgid';
    if (windows) {
      try {
        const encoded = quotePowerShellPayload(spec.command, spec.args, spec.cwd, spec.env ?? {});
        child = crossSpawn('powershell.exe', [
          '-NoLogo', '-NoProfile', '-NonInteractive', '-OutputFormat', 'Text', '-EncodedCommand', encoded,
        ], options);
        const pending = bufferChildOutput(child);
        const state = await this.#waitForWindowsHandshake(child);
        if (state) {
          cleanupStrategy = state.strategy;
          const fingerprint = await this.#fingerprint(state.pid);
          return this.#buildHandle({
            child, pid: state.pid, fingerprint, cleanupStrategy, pending, stripHandshake: true,
          }, spec, startedAt, capture);
        }
        // PowerShell / Job Objects may be unavailable (e.g. constrained language mode).
        try { child.kill('SIGKILL'); } catch { /* already exited */ }
        await pending.waitForClose();
      } catch {
        // Fall back to cross-spawn's native .cmd shim support.
      }
      child = crossSpawn(spec.command, [...spec.args], options);
      cleanupStrategy = 'win32-taskkill';
    } else {
      child = crossSpawn(spec.command, [...spec.args], options);
    }
    const pending = bufferChildOutput(child);
    const pid = child.pid;
    if (!pid) throw new Error(`Failed to start process: ${spec.command}`);
    const fingerprint = await this.#fingerprint(pid);
    return this.#buildHandle({ child, pid, fingerprint, cleanupStrategy, pending }, spec, startedAt, capture);
  }

  async #waitForWindowsHandshake(child: ChildProcess): Promise<WindowsHandshake | undefined> {
    return new Promise((resolveHandshake) => {
      let firstLineBuffer = Buffer.alloc(0);
      let settled = false;
      const finish = (value: WindowsHandshake | undefined) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.stdout?.off('data', onData);
        child.off('close', onClose);
        child.off('error', onClose);
        resolveHandshake(value);
      };
      const onData = (raw: Buffer | string) => {
        firstLineBuffer = Buffer.concat([firstLineBuffer, Buffer.isBuffer(raw) ? raw : Buffer.from(raw)]);
        const newline = firstLineBuffer.indexOf(0x0a);
        if (newline < 0) return;
        const firstLine = firstLineBuffer.subarray(0, newline).toString('utf8').trim();
        const match = /^__SADOCK_PROCESS__:(job|taskkill):(\d+)$/.exec(firstLine);
        finish(match ? {
          pid: Number(match[2]),
          strategy: match[1] === 'job' ? 'win32-job-object' : 'win32-taskkill',
        } : undefined);
      };
      const onClose = () => finish(undefined);
      const timer = setTimeout(() => finish(undefined), 5_000);
      child.stdout?.on('data', onData);
      child.once('close', onClose);
      child.once('error', onClose);
    });
  }

  async #fingerprint(pid: number): Promise<ProcessFingerprint> {
    try {
      return (await this.#captureFingerprint(pid)) ?? { pid, process_start_time: Date.now() };
    } catch {
      return { pid, process_start_time: Date.now() };
    }
  }

  #buildHandle(
    state: SpawnState,
    spec: ManagedProcessSpec,
    startedAt: number,
    capture?: CaptureBuffers,
  ): ManagedProcessHandle {
    const { child } = state;
    let stdoutTail: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    let stderrTail: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    const stdoutLine = makeLineHandler(spec.onStdoutLine);
    const stderrLine = makeLineHandler(spec.onStderrLine);
    const stdoutLog = spec.logPaths ? createWriteStream(spec.logPaths.stdout, { flags: 'a' }) : undefined;
    const stderrLog = spec.logPaths ? createWriteStream(spec.logPaths.stderr, { flags: 'a' }) : undefined;
    stdoutLog?.on('error', () => undefined);
    stderrLog?.on('error', () => undefined);
    let timedOut = false;
    let stoppedByCaller = false;
    let stopPromise: Promise<void> | undefined;
    let exitCode: number | null = null;
    let exitSignal: NodeJS.Signals | null = null;
    let processExited = false;
    let resolveExit!: (exit: ManagedProcessExit) => void;
    const exit = new Promise<ManagedProcessExit>((resolveExitPromise) => { resolveExit = resolveExitPromise; });

    const consumeStdout = (raw: Buffer | string): void => {
      const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
      stdoutLog?.write(chunk);
      stdoutTail = addTail(stdoutTail, chunk);
      captureLimited(capture, 'stdout', chunk);
      stdoutLine.push(chunk);
    };
    const consumeStderr = (raw: Buffer | string): void => {
      const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
      stderrLog?.write(chunk);
      stderrTail = addTail(stderrTail, chunk);
      captureLimited(capture, 'stderr', chunk);
      stderrLine.push(chunk);
    };
    const cached = state.pending?.take();
    let bufferedStdout = cached?.stdout ?? [];
    if (state.stripHandshake && bufferedStdout.length) {
      const combined = Buffer.concat(bufferedStdout);
      const newline = combined.indexOf(0x0a);
      bufferedStdout = newline >= 0 ? [combined.subarray(newline + 1)] : [];
    }
    child.stdout?.on('data', consumeStdout);
    child.stderr?.on('data', consumeStderr);
    child.stdin?.on('error', () => {
      // A child may close stdin while the prompt is still flushing. This is
      // attempt-local failure and must not become an uncaught host exception.
    });
    for (const chunk of bufferedStdout) consumeStdout(chunk);
    for (const chunk of cached?.stderr ?? []) consumeStderr(chunk);

    let finalized = false;
    child.once('error', () => {
      if (!processExited) {
        exitCode = null;
        finalize();
      }
    });
    child.once('exit', (code, signal) => {
      exitCode = code;
      exitSignal = signal;
    });
    child.once('close', (code, signal) => {
      processExited = true;
      exitCode = code;
      exitSignal = signal;
      finalize();
    });
    if (cached?.exit) {
      exitCode = cached.exit.code;
      exitSignal = cached.exit.signal;
    }
    if (cached?.close) {
      processExited = true;
      exitCode = cached.close.code;
      exitSignal = cached.close.signal;
      finalize();
    } else if (cached?.hadError) {
      finalize();
    }

    function finalize(): void {
      if (finalized) return;
      finalized = true;
      stdoutLine.flush();
      stderrLine.flush();
      const stdoutFinished = finishLog(stdoutLog);
      const stderrFinished = finishLog(stderrLog);
      stdoutLog?.end();
      stderrLog?.end();
      void Promise.all([stdoutFinished, stderrFinished]).then(() => resolveExit({
        exitCode,
        signal: exitSignal,
        timedOut,
        stoppedByCaller,
        durationMs: Math.max(0, Date.now() - startedAt),
        stdoutTail: stdoutTail.toString('utf8'),
        stderrTail: stderrTail.toString('utf8'),
        cleanupStrategy: state.cleanupStrategy,
      }));
    }

    const graceMs = Number.isFinite(spec.killGraceMs) && (spec.killGraceMs ?? 0) >= 0 ? spec.killGraceMs ?? 3_000 : 3_000;
    const stop = (reason?: string): Promise<void> => {
      if (stopPromise) return stopPromise;
      if (reason === 'timeout') timedOut = true;
      else stoppedByCaller = true;
      stopPromise = (async () => {
        if (state.cleanupStrategy === 'posix-pgid') {
          const descendants = await processDescendants(state.pid);
          const groupMembers = await queryPosixPids('-g', state.pid);
          const groupMayStillBelongToChild = !processExited || child.exitCode === null;
          if (groupMayStillBelongToChild || groupMembers.length > 0) signalPosixGroup(state.pid, 'SIGTERM');
          for (const pid of descendants) signalPid(pid, 'SIGTERM');
          if (!groupMayStillBelongToChild && groupMembers.length === 0 && descendants.length === 0) return;
          await new Promise((resolveDelay) => setTimeout(resolveDelay, graceMs));
          const remainingDescendants = await processDescendants(state.pid);
          const remainingGroup = (await queryPosixPids('-g', state.pid)).length > 0;
          if (groupMayStillBelongToChild || remainingGroup) signalPosixGroup(state.pid, 'SIGKILL');
          for (const pid of new Set([...descendants, ...remainingDescendants])) signalPid(pid, 'SIGKILL');
          return;
        }
        if (state.cleanupStrategy === 'win32-job-object') {
          if (processExited || child.exitCode !== null) return;
          try { child.kill('SIGTERM'); } catch { /* closing wrapper closes the assigned Job Object */ }
          await new Promise((resolveDelay) => setTimeout(resolveDelay, Math.min(graceMs, 250)));
          if (!processExited) {
            try { child.kill('SIGKILL'); } catch { /* already closed */ }
          }
          return;
        }
        // A live ChildProcess handle proves the OS still owns this PID, even if
        // PowerShell could not provide the precise process start timestamp.
        if (child.exitCode === null || await isProcessFingerprintAlive(state.fingerprint)) {
          const killer = crossSpawn('taskkill.exe', ['/PID', String(state.pid), '/T', '/F'], {
            windowsHide: true, stdio: 'ignore',
          });
          await once(killer, 'close').then(() => undefined, () => undefined);
        }
      })();
      return stopPromise;
    };

    const timeout = Number.isFinite(spec.timeoutMs) && (spec.timeoutMs ?? 0) > 0
      ? setTimeout(() => { void stop('timeout'); }, spec.timeoutMs)
      : undefined;
    void exit.finally(() => { if (timeout) clearTimeout(timeout); }).catch(() => undefined);
    if (spec.stdinText !== undefined && spec.stdinText.length > 0) child.stdin?.write(spec.stdinText);
    child.stdin?.end();
    return { pid: state.pid, fingerprint: state.fingerprint, cleanupStrategy: state.cleanupStrategy, exit, stop };
  }
}
