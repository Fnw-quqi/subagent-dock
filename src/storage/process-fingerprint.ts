import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { ProcessFingerprintSchema } from '../shared/schemas/common.js';
import type { ProcessFingerprint } from '../shared/types.js';

const execFileAsync = promisify(execFile);

export interface ProcessInspector {
  getProcessStartTime(pid: number): Promise<string | number | undefined>;
  getBootId(): Promise<string | undefined>;
  isProcessRunning(pid: number): Promise<boolean>;
}

async function run(command: string, args: string[]): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync(command, args, { timeout: 5_000, windowsHide: true });
    return stdout.trim();
  } catch {
    return undefined;
  }
}

async function windowsProcessStartTime(pid: number): Promise<string | undefined> {
  const script = `$p=Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}'; if ($null -ne $p) { $p.CreationDate.ToUniversalTime().ToString('o') }`;
  const value = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script]);
  return value || undefined;
}

async function windowsBootId(): Promise<string | undefined> {
  const script = "$o=Get-CimInstance Win32_OperatingSystem; if ($null -ne $o) { $o.LastBootUpTime.ToUniversalTime().ToString('o') }";
  const value = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script]);
  return value || undefined;
}

async function windowsIsRunning(pid: number): Promise<boolean> {
  const script = `if (Get-Process -Id ${pid} -ErrorAction SilentlyContinue) { 'alive' }`;
  if (await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script])) return true;
  const value = await run('tasklist.exe', ['/FI', `PID eq ${pid}`, '/NH']);
  if (!value) return false;
  return value.split(/\r?\n/).some((line) => {
    const columns = line.trim().split(/\s+/);
    return columns.length > 1 && columns[1] === String(pid);
  });
}

let cachedBootId: string | undefined;

async function readBootIdOnce(): Promise<string | undefined> {
  if (cachedBootId !== undefined) return cachedBootId;
  let value: string | undefined;
  if (process.platform === 'linux') {
    try {
      value = (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim() || undefined;
    } catch {
      value = undefined;
    }
  } else if (process.platform === 'darwin') {
    value = (await run('/usr/sbin/sysctl', ['-n', 'kern.boottime'])) || undefined;
  } else if (process.platform === 'win32') {
    value = await windowsBootId();
  }
  if (value !== undefined) cachedBootId = value;
  return value;
}

const defaultInspector: ProcessInspector = {
  async getProcessStartTime(pid) {
    if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
    if (process.platform === 'linux') {
      try {
        const stat = await readFile(`/proc/${pid}/stat`, 'utf8');
        const closeParen = stat.lastIndexOf(')');
        if (closeParen < 0) return undefined;
        // Remaining fields begin at field 3 (state); starttime is field 22.
        const startTicks = stat.slice(closeParen + 1).trim().split(/\s+/)[19];
        return startTicks && /^\d+$/.test(startTicks) ? startTicks : undefined;
      } catch {
        return undefined;
      }
    }
    if (process.platform === 'darwin') {
      const value = await run('/bin/ps', ['-o', 'lstart=', '-p', String(pid)]);
      return value || undefined;
    }
    if (process.platform === 'win32') return windowsProcessStartTime(pid);
    return undefined;
  },
  getBootId() {
    return readBootIdOnce();
  },
  async isProcessRunning(pid) {
    if (!Number.isSafeInteger(pid) || pid <= 0) return false;
    if (process.platform === 'win32') return windowsIsRunning(pid);
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'EPERM';
    }
  },
};

export async function captureProcessFingerprint(
  pid: number,
  inspector: ProcessInspector = defaultInspector,
): Promise<ProcessFingerprint | undefined> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
  try {
    const processStartTime = await inspector.getProcessStartTime(pid);
    if (processStartTime === undefined) return undefined;
    const bootId = await inspector.getBootId();
    const candidate = bootId === undefined
      ? { pid, process_start_time: processStartTime }
      : { pid, process_start_time: processStartTime, boot_id: bootId };
    const parsed = ProcessFingerprintSchema.safeParse(candidate);
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

export async function isProcessFingerprintAlive(
  fingerprint: ProcessFingerprint,
  inspector: ProcessInspector = defaultInspector,
): Promise<boolean> {
  const parsed = ProcessFingerprintSchema.safeParse(fingerprint);
  if (!parsed.success) return false;
  try {
    if (!(await inspector.isProcessRunning(parsed.data.pid))) return false;
    const [currentStartTime, currentBootId] = await Promise.all([
      inspector.getProcessStartTime(parsed.data.pid),
      inspector.getBootId(),
    ]);
    if (currentStartTime === undefined || String(currentStartTime) !== String(parsed.data.process_start_time)) {
      return false;
    }
    if (parsed.data.boot_id !== undefined && currentBootId !== parsed.data.boot_id) return false;
    return true;
  } catch {
    return false;
  }
}
