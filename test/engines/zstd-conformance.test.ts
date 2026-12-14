import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { constants as zlibConstants, zstdCompressSync } from 'node:zlib';
import {
  DshZstdArchiveVerifier,
  verifyDshZstdArchiveBuffer,
  verifyDshZstdArchiveFile,
} from '../../src/engines/zstd-verifier.js';
import { Xxh64, xxh64, xxh64Low32 } from '../../src/engines/xxh64.js';
import { canEnterBackoffR } from '../../src/shared/state-machine.js';

const ZSTD_MAGIC = 0xfd2fb528;
const SKIPPABLE_MAGIC_BASE = 0x184d2a50;
const ZSTD_CHECKSUM_PARAMS = { [zlibConstants.ZSTD_c_checksumFlag]: 1 };

function makePatternBytes(length: number, salt = 0x9e): Uint8Array {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) {
    out[i] = ((i * 131 + salt) ^ (i >>> 3)) & 0xff;
  }
  return out;
}

function compressWithChecksum(data: Uint8Array): Buffer {
  return zstdCompressSync(data, { params: ZSTD_CHECKSUM_PARAMS });
}

function compressWithoutChecksum(data: Uint8Array): Buffer {
  return zstdCompressSync(data);
}

function readTrailingChecksumLe(frame: Uint8Array): number {
  assert.ok(frame.byteLength >= 4, 'frame too short for checksum');
  const view = new DataView(frame.buffer, frame.byteOffset + frame.byteLength - 4, 4);
  return view.getUint32(0, true);
}

function makeSkippableFrame(magicOffset: number, payload: Uint8Array): Uint8Array {
  assert.ok(magicOffset >= 0 && magicOffset <= 15, 'skippable magic offset must be 0..15');
  const frame = new Uint8Array(8 + payload.byteLength);
  const view = new DataView(frame.buffer);
  view.setUint32(0, SKIPPABLE_MAGIC_BASE + magicOffset, true);
  view.setUint32(4, payload.byteLength, true);
  frame.set(payload, 8);
  return frame;
}

type FrameBlockSpec =
  | { readonly type: 0; readonly data: Uint8Array } // Raw_Block
  | { readonly type: 1; readonly byte: number; readonly repeat: number } // RLE_Block
  | { readonly type: 3; readonly payloadLength?: number }; // Reserved_Block (attack)

interface HandcraftedFrameOptions {
  readonly blocks: readonly FrameBlockSpec[];
  readonly descriptor?: number;
  readonly windowDescriptor?: number;
  readonly fcsBytes?: Uint8Array;
  readonly dictIdBytes?: Uint8Array;
  readonly checksumOverride?: number;
  readonly omitChecksum?: boolean;
  readonly forceNonLastBlock?: boolean;
}

function buildHandcraftedFrame(options: HandcraftedFrameOptions): Uint8Array {
  const chunks: Uint8Array[] = [];
  const header = new Uint8Array(5);
  const headerView = new DataView(header.buffer);
  headerView.setUint32(0, ZSTD_MAGIC, true);

  // Default: Window_Descriptor present (0x38 = 128 KiB), Content_Checksum_flag = 1, no FCS.
  const descriptor = options.descriptor ?? 0x04;
  header[4] = descriptor;
  chunks.push(header);

  const singleSegment = (descriptor & 0x20) !== 0;
  if (!singleSegment) {
    chunks.push(Uint8Array.of(options.windowDescriptor ?? 0x38));
  }
  if (options.dictIdBytes) {
    chunks.push(options.dictIdBytes);
  }
  if (options.fcsBytes) {
    chunks.push(options.fcsBytes);
  }

  const decompressedParts: Uint8Array[] = [];
  for (let i = 0; i < options.blocks.length; i++) {
    const block = options.blocks[i]!;
    const isLast = !options.forceNonLastBlock && i === options.blocks.length - 1;
    let blockSize = 0;
    let payload: Uint8Array;

    if (block.type === 0) {
      blockSize = block.data.byteLength;
      payload = block.data;
      decompressedParts.push(block.data);
    } else if (block.type === 1) {
      blockSize = block.repeat;
      payload = Uint8Array.of(block.byte & 0xff);
      const expanded = new Uint8Array(block.repeat);
      expanded.fill(block.byte & 0xff);
      decompressedParts.push(expanded);
    } else {
      blockSize = block.payloadLength ?? 0;
      payload = new Uint8Array(blockSize);
    }

    const rawHeader = (isLast ? 1 : 0) | ((block.type & 3) << 1) | (blockSize << 3);
    const bh = new Uint8Array(3);
    bh[0] = rawHeader & 0xff;
    bh[1] = (rawHeader >>> 8) & 0xff;
    bh[2] = (rawHeader >>> 16) & 0xff;
    chunks.push(bh, payload);
  }

  const hasChecksumFlag = (descriptor & 0x04) !== 0;
  if (hasChecksumFlag && !options.omitChecksum) {
    const fullContent = Buffer.concat(decompressedParts);
    const checksum = options.checksumOverride ?? xxh64Low32(fullContent);
    const trailer = new Uint8Array(4);
    new DataView(trailer.buffer).setUint32(0, checksum >>> 0, true);
    chunks.push(trailer);
  }

  return Uint8Array.from(Buffer.concat(chunks));
}

function encodeJsonl(events: readonly unknown[]): Uint8Array {
  return Buffer.from(events.map(event => JSON.stringify(event)).join('\n') + '\n', 'utf8');
}

// ---------------------------------------------------------------------------
// 1. XXH64 specification vectors & streaming consistency
// ---------------------------------------------------------------------------

test('XXH64: empty input canonical vector (seed=0 -> 0xef46db3751d8e999n)', () => {
  const empty = new Uint8Array(0);
  assert.equal(xxh64(empty, 0n), 0xef46db3751d8e999n);
  assert.equal(xxh64Low32(empty, 0n), 0x51d8e999);

  const streaming = new Xxh64(0n);
  streaming.update(empty);
  assert.equal(streaming.digest64(), 0xef46db3751d8e999n);
  assert.equal(streaming.digestLow32(), 0x51d8e999);
});

for (const length of [0, 1, 4, 8, 31, 32, 33, 64, 101, 256, 1024]) {
  test(`XXH64: length=${length} matches libzstd C checksum and streaming update() splits`, () => {
    const data = makePatternBytes(length, 0x37 + length);

    // Cross-check low 32 bits against Node's native libzstd Content_Checksum oracle.
    const zstdFrame = compressWithChecksum(data);
    assert.equal((zstdFrame[4]! & 0x04) !== 0, true, 'expected checksum flag in zstd frame');
    const libzstdLow32 = readTrailingChecksumLe(zstdFrame);
    assert.equal(xxh64Low32(data, 0n), libzstdLow32);

    for (const seed of [0n, 0x9e3779b1n, 0xfedcba9876543210n]) {
      const expected64 = xxh64(data, seed);
      const expected32 = xxh64Low32(data, seed);
      assert.equal(expected32, Number(expected64 & 0xffff_ffffn));

      // Single-byte streaming updates + empty chunk interleaving + mid-stream snapshot check.
      const byteByByte = new Xxh64(seed);
      byteByByte.update(new Uint8Array(0));
      const midPoint = Math.floor(data.byteLength / 2);
      for (let i = 0; i < data.byteLength; i++) {
        byteByByte.update(data.subarray(i, i + 1));
        if (i === midPoint) {
          // digest64() must be a non-mutating snapshot.
          const prefix64 = byteByByte.digest64();
          assert.equal(prefix64, xxh64(data.subarray(0, i + 1), seed));
        }
      }
      byteByByte.update(new Uint8Array(0));
      assert.equal(byteByByte.digest64(), expected64);
      assert.equal(byteByByte.digestLow32(), expected32);

      // Irregular multi-segment chunking across 32-byte stripe boundaries & non-zero byteOffset.
      const padded = new Uint8Array(data.byteLength + 17);
      padded.fill(0xaa);
      padded.set(data, 9);
      const viewSlice = padded.subarray(9, 9 + data.byteLength);
      assert.equal(xxh64(viewSlice, seed), expected64);

      const multiChunk = new Xxh64(seed);
      const stepPattern = [1, 7, 13, 31, 32, 33, 5];
      let offset = 0;
      let stepIdx = 0;
      while (offset < viewSlice.byteLength) {
        const step = stepPattern[stepIdx % stepPattern.length]!;
        const end = Math.min(viewSlice.byteLength, offset + step);
        multiChunk.update(viewSlice.subarray(offset, end));
        offset = end;
        stepIdx++;
      }
      assert.equal(multiChunk.digest64(), expected64);
      assert.equal(multiChunk.digestLow32(), expected32);
    }
  });
}

// ---------------------------------------------------------------------------
// 2. Positive conformance baselines
// ---------------------------------------------------------------------------

test('Positive ①: single checksummed frame with zero tool calls passes verifyBuffer & canEnterBackoffR', async () => {
  const raw = encodeJsonl([
    { type: 'session_start', session_id: 'sess-zero-001' },
    { type: 'assistant', message: { role: 'assistant', content: 'Verified read-only summary.' } },
    {
      type: 'session_end',
      session_id: 'sess-zero-001',
      final_answer: 'All invariants hold.',
      modified_files: ['docs/PRD.md'],
      usage: { input_tokens: 120, output_tokens: 45, total_tokens: 165, cost_usd: 0.0025 },
    },
  ]);
  const frame = compressWithChecksum(raw);

  const result = await verifyDshZstdArchiveBuffer(frame);
  assert.equal(result.verified, true);
  assert.equal(result.reason, undefined);
  assert.equal(result.frames, 1);
  assert.equal(result.compressed_bytes, frame.byteLength);
  assert.equal(result.uncompressed_bytes, raw.byteLength);
  assert.equal(result.checksum_present, true);
  assert.equal(result.checksum_verified, true);
  assert.equal(result.terminator_found, true);
  assert.equal(result.tool_call_count, 0);
  assert.equal(result.session_id, 'sess-zero-001');
  assert.equal(result.final_answer, 'All invariants hold.');
  assert.deepEqual(result.modified_files, ['docs/PRD.md']);
  assert.deepEqual(result.usage, { input_tokens: 120, output_tokens: 45, total_tokens: 165 });
  assert.equal(result.side_effect_evidence.kind, 'archive_verified');
  assert.equal(result.side_effect_evidence.tool_call_count, 0);
  assert.deepEqual(result.side_effect_evidence.archive_check, {
    frames: 1,
    bytes: frame.byteLength,
    checksum_verified: true,
    terminator_found: true,
  });

  // PRD §4.2 Inv.4: positive zero-side-effect archive evidence allows BackoffR even for writable tasks.
  const writableGate = canEnterBackoffR({
    readonlyTier: 1,
    permissionMode: 'workspace-write',
    evidence: result.side_effect_evidence,
  });
  assert.deepEqual(writableGate, { allowed: true });

  const dangerGate = canEnterBackoffR({
    readonlyTier: 3,
    permissionMode: 'danger-full-access',
    evidence: result.side_effect_evidence,
  });
  assert.deepEqual(dangerGate, { allowed: true });

  // Verify non-zero byteOffset input view surrounded by poison bytes.
  const padded = Buffer.concat([Buffer.from('POISON_HEAD'), frame, Buffer.from('POISON_TAIL')]);
  const sliceResult = await new DshZstdArchiveVerifier().verifyBuffer(
    padded.subarray(11, 11 + frame.byteLength),
  );
  assert.equal(sliceResult.verified, true);
  assert.equal(sliceResult.side_effect_evidence.kind, 'archive_verified');
});

test('Positive ②: 3-frame concatenated JSONL + Skippable frames (0x184D2A50..5F) decodes all frames', async () => {
  // Split both a multi-byte UTF-8 character ("中" = E4 B8 AD) and a JSONL line across frames.
  const fullText = [
    JSON.stringify({ type: 'session_start', session_id: 'sess-multi-002' }),
    JSON.stringify({ type: 'tool_call', name: 'read_file', path: 'README.md' }),
    JSON.stringify({
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [
          { type: 'text', text: '跨帧中文校验' },
          { type: 'tool_use', name: 'write_file' },
          { type: 'function_call', name: 'run_check' },
        ],
      },
      modified_files: ['src/a.ts', { path: 'src/b.ts' }],
    }),
    JSON.stringify({
      type: 'turn_end',
      final_answer: '三帧全部完整解码',
      usage: { input_tokens: 300, output_tokens: 90 },
    }),
  ].join('\n') + '\n';

  const rawBytes = Buffer.from(fullText, 'utf8');
  // Find the first byte of "中" (E4 B8 AD) to split inside a UTF-8 sequence across Frame 1 -> Frame 2.
  const hanByteIndex = rawBytes.indexOf(Buffer.from('中', 'utf8'));
  assert.ok(hanByteIndex > 0, 'expected UTF-8 Han character in payload');
  const split1 = hanByteIndex + 1;
  const split2 = Math.floor((split1 + rawBytes.byteLength) / 2);

  const f1 = compressWithChecksum(rawBytes.subarray(0, split1));
  const f2 = compressWithChecksum(rawBytes.subarray(split1, split2));
  const f3 = compressWithChecksum(rawBytes.subarray(split2));

  const archive = Buffer.concat([
    makeSkippableFrame(0x0, new Uint8Array(0)), // 0x184d2a50 empty skippable
    f1,
    makeSkippableFrame(0x7, Buffer.from('metadata-between-frames')), // 0x184d2a57
    f2,
    f3,
    makeSkippableFrame(0xf, Buffer.from([1, 2, 3, 4])), // 0x184d2a5f trailing skippable
  ]);

  const result = await verifyDshZstdArchiveBuffer(archive);
  assert.equal(result.verified, true);
  assert.equal(result.reason, undefined);
  assert.equal(result.frames, 3, 'skippable frames must not count as data frames');
  assert.equal(result.compressed_bytes, archive.byteLength);
  assert.equal(result.uncompressed_bytes, rawBytes.byteLength);
  assert.equal(result.checksum_present, true);
  assert.equal(result.checksum_verified, true);
  assert.equal(result.terminator_found, true);
  assert.equal(result.tool_call_count, 3);
  assert.equal(result.session_id, 'sess-multi-002');
  assert.equal(result.final_answer, '三帧全部完整解码');
  assert.deepEqual(result.modified_files, ['src/a.ts', 'src/b.ts']);
  assert.deepEqual(result.usage, { input_tokens: 300, output_tokens: 90 });
  assert.equal(result.side_effect_evidence.kind, 'archive_verified');

  // Non-zero tool calls must block BackoffR even when archive_verified is true.
  const gate = canEnterBackoffR({
    readonlyTier: 1,
    permissionMode: 'workspace-write',
    evidence: result.side_effect_evidence,
  });
  assert.deepEqual(gate, { allowed: false, reason: 'insufficient_zero_side_effect_evidence' });
});

test('Positive ③: handcrafted standard frame with RLE block (Block_Type=1, 1-byte payload)', async () => {
  const prefix = Buffer.from('{"type":"session_end","session_id":"rle-1","final_answer":"', 'utf8');
  const repeatedChar = 0x5a; // 'Z'
  const repeatCount = 64;
  const suffix = Buffer.from('"}\n', 'utf8');
  const expectedLength = prefix.byteLength + repeatCount + suffix.byteLength;

  const rleFrame = buildHandcraftedFrame({
    descriptor: 0x04, // Window_Descriptor + Content_Checksum_flag
    windowDescriptor: 0x38, // 128 KiB window
    blocks: [
      { type: 0, data: prefix },
      { type: 1, byte: repeatedChar, repeat: repeatCount },
      { type: 0, data: suffix },
    ],
  });

  const result = await verifyDshZstdArchiveBuffer(rleFrame);
  assert.equal(result.verified, true);
  assert.equal(result.frames, 1);
  assert.equal(result.uncompressed_bytes, expectedLength);
  assert.equal(result.checksum_present, true);
  assert.equal(result.checksum_verified, true);
  assert.equal(result.terminator_found, true);
  assert.equal(result.tool_call_count, 0);
  assert.equal(result.session_id, 'rle-1');
  assert.equal(result.final_answer, 'Z'.repeat(repeatCount));
  assert.equal(result.side_effect_evidence.kind, 'archive_verified');

  // Also test RLE as the Last_Block (trailing spaces on final line without LF) + Single_Segment FCS_flag=0.
  const line = Buffer.from('{"type":"session_end","session_id":"rle-last","final_answer":"ok"}', 'utf8');
  const tailSpaces = 16;
  const totalLen = line.byteLength + tailSpaces;
  assert.ok(totalLen < 256);
  const rleLastFrame = buildHandcraftedFrame({
    descriptor: 0x24, // Single_Segment_flag=1, FCS_flag=0 (1-byte FCS), Content_Checksum_flag=1
    fcsBytes: Uint8Array.of(totalLen),
    blocks: [
      { type: 0, data: line },
      { type: 1, byte: 0x20, repeat: tailSpaces },
    ],
  });

  const lastResult = await verifyDshZstdArchiveBuffer(rleLastFrame);
  assert.equal(lastResult.verified, true);
  assert.equal(lastResult.uncompressed_bytes, totalLen);
  assert.equal(lastResult.checksum_verified, true);
  assert.equal(lastResult.terminator_found, true);
  assert.equal(lastResult.final_answer, 'ok');
});

test('Positive extra: verifyFile works via os.tmpdir() and missing checksum / mixed checksum yields none evidence', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'sadock-zstd-test-'));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const payload = encodeJsonl([{ type: 'session_end', session_id: 'file-sess', final_answer: 'file-ok' }]);
  const withChecksum = compressWithChecksum(payload);
  const filePath = join(dir, 'session.v4.jsonl.zstd');
  await writeFile(filePath, withChecksum);

  const fileRes = await verifyDshZstdArchiveFile(filePath);
  assert.equal(fileRes.verified, true);
  assert.equal(fileRes.session_id, 'file-sess');
  assert.equal(fileRes.side_effect_evidence.kind, 'archive_verified');

  const missingFileRes = await verifyDshZstdArchiveFile(join(dir, 'nonexistent.zstd'));
  assert.equal(missingFileRes.verified, false);
  assert.equal(missingFileRes.side_effect_evidence.kind, 'none');

  // Mixed checksum multi-frame archive: Frame 1 has checksum, Frame 2 lacks checksum -> checksum_verified MUST be false!
  const part1 = Buffer.from('{"type":"session_start","session_id":"mix"}\n', 'utf8');
  const part2 = Buffer.from('{"type":"session_end","final_answer":"ok"}\n', 'utf8');
  const mixed = Buffer.concat([compressWithChecksum(part1), compressWithoutChecksum(part2)]);
  const mixedRes = await verifyDshZstdArchiveBuffer(mixed);
  assert.equal(mixedRes.verified, true);
  assert.equal(mixedRes.frames, 2);
  assert.equal(mixedRes.checksum_present, false);
  assert.equal(mixedRes.checksum_verified, false);
  assert.equal(mixedRes.side_effect_evidence.kind, 'none');
  assert.deepEqual(
    canEnterBackoffR({ readonlyTier: 1, permissionMode: 'workspace-write', evidence: mixedRes.side_effect_evidence }),
    { allowed: false, reason: 'insufficient_zero_side_effect_evidence' },
  );
});

test('Positive extra: FCS_flag=1 (2 bytes + 256), FCS_flag=2 (4 bytes), FCS_flag=3 (8 bytes)', async () => {
  // >= 256 bytes payload triggers FCS_flag=1 (2-byte LE + 256) in zstdCompressSync.
  const body300 = encodeJsonl([
    { type: 'session_end', session_id: 'fcs-1', final_answer: 'x'.repeat(280) },
  ]);
  assert.ok(body300.byteLength >= 256 && body300.byteLength <= 65791);
  const fcs1Frame = compressWithChecksum(body300);
  assert.equal(fcs1Frame[4]! >>> 6, 1, 'expected FCS_flag=1 for payload >= 256 bytes');
  const res1 = await verifyDshZstdArchiveBuffer(fcs1Frame);
  assert.equal(res1.verified, true);
  assert.equal(res1.uncompressed_bytes, body300.byteLength);

  // Handcrafted FCS_flag=2 (4-byte LE) & FCS_flag=3 (8-byte LE)
  const smallPayload = encodeJsonl([{ type: 'session_end', final_answer: 'fcs-wide' }]);
  const fcs2 = new Uint8Array(4);
  new DataView(fcs2.buffer).setUint32(0, smallPayload.byteLength, true);
  const res2 = await verifyDshZstdArchiveBuffer(
    buildHandcraftedFrame({
      descriptor: 0xa4, // FCS_flag=2, Single_Segment=1, Checksum=1
      fcsBytes: fcs2,
      blocks: [{ type: 0, data: smallPayload }],
    }),
  );
  assert.equal(res2.verified, true);

  const fcs3 = new Uint8Array(8);
  new DataView(fcs3.buffer).setBigUint64(0, BigInt(smallPayload.byteLength), true);
  const res3 = await verifyDshZstdArchiveBuffer(
    buildHandcraftedFrame({
      descriptor: 0xe4, // FCS_flag=3, Single_Segment=1, Checksum=1
      fcsBytes: fcs3,
      blocks: [{ type: 0, data: smallPayload }],
    }),
  );
  assert.equal(res3.verified, true);
});

// ---------------------------------------------------------------------------
// 3. Release Gate 2 core iron law: exhaustive byte-by-byte truncation sweep
// ---------------------------------------------------------------------------

function makeTruncationFixtures(): readonly {
  readonly name: string;
  readonly buffer: Buffer;
  readonly expectChecksumPresent: boolean;
  readonly expectFrames: number;
}[] {
  const singlePayload = encodeJsonl([
    { type: 'session_start', session_id: 'gate2-single' },
    { type: 'session_end', final_answer: 'complete' },
  ]);

  const multiLines = [
    JSON.stringify({ type: 'session_start', session_id: 'gate2-multi' }),
    JSON.stringify({ type: 'assistant', content: 'working across three frames' }),
    JSON.stringify({ type: 'session_end', final_answer: 'multi-done' }),
  ].join('\n') + '\n';
  const multiBytes = Buffer.from(multiLines, 'utf8');
  const cutA = Math.floor(multiBytes.byteLength / 3);
  const cutB = Math.floor((2 * multiBytes.byteLength) / 3);

  const f1 = compressWithChecksum(multiBytes.subarray(0, cutA));
  const f2 = compressWithChecksum(multiBytes.subarray(cutA, cutB));
  const f3 = compressWithChecksum(multiBytes.subarray(cutB));

  return [
    {
      name: '① single frame with checksum',
      buffer: compressWithChecksum(singlePayload),
      expectChecksumPresent: true,
      expectFrames: 1,
    },
    {
      name: '② single frame without checksum',
      buffer: compressWithoutChecksum(singlePayload),
      expectChecksumPresent: false,
      expectFrames: 1,
    },
    {
      name: '③ 3-frame concatenated archive',
      buffer: Buffer.concat([f1, f2, f3]),
      expectChecksumPresent: true,
      expectFrames: 3,
    },
    {
      name: '④ skippable + 3-frame archive',
      buffer: Buffer.concat([
        makeSkippableFrame(0x0, Buffer.from('preface')),
        f1,
        makeSkippableFrame(0x5, Buffer.from('mid')),
        f2,
        makeSkippableFrame(0xf, new Uint8Array(0)),
        f3,
      ]),
      expectChecksumPresent: true,
      expectFrames: 3,
    },
  ];
}

for (const fixture of makeTruncationFixtures()) {
  test(`Release Gate 2 truncation sweep: ${fixture.name} (${fixture.buffer.byteLength} offsets)`, async () => {
    const intact = await verifyDshZstdArchiveBuffer(fixture.buffer);
    assert.equal(intact.verified, true);
    assert.equal(intact.frames, fixture.expectFrames);
    assert.equal(intact.checksum_present, fixture.expectChecksumPresent);
    assert.equal(intact.checksum_verified, fixture.expectChecksumPresent);
    assert.equal(
      intact.side_effect_evidence.kind,
      fixture.expectChecksumPresent ? 'archive_verified' : 'none',
    );

    for (let cut = 0; cut < fixture.buffer.byteLength; cut++) {
      const truncated = fixture.buffer.subarray(0, cut);
      const res = await verifyDshZstdArchiveBuffer(truncated);
      assert.equal(
        res.verified,
        false,
        `${fixture.name}: cut=${cut}/${fixture.buffer.byteLength} unexpectedly returned verified=true`,
      );
      assert.equal(
        res.side_effect_evidence.kind,
        'none',
        `${fixture.name}: cut=${cut}/${fixture.buffer.byteLength} unexpectedly returned evidence kind=${res.side_effect_evidence.kind}`,
      );
      if (fixture.expectFrames === 1) {
        assert.equal(
          res.checksum_verified,
          false,
          `${fixture.name}: single-frame cut=${cut} must not verify checksum`,
        );
      }
      const gate = canEnterBackoffR({
        readonlyTier: 1,
        permissionMode: 'workspace-write',
        evidence: res.side_effect_evidence,
      });
      assert.equal(gate.allowed, false);
    }
  });
}

test('Release Gate 2 extra: partial truncation inside trailing skippable frame fails closed', async () => {
  const dataFrame = compressWithChecksum(encodeJsonl([{ type: 'session_end', final_answer: 'ok' }]));
  const trailingSkip = makeSkippableFrame(0xa, Buffer.from('trailing-metadata'));
  const combined = Buffer.concat([dataFrame, trailingSkip]);

  const intact = await verifyDshZstdArchiveBuffer(combined);
  assert.equal(intact.verified, true);

  for (let cut = dataFrame.byteLength + 1; cut < combined.byteLength; cut++) {
    const res = await verifyDshZstdArchiveBuffer(combined.subarray(0, cut));
    assert.equal(res.verified, false, `trailing skippable cut=${cut} must fail`);
    assert.equal(res.side_effect_evidence.kind, 'none');
  }
});

// ---------------------------------------------------------------------------
// 4. Structural & semantic corruption attacks
// ---------------------------------------------------------------------------

test('Attack ①: FHD Reserved_bit (0x08), Unused_bit (0x10), or both (0x18) set to 1 -> false', async () => {
  const payload = encodeJsonl([{ type: 'session_end', final_answer: 'ok' }]);
  const valid = compressWithChecksum(payload);

  for (const badBits of [0x08, 0x10, 0x18]) {
    const mutated = Uint8Array.from(valid);
    mutated[4] = mutated[4]! | badBits;
    const res = await verifyDshZstdArchiveBuffer(mutated);
    assert.equal(res.verified, false, `FHD bitmask 0x${badBits.toString(16)} must be rejected`);
    assert.equal(res.side_effect_evidence.kind, 'none');

    // Also on a handcrafted Raw frame with valid checksum so rejection is purely FHD validation.
    const rawFrame = buildHandcraftedFrame({
      descriptor: 0x04 | badBits,
      blocks: [{ type: 0, data: payload }],
    });
    const rawRes = await verifyDshZstdArchiveBuffer(rawFrame);
    assert.equal(rawRes.verified, false);
    assert.equal(rawRes.side_effect_evidence.kind, 'none');
  }
});

test('Attack ②: Block_Type === 3 (Reserved) -> false', async () => {
  const reservedBlockFrame = buildHandcraftedFrame({
    descriptor: 0x04,
    blocks: [{ type: 3, payloadLength: 4 }],
  });
  const res = await verifyDshZstdArchiveBuffer(reservedBlockFrame);
  assert.equal(res.verified, false);
  assert.equal(res.side_effect_evidence.kind, 'none');
});

test('Attack ③: trailing garbage bytes (1 byte, 3 bytes, 4-byte invalid magic) -> false', async () => {
  const valid = compressWithChecksum(encodeJsonl([{ type: 'session_end', final_answer: 'ok' }]));

  for (const garbage of [
    Uint8Array.of(0x00),
    Uint8Array.of(0x0a, 0x0b, 0x0c),
    Uint8Array.of(0xde, 0xad, 0xbe, 0xef),
  ]) {
    const poisoned = Buffer.concat([valid, garbage]);
    const res = await verifyDshZstdArchiveBuffer(poisoned);
    assert.equal(res.verified, false, `trailing ${garbage.byteLength} byte(s) must fail`);
    assert.equal(res.side_effect_evidence.kind, 'none');
  }
});

test('Attack ④: flipping any single bit (all 32 bits) of Content_Checksum -> false', async () => {
  const valid = compressWithChecksum(encodeJsonl([{ type: 'session_end', final_answer: 'checksum-guard' }]));
  const checksumOffset = valid.byteLength - 4;

  for (let bit = 0; bit < 32; bit++) {
    const corrupted = Uint8Array.from(valid);
    const byteIdx = checksumOffset + (bit >>> 3);
    corrupted[byteIdx] = corrupted[byteIdx]! ^ (1 << (bit & 7));

    const res = await verifyDshZstdArchiveBuffer(corrupted);
    assert.equal(res.verified, false, `checksum bit ${bit} flip must fail`);
    assert.equal(res.checksum_verified, false);
    assert.equal(res.side_effect_evidence.kind, 'none');
  }

  // In a multi-frame archive, corrupting Frame 1's checksum while Frame 2 is valid must still fail.
  const f1 = Uint8Array.from(compressWithChecksum(Buffer.from('{"type":"session_start"}\n', 'utf8')));
  const f2 = compressWithChecksum(Buffer.from('{"type":"session_end"}\n', 'utf8'));
  f1[f1.byteLength - 1] = f1[f1.byteLength - 1]! ^ 0x01;
  const multiRes = await verifyDshZstdArchiveBuffer(Buffer.concat([f1, f2]));
  assert.equal(multiRes.verified, false);
  assert.equal(multiRes.side_effect_evidence.kind, 'none');
});

test('Attack ⑤: Frame_Content_Size mismatch against actual decoded length -> false', async () => {
  const payload = encodeJsonl([{ type: 'session_end', final_answer: 'exact-len' }]);
  assert.ok(payload.byteLength > 10 && payload.byteLength < 250);

  // Handcraft Raw frames with valid Content_Checksum for actual payload, only lying about FCS.
  for (const claimedFcs of [payload.byteLength - 1, payload.byteLength + 1, 0]) {
    const badFcsFrame = buildHandcraftedFrame({
      descriptor: 0x24, // Single_Segment=1, FCS_flag=0 (1-byte FCS), Checksum=1
      fcsBytes: Uint8Array.of(claimedFcs),
      blocks: [{ type: 0, data: payload }],
    });
    const res = await verifyDshZstdArchiveBuffer(badFcsFrame);
    assert.equal(res.verified, false, `claimed FCS=${claimedFcs} vs actual=${payload.byteLength} must fail`);
    assert.equal(res.side_effect_evidence.kind, 'none');
  }

  // Also test zstdCompressSync frame with FCS byte mutated (+1).
  const compressed = compressWithChecksum(payload);
  assert.equal(compressed[5], payload.byteLength);
  const mutatedCompressed = Uint8Array.from(compressed);
  mutatedCompressed[5] = payload.byteLength + 1;
  const mutatedRes = await verifyDshZstdArchiveBuffer(mutatedCompressed);
  assert.equal(mutatedRes.verified, false);
  assert.equal(mutatedRes.side_effect_evidence.kind, 'none');

  // FCS_flag=3 exceeding Number.MAX_SAFE_INTEGER must fail safely.
  const hugeFcs = new Uint8Array(8);
  new DataView(hugeFcs.buffer).setBigUint64(0, BigInt(Number.MAX_SAFE_INTEGER) + 1n, true);
  const hugeFrame = buildHandcraftedFrame({
    descriptor: 0xe4,
    fcsBytes: hugeFcs,
    blocks: [{ type: 0, data: payload }],
  });
  const hugeRes = await verifyDshZstdArchiveBuffer(hugeFrame);
  assert.equal(hugeRes.verified, false);
  assert.equal(hugeRes.side_effect_evidence.kind, 'none');
});

test('Attack ⑥: invalid JSONL, invalid UTF-8, non-object JSON, and unterminated session -> false', async () => {
  const semanticAttacks: readonly {
    readonly label: string;
    readonly raw: Uint8Array;
    readonly expectChecksumVerified: boolean;
    readonly expectTerminatorFound: boolean;
  }[] = [
    {
      label: 'corrupted non-JSON line',
      raw: Buffer.from('{"type":"session_start"}\n{broken-json\n{"type":"session_end"}\n', 'utf8'),
      expectChecksumVerified: false,
      expectTerminatorFound: false,
    },
    {
      label: 'session_end followed by trailing non-JSON final line without LF',
      raw: Buffer.from('{"type":"session_end","final_answer":"ok"}\n{trailing-corrupt', 'utf8'),
      expectChecksumVerified: true,
      expectTerminatorFound: true,
    },
    {
      label: 'non-object JSON primitive',
      raw: Buffer.from('123\n{"type":"session_end"}\n', 'utf8'),
      expectChecksumVerified: false,
      expectTerminatorFound: false,
    },
    {
      label: 'non-object JSON array',
      raw: Buffer.from('["a","b"]\n{"type":"session_end"}\n', 'utf8'),
      expectChecksumVerified: false,
      expectTerminatorFound: false,
    },
    {
      label: 'blank JSONL line',
      raw: Buffer.from('{"type":"session_start"}\n\n{"type":"session_end"}\n', 'utf8'),
      expectChecksumVerified: false,
      expectTerminatorFound: false,
    },
    {
      label: 'invalid UTF-8 bytes mid-stream',
      raw: Buffer.concat([
        Buffer.from('{"type":"assistant","text":"', 'utf8'),
        Uint8Array.of(0xff, 0xfe, 0x80),
        Buffer.from('"}\n{"type":"session_end"}\n', 'utf8'),
      ]),
      expectChecksumVerified: false,
      expectTerminatorFound: false,
    },
    {
      label: 'incomplete trailing UTF-8 sequence at EOF',
      raw: Buffer.concat([
        Buffer.from('{"type":"session_end","final_answer":"', 'utf8'),
        Uint8Array.of(0xe4, 0xb8),
      ]),
      expectChecksumVerified: true,
      expectTerminatorFound: false,
    },
    {
      label: 'unterminated session (missing terminator)',
      raw: encodeJsonl([
        { type: 'session_start', session_id: 'incomplete-1' },
        { type: 'assistant', content: 'still working...' },
      ]),
      expectChecksumVerified: true,
      expectTerminatorFound: false,
    },
    {
      label: 'tool completion status does not satisfy session terminator',
      raw: encodeJsonl([
        { type: 'session_start', session_id: 'incomplete-2' },
        { type: 'tool_call', name: 'bash', status: 'completed' },
        { type: 'assistant', content: 'session_end mentioned in prose only' },
      ]),
      expectChecksumVerified: true,
      expectTerminatorFound: false,
    },
    {
      label: 'new turn_start after previous turn_end resets terminatorFound',
      raw: encodeJsonl([
        { type: 'turn_start' },
        { type: 'turn_end', final_answer: 'turn 1' },
        { type: 'turn_start' },
        { type: 'assistant', content: 'crashed mid-turn-2' },
      ]),
      expectChecksumVerified: true,
      expectTerminatorFound: false,
    },
    {
      label: 'empty decompressed payload',
      raw: new Uint8Array(0),
      expectChecksumVerified: true,
      expectTerminatorFound: false,
    },
  ];

  for (const item of semanticAttacks) {
    const frame = compressWithChecksum(item.raw);
    const res = await verifyDshZstdArchiveBuffer(frame);
    assert.equal(res.verified, false, `${item.label} must return verified=false`);
    assert.equal(res.side_effect_evidence.kind, 'none');
    assert.equal(res.checksum_verified, item.expectChecksumVerified);
    assert.equal(res.terminator_found, item.expectTerminatorFound);
  }

  // Empty archive buffer & skippable-only archive.
  for (const emptyLike of [new Uint8Array(0), makeSkippableFrame(0x0, Buffer.from('only-skip'))]) {
    const res = await verifyDshZstdArchiveBuffer(emptyLike);
    assert.equal(res.verified, false);
    assert.equal(res.side_effect_evidence.kind, 'none');
  }
});

test('Attack ⑦: maxUncompressedBytes trips immediately (both FCS upfront and streaming RLE bomb)', async () => {
  // 1) Upfront rejection when declared FCS > maxUncompressedBytes.
  const normalPayload = encodeJsonl([
    { type: 'session_start', session_id: 'limit-1' },
    { type: 'session_end', final_answer: 'A'.repeat(200) },
  ]);
  const normalFrame = compressWithChecksum(normalPayload);
  const fcsLimitRes = await verifyDshZstdArchiveBuffer(normalFrame, {
    maxUncompressedBytes: normalPayload.byteLength - 1,
  });
  assert.equal(fcsLimitRes.verified, false);
  assert.equal(fcsLimitRes.uncompressed_bytes, 0);
  assert.equal(fcsLimitRes.side_effect_evidence.kind, 'none');

  // 2) Streaming circuit-breaker without FCS: Frame 1 small, Frame 2+3 128 KiB RLE bomb each.
  const f1 = buildHandcraftedFrame({
    descriptor: 0x04, // No FCS, Checksum=1
    windowDescriptor: 0x38, // 128 KiB window
    blocks: [{ type: 0, data: Buffer.from('{"type":"session_start"}\n', 'utf8') }],
  });
  const rleBombFrame = buildHandcraftedFrame({
    descriptor: 0x04, // No FCS, Checksum=1
    windowDescriptor: 0x38, // 128 KiB window
    blocks: [{ type: 1, byte: 0x20, repeat: 128 * 1024 }],
  });
  const f3 = compressWithChecksum(Buffer.from('{"type":"session_end"}\n', 'utf8'));

  const bombArchive = Buffer.concat([f1, rleBombFrame, rleBombFrame, f3]);
  const bombRes = await verifyDshZstdArchiveBuffer(bombArchive, { maxUncompressedBytes: 1024 });
  assert.equal(bombRes.verified, false);
  assert.equal(bombRes.side_effect_evidence.kind, 'none');
  assert.ok(
    bombRes.uncompressed_bytes <= 1024,
    `circuit-breaker must stop before recording > maxUncompressedBytes, got ${bombRes.uncompressed_bytes}`,
  );
});

test('Attack extra: structural bounds (blockLimit > window, missing Last_Block, maxFrames, invalid limits)', async () => {
  // Block_Size > Window_Size (Window_Descriptor=0x00 -> 1024 bytes, Block_Size=1025).
  const oversizedBlock = buildHandcraftedFrame({
    descriptor: 0x04,
    windowDescriptor: 0x00, // 1024 B window
    blocks: [{ type: 0, data: new Uint8Array(1025) }],
  });
  assert.equal((await verifyDshZstdArchiveBuffer(oversizedBlock)).verified, false);

  // Missing Last_Block=1 (Last_Block=0 followed by EOF).
  const missingLastBlock = buildHandcraftedFrame({
    descriptor: 0x04,
    forceNonLastBlock: true,
    blocks: [{ type: 0, data: encodeJsonl([{ type: 'session_end' }]) }],
  });
  assert.equal((await verifyDshZstdArchiveBuffer(missingLastBlock)).verified, false);

  // maxFrames exceeded (including skippable frames consuming the walk budget).
  const frame = compressWithChecksum(encodeJsonl([{ type: 'session_end' }]));
  const twoWalkFrames = Buffer.concat([makeSkippableFrame(0x0, Uint8Array.of(1)), frame]);
  assert.equal((await verifyDshZstdArchiveBuffer(twoWalkFrames, { maxFrames: 1 })).verified, false);

  // Invalid limit options.
  assert.equal((await verifyDshZstdArchiveBuffer(frame, { maxUncompressedBytes: -1 })).verified, false);
  assert.equal((await verifyDshZstdArchiveBuffer(frame, { maxFrames: 0 })).verified, false);

  // Skippable frame claiming 4 GiB payload must reject immediately without over-reading.
  const hugeSkip = new Uint8Array(8);
  const hugeSkipView = new DataView(hugeSkip.buffer);
  hugeSkipView.setUint32(0, SKIPPABLE_MAGIC_BASE, true);
  hugeSkipView.setUint32(4, 0xffff_ffff, true);
  assert.equal((await verifyDshZstdArchiveBuffer(hugeSkip)).verified, false);

  // Native multi-block compressed frame (>128 KiB JSONL) passes intact and fails when truncated mid-frame.
  const largeLines: string[] = [];
  for (let i = 0; i < 1600; i++) {
    // Include index-varied content so zstd produces > 128 KiB compressed across multiple blocks.
    largeLines.push(JSON.stringify({
      type: 'assistant',
      seq: i,
      payload: makePatternBytes(96, i & 0xff).reduce((acc, b) => acc + b.toString(16).padStart(2, '0'), ''),
    }));
  }
  largeLines.push(JSON.stringify({ type: 'session_end', session_id: 'multi-block', final_answer: 'done' }));
  const largeRaw = Buffer.from(largeLines.join('\n') + '\n', 'utf8');
  assert.ok(largeRaw.byteLength > 256 * 1024);
  const largeZstd = compressWithChecksum(largeRaw);
  assert.equal(largeZstd[4]! >>> 6, 2, 'expected FCS_flag=2 (4-byte FCS) for >64 KiB payload');
  const largeRes = await verifyDshZstdArchiveBuffer(largeZstd);
  assert.equal(largeRes.verified, true);
  assert.equal(largeRes.frames, 1);
  assert.equal(largeRes.uncompressed_bytes, largeRaw.byteLength);
  assert.equal(largeRes.session_id, 'multi-block');
  assert.equal(largeRes.final_answer, 'done');
  assert.equal(largeRes.side_effect_evidence.kind, 'archive_verified');

  // Spot-check truncation points across header, mid-blocks, and checksum bytes of the >128 KiB frame.
  for (const cut of [0, 1, 5, 9, 64, Math.floor(largeZstd.byteLength / 2), largeZstd.byteLength - 4, largeZstd.byteLength - 1]) {
    const truncRes = await verifyDshZstdArchiveBuffer(largeZstd.subarray(0, cut));
    assert.equal(truncRes.verified, false, `multi-block cut=${cut} must fail`);
    assert.equal(truncRes.side_effect_evidence.kind, 'none');
  }
});

test('Regression: an untyped status-only record cannot terminate an archive', async () => {
  const frame = compressWithChecksum(encodeJsonl([{ status: 'completed' }]));
  const result = await verifyDshZstdArchiveBuffer(frame);
  assert.equal(result.verified, false);
  assert.equal(result.reason, 'missing_terminator');
  assert.equal(result.terminator_found, false);
  assert.equal(result.side_effect_evidence.kind, 'none');
});

test('Regression: camelCase toolCall/toolUse/functionCall events count as tool calls', async () => {
  const frame = compressWithChecksum(encodeJsonl([
    { type: 'toolCall' },
    { type: 'toolUse' },
    { type: 'functionCall' },
    { type: 'session_end', final_answer: 'done' },
  ]));
  const result = await verifyDshZstdArchiveBuffer(frame);
  assert.equal(result.verified, true);
  assert.equal(result.terminator_found, true);
  assert.equal(result.tool_call_count, 3);
  assert.equal(result.side_effect_evidence.kind, 'archive_verified');
});

test('Regression: real DSH v4 slash events (turn/start, tool/call, turn/end) and reopened turn reset', async () => {
  const completedV4 = compressWithChecksum(encodeJsonl([
    { type: 'session', version: 4, id: 'session-real-v4' },
    { type: 'turn/start', seq: 1, data: { turn: 1 } },
    { type: 'tool/call', seq: 2, data: { turn: 1, step: 1, name: 'read' } },
    { type: 'assistant/message', seq: 3, data: { message: { role: 'assistant', content: 'ok' }, usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } } },
    { type: 'turn/end', seq: 4, data: { turn: 1, reason: { kind: 'completed' } } },
  ]));
  const ok = await verifyDshZstdArchiveBuffer(completedV4);
  assert.equal(ok.verified, true);
  assert.equal(ok.session_id, 'session-real-v4');
  assert.equal(ok.tool_call_count, 1);
  assert.equal(ok.terminator_found, true);
  assert.deepEqual(ok.usage, { input_tokens: 10, output_tokens: 5, total_tokens: 15 });

  // Reopened turn 2 crashing before its own turn/end must fail closed despite turn 1 having turn/end.
  const reopenedCrashed = Buffer.concat([
    completedV4,
    compressWithChecksum(encodeJsonl([{ type: 'turn/start', seq: 5, data: { turn: 2 } }])),
  ]);
  const bad = await verifyDshZstdArchiveBuffer(reopenedCrashed);
  assert.equal(bad.verified, false);
  assert.equal(bad.terminator_found, false);
  assert.equal(bad.side_effect_evidence.kind, 'none');
});

test('Regression: DSH v4 assistant text content blocks form finalAnswer without affecting tool counts', async () => {
  const frame = compressWithChecksum(encodeJsonl([
    { type: 'session', version: 4, id: 'session-array-content' },
    { type: 'turn/start', seq: 1, data: { turn: 1 } },
    {
      type: 'assistant/message',
      seq: 2,
      data: { message: { role: 'assistant', content: [
        { type: 'text', text: 'Chunk one ' },
        { type: 'reasoning', text: 'not part of the answer' },
        { type: 'tool_use', name: 'read_file' },
        { type: 'text', text: 'chunk two.' },
      ] } },
    },
    { type: 'turn/end', seq: 3, data: { turn: 1, reason: { kind: 'completed' } } },
  ]));
  const result = await verifyDshZstdArchiveBuffer(frame);
  assert.equal(result.verified, true);
  assert.equal(result.session_id, 'session-array-content');
  assert.equal(result.final_answer, 'Chunk one chunk two.');
  assert.equal(result.tool_call_count, 1);
  assert.equal(result.checksum_verified, true);
});
