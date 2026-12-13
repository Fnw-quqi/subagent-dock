// XXH64 uses little-endian input words and arithmetic modulo 2^64.
const MASK64 = 0xffff_ffff_ffff_ffffn;
const PRIME64_1 = 0x9e37_79b1_85eb_ca87n;
const PRIME64_2 = 0xc2b2_ae3d_27d4_eb4fn;
const PRIME64_3 = 0x1656_67b1_9e37_79f9n;
const PRIME64_4 = 0x85eb_ca77_c2b2_ae63n;
const PRIME64_5 = 0x27d4_eb2f_1656_67c5n;

function rotl64(word: bigint, bits: bigint): bigint {
  return ((word << bits) | (word >> (64n - bits))) & MASK64;
}

function round(acc: bigint, word: bigint): bigint {
  const sum = (acc + word * PRIME64_2) & MASK64;
  return (rotl64(sum, 31n) * PRIME64_1) & MASK64;
}

function mergeRound(hash: bigint, lane: bigint): bigint {
  return ((hash ^ round(0n, lane)) * PRIME64_1 + PRIME64_4) & MASK64;
}

/** Incremental XXH64. Digests are snapshots; further updates remain valid. */
export class Xxh64 {
  private readonly seed: bigint;
  private v1: bigint;
  private v2: bigint;
  private v3: bigint;
  private v4: bigint;
  private length = 0n;
  private readonly tail = new Uint8Array(32);
  private readonly tailView = new DataView(this.tail.buffer);
  private tailBytes = 0;

  constructor(seed: bigint = 0n) {
    this.seed = seed & MASK64;
    this.v1 = (this.seed + PRIME64_1 + PRIME64_2) & MASK64;
    this.v2 = (this.seed + PRIME64_2) & MASK64;
    this.v3 = this.seed;
    this.v4 = (this.seed - PRIME64_1) & MASK64;
  }

  private stripe(view: DataView, offset: number): void {
    this.v1 = round(this.v1, view.getBigUint64(offset, true));
    this.v2 = round(this.v2, view.getBigUint64(offset + 8, true));
    this.v3 = round(this.v3, view.getBigUint64(offset + 16, true));
    this.v4 = round(this.v4, view.getBigUint64(offset + 24, true));
  }

  update(chunk: Uint8Array): this {
    this.length += BigInt(chunk.byteLength);
    let offset = 0;
    if (this.tailBytes > 0) {
      offset = Math.min(32 - this.tailBytes, chunk.byteLength);
      this.tail.set(chunk.subarray(0, offset), this.tailBytes);
      this.tailBytes += offset;
      if (this.tailBytes < 32) return this;
      this.stripe(this.tailView, 0);
      this.tailBytes = 0;
    }

    if (offset + 32 <= chunk.byteLength) {
      const view = new DataView(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      for (; offset + 32 <= chunk.byteLength; offset += 32) this.stripe(view, offset);
    }
    if (offset < chunk.byteLength) {
      this.tail.set(chunk.subarray(offset));
      this.tailBytes = chunk.byteLength - offset;
    }
    return this;
  }

  digest64(): bigint {
    let hash: bigint;
    if (this.length >= 32n) {
      hash = (rotl64(this.v1, 1n) + rotl64(this.v2, 7n) +
        rotl64(this.v3, 12n) + rotl64(this.v4, 18n)) & MASK64;
      hash = mergeRound(hash, this.v1);
      hash = mergeRound(hash, this.v2);
      hash = mergeRound(hash, this.v3);
      hash = mergeRound(hash, this.v4);
    } else {
      hash = this.seed + PRIME64_5;
    }
    hash = (hash + this.length) & MASK64;

    let offset = 0;
    for (; offset + 8 <= this.tailBytes; offset += 8) {
      hash ^= round(0n, this.tailView.getBigUint64(offset, true));
      hash = (rotl64(hash, 27n) * PRIME64_1 + PRIME64_4) & MASK64;
    }
    if (offset + 4 <= this.tailBytes) {
      hash ^= (BigInt(this.tailView.getUint32(offset, true)) * PRIME64_1) & MASK64;
      hash = (rotl64(hash, 23n) * PRIME64_2 + PRIME64_3) & MASK64;
      offset += 4;
    }
    for (; offset < this.tailBytes; offset++) {
      hash ^= (BigInt(this.tailView.getUint8(offset)) * PRIME64_5) & MASK64;
      hash = (rotl64(hash, 11n) * PRIME64_1) & MASK64;
    }

    hash ^= hash >> 33n;
    hash = (hash * PRIME64_2) & MASK64;
    hash ^= hash >> 29n;
    hash = (hash * PRIME64_3) & MASK64;
    return hash ^ (hash >> 32n);
  }

  /** RFC 8878 Content_Checksum is the unsigned low word of XXH64 (seed 0). */
  digestLow32(): number {
    return Number(this.digest64() & 0xffff_ffffn);
  }
}

export function xxh64(data: Uint8Array, seed: bigint = 0n): bigint {
  return new Xxh64(seed).update(data).digest64();
}

export function xxh64Low32(data: Uint8Array, seed: bigint = 0n): number {
  return new Xxh64(seed).update(data).digestLow32();
}
