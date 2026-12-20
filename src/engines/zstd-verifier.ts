import { readFile } from 'node:fs/promises';
import { createZstdDecompress } from 'node:zlib';
import type { TokenUsageSummary } from '../shared/types.js';
import type { IZstdArchiveVerifier, ZstdArchiveVerifyResult, ZstdVerifyOptions } from './contracts.js';
import { extractApplyPatchPaths, isCrossPlatformAbsolutePath, isDshEditToolName, normalizeModifiedPath } from './dsh-protocol.js';
import { Xxh64 } from './xxh64.js';

const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_FRAMES = 65_536;
const MAX_BLOCK_SIZE = 128 * 1024;
// JSON.parse needs a whole record. Do not let a missing LF buffer the entire archive.
const MAX_LINE_CHARS = 8 * 1024 * 1024;

class ArchiveError extends Error {}

interface Frame {
  readonly start: number;
  readonly end: number;
  readonly contentSize: number | undefined;
  readonly expectedLow32: number | undefined;
}

/** RFC 8878 §3.1. Determine every boundary before starting any native decoder. */
function walkFrames(buffer: Uint8Array, maxFrames: number): Frame[] {
  if (buffer.byteLength === 0) throw new ArchiveError('empty_archive');
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  const frames: Frame[] = [];
  let offset = 0;
  let count = 0;

  function take(size: number): number {
    if (size > view.byteLength - offset) throw new ArchiveError('truncated_frame');
    const start = offset;
    offset += size;
    return start;
  }
  const u8 = () => view.getUint8(take(1));
  const u32 = () => view.getUint32(take(4), true);

  while (offset < view.byteLength) {
    // Skippable frames consume the walk budget but never count as data/evidence.
    if (++count > maxFrames) throw new ArchiveError('frame_limit_exceeded');
    const start = offset;
    const magic = u32();
    if (magic >= 0x184d2a50 && magic <= 0x184d2a5f) {
      take(u32());
      continue;
    }
    if (magic !== 0xfd2fb528) throw new ArchiveError('invalid_frame_magic');

    const descriptor = u8();
    if (descriptor & 0x18) throw new ArchiveError('invalid_frame_descriptor');
    const singleSegment = (descriptor & 0x20) !== 0;
    const windowDescriptor = singleSegment ? undefined : u8();
    const dictionaryFlag = descriptor & 3;
    take(dictionaryFlag === 3 ? 4 : dictionaryFlag);

    let contentSize: number | undefined;
    switch (descriptor >>> 6) {
      case 0:
        if (singleSegment) contentSize = u8();
        break;
      case 1:
        contentSize = view.getUint16(take(2), true) + 256;
        break;
      case 2:
        contentSize = u32();
        break;
      case 3: {
        const size = view.getBigUint64(take(8), true);
        if (size > BigInt(Number.MAX_SAFE_INTEGER)) throw new ArchiveError('content_size_too_large');
        contentSize = Number(size);
        break;
      }
    }

    const windowSize = windowDescriptor === undefined
      ? contentSize
      : 2 ** (10 + (windowDescriptor >>> 3)) * (1 + (windowDescriptor & 7) / 8);
    const blockLimit = Math.min(MAX_BLOCK_SIZE, windowSize ?? MAX_BLOCK_SIZE);
    let lastBlock = false;
    do {
      const pos = take(3);
      const header = view.getUint16(pos, true) | (view.getUint8(pos + 2) << 16);
      lastBlock = (header & 1) !== 0;
      const type = (header >>> 1) & 3;
      const size = header >>> 3;
      if (type === 3) throw new ArchiveError('reserved_block_type');
      if (size > blockLimit) throw new ArchiveError('invalid_block_size');
      take(type === 1 ? 1 : size);
    } while (!lastBlock);

    const expectedLow32 = (descriptor & 4) !== 0 ? u32() : undefined;
    frames.push({ start, end: offset, contentSize, expectedLow32 });
  }
  // take() cannot overrun; the loop only ends at the exact file boundary.
  if (frames.length === 0) throw new ArchiveError('no_data_frames');
  return frames;
}

type Entry = Record<string, unknown>;

function isEntry(value: unknown): value is Entry {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function label(value: unknown): string {
  return typeof value === 'string'
    ? value.replace(/([a-z\d])([A-Z])/g, '$1_$2').toLowerCase().replace(/[./-]/g, '_')
    : '';
}

const TERMINATORS = new Set([
  'session_end', 'session_ended', 'session_completed', 'turn_end', 'turn_ended', 'turn_completed',
  'agent_end', 'agent_ended', 'agent_completed', 'result', 'completed',
]);
const STATUS_EVENTS = new Set([
  'session', 'turn', 'agent', 'status', 'event', 'session_status', 'turn_status', 'agent_status',
  'session_state', 'turn_state', 'agent_state',
]);
const TERMINAL_STATUSES = new Set([
  'complete', 'completed', 'succeeded', 'success', 'done', 'finished', 'failed', 'cancelled',
  'canceled', 'terminated', 'terminal', 'ended', 'aborted',
]);
const START_EVENTS = new Set([
  'session_start', 'session_started', 'turn_start', 'turn_started', 'agent_start', 'agent_started',
]);

function isToolLabel(name: string): boolean {
  return name.includes('tool_call') || name.includes('tool_use') || name.includes('function_call');
}

function assistantText(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return undefined;
  const chunks = value.flatMap((part) => isEntry(part) && label(part.type) === 'text' && typeof part.text === 'string' ? [part.text] : []);
  return chunks.length ? chunks.join('') : undefined;
}

function toolCalls(entry: Entry, message: Entry | undefined, tags: string[]): number {
  const content = message?.content ?? entry.content;
  let parts = 0;
  if (Array.isArray(content)) {
    for (const part of content) {
      if (isEntry(part) && (isToolLabel(label(part.type)) || isToolLabel(label(part.kind)))) parts++;
    }
  }
  // A labelled event and its embedded list can describe the same calls.
  return Math.max(
    tags.some(isToolLabel) || isToolLabel(label(message?.type)) || isToolLabel(label(message?.kind)) ? 1 : 0,
    Array.isArray(message?.tool_calls) ? message.tool_calls.length : 0,
    Array.isArray(entry.tool_calls) ? entry.tool_calls.length : 0,
    parts,
  );
}

const USAGE_KEY_MAP: Readonly<Record<string, 'input_tokens' | 'output_tokens' | 'total_tokens'>> = {
  input_tokens: 'input_tokens',
  inputtokens: 'input_tokens',
  output_tokens: 'output_tokens',
  outputtokens: 'output_tokens',
  total_tokens: 'total_tokens',
  totaltokens: 'total_tokens',
};

function readUsage(value: unknown): TokenUsageSummary | undefined {
  if (!isEntry(value)) return undefined;
  const usage: Partial<Record<'input_tokens' | 'output_tokens' | 'total_tokens', number>> = {};
  for (const [key, count] of Object.entries(value)) {
    const mapped = USAGE_KEY_MAP[key.toLowerCase()];
    if (!mapped || typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) continue;
    usage[mapped] = count;
  }
  return Object.keys(usage).length ? (usage as TokenUsageSummary) : undefined;
}

/** The UTF-8 sequence and JSONL record boundaries are independent of zstd frames. */
class DshJsonl {
  private readonly utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  private pending = '';
  readonly modifiedFiles = new Set<string>();
  cwd: string | undefined;
  sessionId: string | undefined;
  finalAnswer: string | undefined;
  usage: TokenUsageSummary | undefined;
  toolCallCount = 0;
  terminatorFound = false;

  // A final call without a chunk flushes UTF-8 and an optional last line without LF.
  feed(chunk?: Uint8Array): void {
    let text: string;
    try {
      text = this.utf8.decode(chunk, { stream: chunk !== undefined });
    } catch {
      throw new ArchiveError('invalid_utf8');
    }
    let start = 0;
    for (;;) {
      const lf = text.indexOf('\n', start);
      const end = lf === -1 ? text.length : lf;
      if (this.pending.length + end - start > MAX_LINE_CHARS) throw new ArchiveError('jsonl_line_too_long');
      this.pending += text.slice(start, end);
      if (lf === -1 && (chunk !== undefined || !this.pending)) break;
      this.parseLine(this.pending);
      this.pending = '';
      if (lf === -1) break;
      start = lf + 1;
    }
  }

  private parseLine(line: string): void {
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      throw new ArchiveError('invalid_jsonl');
    }
    if (!isEntry(entry)) throw new ArchiveError('invalid_event');
    const tags = [entry.type, entry.kind, entry.event].map(label).filter(Boolean);
    const data = isEntry(entry.data) ? entry.data : undefined;
    const message = isEntry(entry.message)
      ? entry.message
      : isEntry(data?.message)
        ? data.message
        : undefined;
    this.toolCallCount += toolCalls(entry, message, tags);
    if (typeof entry.tool_call_count === 'number' && Number.isSafeInteger(entry.tool_call_count)) {
      this.toolCallCount = Math.max(this.toolCallCount, entry.tool_call_count);
    }

    // A tool/item's completion, or text mentioning a terminator, is not a turn end.
    const terminal = tags.some(tag => TERMINATORS.has(tag)) ||
      (tags.length > 0 && tags.every(tag => STATUS_EVENTS.has(tag)) && TERMINAL_STATUSES.has(label(entry.status)));
    if (tags.some(tag => START_EVENTS.has(tag))) this.terminatorFound = false;
    if (terminal) this.terminatorFound = true;

    const session = entry.session_id ?? entry.sessionId ?? (entry.type === 'session' ? entry.id : undefined);
    if (typeof session === 'string' && session) this.sessionId = session;
    const rawCwd = entry.cwd ?? data?.cwd;
    if (typeof rawCwd === 'string' && isCrossPlatformAbsolutePath(rawCwd.trim())) this.cwd ??= rawCwd.trim();
    const files = entry.modified_files ?? entry.modifiedFiles;
    if (Array.isArray(files)) {
      for (const file of files) {
        const path = isEntry(file) ? file.path : file;
        const normalized = typeof path === 'string' ? normalizeModifiedPath(path, this.cwd) : undefined;
        if (normalized) this.modifiedFiles.add(normalized);
      }
    }
    this.collectToolModifiedFiles(entry, message, data);
    this.usage = readUsage(entry.usage ?? data?.usage ?? message?.usage) ?? this.usage;
    const answer = entry.final_answer ?? entry.finalAnswer ??
      (terminal ? entry.result ?? entry.answer ?? entry.text : undefined);
    if (typeof answer === 'string') {
      this.finalAnswer = answer;
    } else if (
      message?.role === 'assistant' ||
      entry.role === 'assistant' ||
      tags.includes('assistant') ||
      tags.includes('assistant_message')
    ) {
      const content = message?.content ?? entry.content ?? entry.text;
      const text = assistantText(content);
      if (text !== undefined) this.finalAnswer = text;
    }
  }

  private collectToolModifiedFiles(entry: Entry, message: Entry | undefined, data: Entry | undefined): void {
    const add = (raw: string | undefined): void => {
      const normalized = normalizeModifiedPath(raw, this.cwd);
      if (normalized) this.modifiedFiles.add(normalized);
    };
    const inspectCall = (call: Entry): void => {
      const fn = isEntry(call.function) ? call.function : undefined;
      const name = call.tool ?? call.tool_name ?? call.toolName ?? call.name ?? fn?.name;
      if (isDshEditToolName(name)) {
        const rawArgs = call.input ?? call.arguments ?? call.args ?? fn?.arguments;
        const args: unknown = typeof rawArgs === 'string' && rawArgs.trim().startsWith('{')
          ? (() => { try { return JSON.parse(rawArgs); } catch { return rawArgs; } })()
          : rawArgs;
        if (typeof args === 'string') {
          for (const p of extractApplyPatchPaths(args, this.cwd)) add(p);
        } else if (isEntry(args)) {
          const direct = args.file_path ?? args.filePath ?? args.path ?? args.filename ?? args.target;
          if (typeof direct === 'string') add(direct);
          for (const patchKey of ['patchText', 'patch_text', 'patch', 'diff', 'input'] as const) {
            for (const p of extractApplyPatchPaths(args[patchKey], this.cwd)) add(p);
          }
        }
      }
      for (const resKey of ['result', 'output', 'content', 'text'] as const) {
        const val = call[resKey];
        if (typeof val === 'string') {
          for (const p of extractApplyPatchPaths(val, this.cwd)) add(p);
        } else if (Array.isArray(val)) {
          for (const part of val) {
            if (isEntry(part) && typeof part.text === 'string') {
              for (const p of extractApplyPatchPaths(part.text, this.cwd)) add(p);
            }
          }
        }
      }
    };

    inspectCall(entry);
    if (data) inspectCall(data);
    if (message) inspectCall(message);
    for (const container of [entry, message, data]) {
      if (!container) continue;
      if (Array.isArray(container.tool_calls)) {
        for (const item of container.tool_calls) if (isEntry(item)) inspectCall(item);
      }
      if (Array.isArray(container.content)) {
        for (const part of container.content) if (isEntry(part)) inspectCall(part);
      }
    }
  }
}

async function decodeFrame(
  input: Uint8Array,
  frame: Frame,
  remaining: number,
  consume: (chunk: Uint8Array) => void,
): Promise<void> {
  if (frame.contentSize !== undefined && frame.contentSize > remaining) {
    throw new ArchiveError('uncompressed_limit_exceeded');
  }
  const hash = frame.expectedLow32 === undefined ? undefined : new Xxh64();
  const decoder = createZstdDecompress();
  let size = 0;
  try {
    decoder.end(input.subarray(frame.start, frame.end));
    for await (const chunk of decoder) {
      if (!(chunk instanceof Uint8Array)) throw new ArchiveError('invalid_decoder_output');
      size += chunk.byteLength;
      if (size > remaining) throw new ArchiveError('uncompressed_limit_exceeded');
      if (frame.contentSize !== undefined && size > frame.contentSize) throw new ArchiveError('content_size_mismatch');
      hash?.update(chunk);
      consume(chunk);
    }
  } finally {
    decoder.destroy();
  }
  if (frame.contentSize !== undefined && size !== frame.contentSize) throw new ArchiveError('content_size_mismatch');
  if (hash && hash.digestLow32() !== frame.expectedLow32) throw new ArchiveError('checksum_mismatch');
}

async function inspectArchive(
  source: string | Uint8Array,
  options: ZstdVerifyOptions = {},
): Promise<ZstdArchiveVerifyResult> {
  const events = new DshJsonl();
  let compressedBytes = 0;
  let uncompressedBytes = 0;
  let frameCount = 0;
  let checksumPresent = false;
  let checksumVerified = false;
  let reason: string | undefined;
  try {
    const buffer = typeof source === 'string'
      ? await readFile(source).catch(() => { throw new ArchiveError('archive_read_failed'); })
      : source;
    compressedBytes = buffer.byteLength;
    const maxBytes = options.maxUncompressedBytes ?? DEFAULT_MAX_BYTES;
    const maxFrames = options.maxFrames ?? DEFAULT_MAX_FRAMES;
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || !Number.isSafeInteger(maxFrames) || maxFrames < 1) {
      throw new ArchiveError('invalid_limits');
    }
    const frames = walkFrames(buffer, maxFrames);
    frameCount = frames.length;
    checksumPresent = frames.every(frame => frame.expectedLow32 !== undefined);
    for (const frame of frames) {
      await decodeFrame(buffer, frame, maxBytes - uncompressedBytes, chunk => {
        uncompressedBytes += chunk.byteLength;
        events.feed(chunk);
      });
    }
    checksumVerified = checksumPresent;
    events.feed();
    if (!events.terminatorFound) throw new ArchiveError('missing_terminator');
  } catch (error) {
    reason = error instanceof ArchiveError ? error.message : 'zstd_decode_failed';
  }

  const verified = reason === undefined;
  return {
    verified,
    reason,
    frames: frameCount,
    compressed_bytes: compressedBytes,
    uncompressed_bytes: uncompressedBytes,
    checksum_present: checksumPresent,
    checksum_verified: checksumVerified,
    terminator_found: events.terminatorFound,
    tool_call_count: events.toolCallCount,
    session_id: verified ? events.sessionId : undefined,
    final_answer: verified ? events.finalAnswer : undefined,
    modified_files: verified ? [...events.modifiedFiles] : [],
    usage: verified ? events.usage : undefined,
    side_effect_evidence: {
      // Archive integrity cannot attest to delivery of the separate live event stream.
      kind: verified && checksumVerified ? 'archive_verified' : 'none',
      stream_complete: false,
      tool_call_count: events.toolCallCount,
      archive_check: {
        frames: frameCount,
        bytes: compressedBytes,
        checksum_verified: checksumVerified,
        terminator_found: events.terminatorFound,
      },
    },
  };
}

/** PRD §2.3 step 4: the caller must await full DSH process-tree exit before inspection. */
export function verifyDshZstdArchiveFile(
  archivePath: string,
  options?: ZstdVerifyOptions,
): Promise<ZstdArchiveVerifyResult> {
  return inspectArchive(archivePath, options);
}

/** Supply a stable post-exit snapshot; do not mutate it while verification is pending. */
export function verifyDshZstdArchiveBuffer(
  buffer: Uint8Array,
  options?: ZstdVerifyOptions,
): Promise<ZstdArchiveVerifyResult> {
  return inspectArchive(buffer, options);
}

export class DshZstdArchiveVerifier implements IZstdArchiveVerifier {
  readonly verifyFile = verifyDshZstdArchiveFile;
  readonly verifyBuffer = verifyDshZstdArchiveBuffer;
}
