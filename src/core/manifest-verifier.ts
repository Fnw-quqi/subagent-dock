import { createHash } from 'node:crypto';
import { constants as fsConstants, readFileSync } from 'node:fs';
import { type FileHandle, lstat, open, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import type {
  CompletionManifestSpec,
  IClock,
  IManifestVerifier,
  ManifestVerificationResult,
  TimerHandle,
} from '../shared/index.js';
import { clearTimeout, setTimeout } from 'node:timers';

interface ManifestFileEntry {
  readonly path: string;
  readonly sizeBytes: number;
  readonly sha256: string;
}

interface ParsedManifest {
  readonly completed: boolean;
  readonly files: unknown;
}

class ManifestClock implements IClock {
  nowMs(): number { return Date.now(); }
  nowIso(): string { return new Date().toISOString(); }
  setTimer(delayMs: number, callback: () => void): TimerHandle {
    const timer = setTimeout(callback, Math.max(0, delayMs));
    return { cancel: () => clearTimeout(timer) };
  }
}

/** Polls completion markers and performs a post-exit size/SHA-256 verification. */
export class CompletionManifestVerifier implements IManifestVerifier {
  private readonly clock: IClock;
  private readonly pollIntervalMs: number;

  constructor(clock?: IClock, pollIntervalMs = 200) {
    this.clock = clock ?? new ManifestClock();
    this.pollIntervalMs = Number.isFinite(pollIntervalMs) ? Math.max(1, pollIntervalMs) : 200;
  }

  watchForCompletion(spec: CompletionManifestSpec, onCompletedDetected: () => void): TimerHandle {
    let cancelled = false;
    let timer: TimerHandle | undefined;
    const schedule = () => {
      if (!cancelled) timer = this.clock.setTimer(this.pollIntervalMs, poll);
    };
    const poll = () => {
      if (cancelled) return;
      try {
        const parsed = parseManifest(readFileSync(spec.path, 'utf8'));
        if (parsed.completed) {
          cancelled = true;
          timer = undefined;
          onCompletedDetected();
          return;
        }
      } catch {
        // Missing, partial, or malformed files are expected while the child is writing.
      }
      schedule();
    };
    schedule();
    return {
      cancel: () => {
        cancelled = true;
        timer?.cancel();
        timer = undefined;
      },
    };
  }

  async verifyPostExit(spec: CompletionManifestSpec, cwd: string): Promise<ManifestVerificationResult> {
    const lexicalCwd = resolve(cwd);
    let realCwd: string;
    try {
      realCwd = await realpath(lexicalCwd);
    } catch (error) {
      return {
        verified: false,
        reason: `manifest_cwd_unavailable: ${errorMessage(error)}`,
        verified_files: [],
      };
    }

    let manifest: ParsedManifest;
    try {
      manifest = parseManifest(await readFile(resolve(lexicalCwd, spec.path), 'utf8'));
    } catch (error) {
      return {
        verified: false,
        reason: `completion_manifest_unreadable: ${errorMessage(error)}`,
        verified_files: [],
      };
    }
    if (!manifest.completed) {
      return { verified: false, reason: 'completion_manifest_not_completed', verified_files: [] };
    }

    const parsedFiles = normalizeFiles(manifest.files);
    if (!parsedFiles.ok) {
      return { verified: false, reason: parsedFiles.reason, verified_files: [] };
    }
    const entries = parsedFiles.entries;
    const resolvedByPath = new Map<string, ManifestFileEntry>();
    for (const entry of entries) {
      const resolvedPath = resolve(lexicalCwd, entry.path);
      if (resolvedByPath.has(resolvedPath)) {
        return { verified: false, reason: `duplicate_manifest_path: ${entry.path}`, verified_files: [] };
      }
      resolvedByPath.set(resolvedPath, entry);
    }

    const expectedFiles = spec.expected_files ?? [];
    for (const expected of expectedFiles) {
      const absoluteExpected = resolve(lexicalCwd, expected);
      if (!resolvedByPath.has(absoluteExpected)) {
        return { verified: false, reason: `expected_file_missing_from_manifest: ${expected}`, verified_files: [] };
      }
    }

    const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
    const verifiedFiles: string[] = [];
    for (const [resolvedPath, entry] of resolvedByPath) {
      if (!isPathInsideDir(lexicalCwd, resolvedPath) && !isPathInsideDir(realCwd, resolvedPath)) {
        return {
          verified: false,
          reason: `manifest_path_outside_cwd: ${entry.path}`,
          verified_files: verifiedFiles,
        };
      }

      let lstats;
      try {
        lstats = await lstat(resolvedPath);
      } catch (error) {
        return {
          verified: false,
          reason: `manifest_file_unavailable: ${entry.path}: ${errorMessage(error)}`,
          verified_files: verifiedFiles,
        };
      }
      if (lstats.isSymbolicLink() || !lstats.isFile()) {
        return {
          verified: false,
          reason: `manifest_path_not_regular_file: ${entry.path}`,
          verified_files: verifiedFiles,
        };
      }

      let realTarget: string;
      try {
        realTarget = await realpath(resolvedPath);
      } catch (error) {
        return {
          verified: false,
          reason: `manifest_file_unavailable: ${entry.path}: ${errorMessage(error)}`,
          verified_files: verifiedFiles,
        };
      }
      if (!isPathInsideDir(realCwd, realTarget)) {
        return {
          verified: false,
          reason: `manifest_path_outside_cwd: ${entry.path}`,
          verified_files: verifiedFiles,
        };
      }

      let fh: FileHandle;
      try {
        fh = await open(resolvedPath, openFlags);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        if (code === 'ELOOP' || code === 'EMLINK' || code === 'EFTYPE' || code === 'EISDIR') {
          return {
            verified: false,
            reason: `manifest_path_not_regular_file: ${entry.path}`,
            verified_files: verifiedFiles,
          };
        }
        return {
          verified: false,
          reason: `manifest_file_unreadable: ${entry.path}: ${errorMessage(error)}`,
          verified_files: verifiedFiles,
        };
      }

      let digest: string;
      try {
        const fhStats = await fh.stat();
        if (!fhStats.isFile() || fhStats.isSymbolicLink()) {
          return {
            verified: false,
            reason: `manifest_path_not_regular_file: ${entry.path}`,
            verified_files: verifiedFiles,
          };
        }
        if (process.platform !== 'win32' && (fhStats.dev !== lstats.dev || fhStats.ino !== lstats.ino)) {
          return {
            verified: false,
            reason: `manifest_path_outside_cwd_or_swapped: ${entry.path}`,
            verified_files: verifiedFiles,
          };
        }
        if (fhStats.size !== entry.sizeBytes) {
          return {
            verified: false,
            reason: `manifest_size_mismatch: ${entry.path}`,
            verified_files: verifiedFiles,
          };
        }

        const hash = createHash('sha256');
        const chunk = Buffer.allocUnsafe(64 * 1024);
        let offset = 0;
        for (;;) {
          const { bytesRead } = await fh.read(chunk, 0, chunk.length, offset);
          if (bytesRead === 0) break;
          offset += bytesRead;
          if (offset > entry.sizeBytes) {
            return {
              verified: false,
              reason: `manifest_size_mismatch: ${entry.path}`,
              verified_files: verifiedFiles,
            };
          }
          hash.update(chunk.subarray(0, bytesRead));
        }
        if (offset !== entry.sizeBytes) {
          return {
            verified: false,
            reason: `manifest_size_mismatch: ${entry.path}`,
            verified_files: verifiedFiles,
          };
        }
        digest = hash.digest('hex');
      } catch (error) {
        return {
          verified: false,
          reason: `manifest_file_unreadable: ${entry.path}: ${errorMessage(error)}`,
          verified_files: verifiedFiles,
        };
      } finally {
        await fh.close();
      }

      if (digest.toLowerCase() !== entry.sha256.toLowerCase()) {
        return { verified: false, reason: `manifest_sha256_mismatch: ${entry.path}`, verified_files: verifiedFiles };
      }
      verifiedFiles.push(entry.path);
    }

    return { verified: true, verified_files: verifiedFiles };
  }
}

function isPathInsideDir(dir: string, candidate: string): boolean {
  const resolvedDir = resolve(dir);
  const resolvedCandidate = resolve(candidate);
  if (resolvedCandidate === resolvedDir) return false;
  const prefix = resolvedDir.endsWith(sep) ? resolvedDir : `${resolvedDir}${sep}`;
  if (!resolvedCandidate.startsWith(prefix)) return false;
  const rel = relative(resolvedDir, resolvedCandidate);
  return rel.length > 0 && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function parseManifest(text: string): ParsedManifest {
  const value: unknown = JSON.parse(text);
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('manifest root must be a JSON object');
  }
  const record = value as Record<string, unknown>;
  return { completed: record.completed === true, files: record.files };
}

function normalizeFiles(value: unknown):
  | { readonly ok: true; readonly entries: ManifestFileEntry[] }
  | { readonly ok: false; readonly reason: string } {
  const entries: ManifestFileEntry[] = [];
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      if (typeof item !== 'object' || item === null || Array.isArray(item)) {
        return { ok: false, reason: `invalid_manifest_file_entry: ${index}` };
      }
      const parsed = parseFileEntry(item as Record<string, unknown>);
      if (parsed === undefined) return { ok: false, reason: `invalid_manifest_file_entry: ${index}` };
      entries.push(parsed);
    }
    return { ok: true, entries };
  }

  if (typeof value !== 'object' || value === null) {
    return { ok: false, reason: 'completion_manifest_files_missing_or_invalid' };
  }
  for (const [path, item] of Object.entries(value)) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      return { ok: false, reason: `invalid_manifest_file_entry: ${path}` };
    }
    const parsed = parseFileEntry(item as Record<string, unknown>, path);
    if (parsed === undefined) return { ok: false, reason: `invalid_manifest_file_entry: ${path}` };
    entries.push(parsed);
  }
  return { ok: true, entries };
}

function parseFileEntry(record: Record<string, unknown>, fallbackPath?: string): ManifestFileEntry | undefined {
  const rawPath = record.path ?? record.file ?? record.filename ?? fallbackPath;
  const rawSize = record.size_bytes ?? record.size ?? record.bytes ?? record.byte_size;
  const rawHash = record.sha256 ?? record.sha_256 ?? record.hash;
  if (
    typeof rawPath !== 'string' || rawPath.length === 0 || rawPath.includes('\0') ||
    typeof rawSize !== 'number' || !Number.isSafeInteger(rawSize) || rawSize < 0 ||
    typeof rawHash !== 'string' || !/^[a-f\d]{64}$/i.test(rawHash)
  ) return undefined;
  return { path: rawPath, sizeBytes: rawSize, sha256: rawHash };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
