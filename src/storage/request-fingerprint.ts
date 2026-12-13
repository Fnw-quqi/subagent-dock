import { createHash } from 'node:crypto';
import { type RequestFingerprintFn } from '../shared/index.js';

const INTENT_FIELDS = [
  'name',
  'engine',
  'model',
  'provider',
  'prompt',
  'cwd',
  'permission_mode',
  'session_id',
  'reasoning_effort',
  'timeout_sec',
  'auto_resume',
  'write_paths',
  'completion_manifest',
] as const;

function canonicalize(value: unknown, seen: WeakSet<object>): unknown {
  if (value === undefined) return undefined;
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new TypeError('Cannot fingerprint a non-finite number');
    }
    return value;
  }
  if (typeof value !== 'object') {
    throw new TypeError('Cannot fingerprint an unsupported value');
  }
  if (seen.has(value)) {
    throw new TypeError('Cannot fingerprint a circular structure');
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => {
        const next = canonicalize(item, seen);
        return next === undefined ? null : next;
      });
    }
    const record = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      const next = canonicalize(record[key], seen);
      if (next !== undefined) out[key] = next;
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function canonicalJson(value: unknown): string {
  const canonical = canonicalize(value, new WeakSet());
  if (canonical === undefined) {
    throw new TypeError('Cannot fingerprint an empty value');
  }
  return JSON.stringify(canonical);
}

/** Deterministic sha256 over user-intent fields. Ignores idempotency_key and metadata. */
export const computeRequestFingerprint: RequestFingerprintFn = (task) => {
  const picked: Record<string, unknown> = {};
  for (const key of INTENT_FIELDS) {
    const value = task[key];
    if (value !== undefined) picked[key] = value;
  }
  const hex = createHash('sha256').update(canonicalJson(picked), 'utf8').digest('hex');
  return `sha256:${hex}`;
};
