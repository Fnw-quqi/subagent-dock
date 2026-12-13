import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  ERROR_TAXONOMY,
  SADOCK_ERROR_CLASSES,
  SADOCK_ERROR_CODES,
  SadockError,
  createSadockError,
  isSadockError,
  toSerializedError,
  type SadockErrorClass,
  type SadockErrorCode,
} from '../../src/shared/errors.js';

const EXPECTED_CLASSES: readonly SadockErrorClass[] = [
  'hard',
  'throttle',
  'transient',
  'contention',
  'admission',
  'terminal',
];

const EXPECTED_CLASS_PARTITION: Readonly<Record<SadockErrorClass, readonly SadockErrorCode[]>> = {
  hard: [
    'AUTH',
    'QUOTA',
    'INVALID_REQUEST',
    'PI_AI_ERROR',
    'CWD_MISMATCH',
    'IMAGE_OFFLOAD_REQUIRED',
    'NOT_ADOPTABLE',
    'RECURSION_BLOCKED',
    'ENGINE_UNAVAILABLE',
  ],
  throttle: ['RATE_LIMIT', 'OVERLOAD'],
  transient: ['JOB_TIMEOUT', 'TRANSPORT', 'EMPTY_RESPONSE', 'SERVER', 'ORPHAN_LOST'],
  contention: ['SESSION_BUSY'],
  admission: [
    'INVALID_ARGUMENT',
    'IDEMPOTENCY_CONFLICT',
    'WRITE_SET_CONFLICT',
    'CONFIG_VERSION_CONFLICT',
    'FORBIDDEN_UI_BINARY_EDIT',
    'UNAUTHORIZED',
    'ORIGIN_REJECTED',
    'NOT_FOUND',
    'CHANNEL_BREAKER_OPEN',
    'DAEMON_UNAVAILABLE',
  ],
  terminal: ['CANCELLED', 'INTERNAL_ERROR'],
};

const EXPECTED_HTTP_STATUS: Readonly<Record<SadockErrorCode, number>> = {
  AUTH: 401,
  QUOTA: 429,
  INVALID_REQUEST: 400,
  PI_AI_ERROR: 502,
  CWD_MISMATCH: 409,
  IMAGE_OFFLOAD_REQUIRED: 413,
  NOT_ADOPTABLE: 409,
  RECURSION_BLOCKED: 403,
  ENGINE_UNAVAILABLE: 503,
  RATE_LIMIT: 429,
  OVERLOAD: 503,
  JOB_TIMEOUT: 504,
  TRANSPORT: 502,
  EMPTY_RESPONSE: 502,
  SERVER: 502,
  ORPHAN_LOST: 500,
  SESSION_BUSY: 409,
  INVALID_ARGUMENT: 400,
  IDEMPOTENCY_CONFLICT: 409,
  WRITE_SET_CONFLICT: 409,
  CONFIG_VERSION_CONFLICT: 409,
  FORBIDDEN_UI_BINARY_EDIT: 403,
  UNAUTHORIZED: 401,
  ORIGIN_REJECTED: 403,
  NOT_FOUND: 404,
  CHANNEL_BREAKER_OPEN: 503,
  DAEMON_UNAVAILABLE: 503,
  CANCELLED: 499,
  INTERNAL_ERROR: 500,
};

const CONFLICT_CODES: readonly SadockErrorCode[] = [
  'IDEMPOTENCY_CONFLICT',
  'WRITE_SET_CONFLICT',
  'CONFIG_VERSION_CONFLICT',
  'NOT_ADOPTABLE',
  'CWD_MISMATCH',
  'SESSION_BUSY',
];

const RETRYABLE_CLASSES = new Set<SadockErrorClass>(['throttle', 'transient', 'contention']);
const BREAKER_FEEDING_CODES = new Set<SadockErrorCode>(['AUTH', 'QUOTA']);

describe('PRD §3.1.1 canonical error taxonomy', () => {
  it('defines exactly 6 classes, 29 unique canonical codes, and complete taxonomy entries', () => {
    assert.equal(SADOCK_ERROR_CLASSES.length, 6);
    assert.deepEqual([...SADOCK_ERROR_CLASSES], [...EXPECTED_CLASSES]);

    assert.equal(SADOCK_ERROR_CODES.length, 29);
    const uniqueCodes = new Set(SADOCK_ERROR_CODES);
    assert.equal(uniqueCodes.size, 29, 'SADOCK_ERROR_CODES must not contain duplicates');

    const taxonomyKeys = Object.keys(ERROR_TAXONOMY);
    assert.equal(taxonomyKeys.length, 29);
    assert.deepEqual([...taxonomyKeys].sort(), [...SADOCK_ERROR_CODES].sort());

    for (const code of SADOCK_ERROR_CODES) {
      const meta = ERROR_TAXONOMY[code];
      assert.ok(meta !== undefined, `Missing taxonomy entry for ${code}`);
      assert.ok(SADOCK_ERROR_CLASSES.includes(meta.errorClass), `Invalid class for ${code}`);
      assert.equal(Number.isInteger(meta.statusCode), true, `Non-integer statusCode for ${code}`);
      assert.ok(meta.statusCode >= 400 && meta.statusCode <= 599, `Unexpected status ${meta.statusCode} for ${code}`);
      assert.equal(typeof meta.defaultRetryable, 'boolean');
      assert.equal(typeof meta.feedsBreaker, 'boolean');
    }
  });

  it('partitions all 29 codes into the exact per-class counts (9/2/5/1/10/2)', () => {
    const expectedCounts: Record<SadockErrorClass, number> = {
      hard: 9,
      throttle: 2,
      transient: 5,
      contention: 1,
      admission: 10,
      terminal: 2,
    };

    let total = 0;
    for (const errorClass of SADOCK_ERROR_CLASSES) {
      const actualCodes = SADOCK_ERROR_CODES.filter(
        (code) => ERROR_TAXONOMY[code].errorClass === errorClass,
      );
      const expectedCodes = EXPECTED_CLASS_PARTITION[errorClass];
      assert.equal(
        actualCodes.length,
        expectedCounts[errorClass],
        `Unexpected count for class ${errorClass}`,
      );
      assert.deepEqual(
        [...actualCodes].sort(),
        [...expectedCodes].sort(),
        `Unexpected code partition for class ${errorClass}`,
      );
      total += actualCodes.length;
    }

    assert.equal(total, 29);
  });

  it('enforces retryable & breaker invariants and distinguishes QUOTA vs RATE_LIMIT on HTTP 429', () => {
    for (const code of SADOCK_ERROR_CODES) {
      const meta = ERROR_TAXONOMY[code];
      const expectedRetryable = RETRYABLE_CLASSES.has(meta.errorClass);
      assert.equal(
        meta.defaultRetryable,
        expectedRetryable,
        `${code} (${meta.errorClass}) defaultRetryable mismatch`,
      );

      const expectedBreaker = BREAKER_FEEDING_CODES.has(code);
      assert.equal(
        meta.feedsBreaker,
        expectedBreaker,
        `${code} feedsBreaker mismatch`,
      );
    }

    const quota = ERROR_TAXONOMY.QUOTA;
    const rateLimit = ERROR_TAXONOMY.RATE_LIMIT;
    assert.equal(quota.statusCode, 429);
    assert.equal(rateLimit.statusCode, 429);
    assert.equal(quota.errorClass, 'hard');
    assert.equal(quota.defaultRetryable, false);
    assert.equal(quota.feedsBreaker, true);
    assert.equal(rateLimit.errorClass, 'throttle');
    assert.equal(rateLimit.defaultRetryable, true);
    assert.equal(rateLimit.feedsBreaker, false);
  });

  it('maps all conflict-type codes to HTTP 409 and preserves canonical HTTP statuses', () => {
    for (const code of CONFLICT_CODES) {
      assert.equal(ERROR_TAXONOMY[code].statusCode, 409, `${code} must map to HTTP 409`);
    }

    for (const code of SADOCK_ERROR_CODES) {
      if (code.endsWith('_CONFLICT')) {
        assert.equal(ERROR_TAXONOMY[code].statusCode, 409, `${code} must map to HTTP 409`);
      }
      assert.equal(
        ERROR_TAXONOMY[code].statusCode,
        EXPECTED_HTTP_STATUS[code],
        `Unexpected HTTP status for ${code}`,
      );
    }
  });
});

describe('SadockError construction, serialization, and wrapping', () => {
  it('populates taxonomy defaults cleanly when created via constructor or createSadockError', () => {
    const err = createSadockError('SESSION_BUSY', 'session already locked');
    assert.equal(err instanceof Error, true);
    assert.equal(err instanceof SadockError, true);
    assert.equal(err.name, 'SadockError');
    assert.equal(err.code, 'SESSION_BUSY');
    assert.equal(err.errorClass, 'contention');
    assert.equal(err.statusCode, 409);
    assert.equal(err.retryable, true);
    assert.equal(err.feedsBreaker, false);
    assert.equal(err.message, 'session already locked');
    assert.equal(err.details, undefined);
    assert.equal(err.cause, undefined);
    assert.equal(Object.hasOwn(err, 'cause'), false);
  });

  it('supports custom retryable/statusCode overrides, cause chaining, and details.engine_code preservation', () => {
    const rootCause = new Error('upstream 429 from vendor');
    const err = new SadockError('RATE_LIMIT', 'throttled by relay', {
      statusCode: 503,
      retryable: false,
      cause: rootCause,
      details: { engine_code: 'rate_limit_exceeded', retry_after_ms: 12_000 },
    });

    assert.equal(err.code, 'RATE_LIMIT');
    assert.equal(err.errorClass, 'throttle');
    assert.equal(err.feedsBreaker, false);
    assert.equal(err.statusCode, 503);
    assert.equal(err.retryable, false);
    assert.equal(err.cause, rootCause);
    assert.deepEqual(err.details, { engine_code: 'rate_limit_exceeded', retry_after_ms: 12_000 });

    const json = err.toJSON();
    assert.deepEqual(json, {
      code: 'RATE_LIMIT',
      errorClass: 'throttle',
      message: 'throttled by relay',
      retryable: false,
      details: { engine_code: 'rate_limit_exceeded', retry_after_ms: 12_000 },
    });
    assert.equal(Object.hasOwn(json, 'statusCode'), false);

    const serialized = toSerializedError(err);
    assert.deepEqual(serialized, {
      statusCode: 503,
      error: json,
    });

    const falsyCauseErr = createSadockError('TRANSPORT', 'eof', { cause: 0 });
    assert.equal(falsyCauseErr.cause, 0);

    const retryOverrideErr = createSadockError('PI_AI_ERROR', 'override test', {
      retryable: true,
      details: { engine_code: 'step_truncated' },
    });
    assert.equal(retryOverrideErr.errorClass, 'hard');
    assert.equal(retryOverrideErr.statusCode, 502);
    assert.equal(retryOverrideErr.retryable, true);
    assert.equal(retryOverrideErr.toJSON().retryable, true);
    assert.equal(retryOverrideErr.toJSON().details?.engine_code, 'step_truncated');
  });

  it('omits the details key completely when details is undefined', () => {
    const err = createSadockError('AUTH', 'missing api key');
    const json = err.toJSON();
    assert.equal(Object.hasOwn(json, 'details'), false);
    assert.deepEqual(Object.keys(json).sort(), ['code', 'errorClass', 'message', 'retryable']);

    const serialized = toSerializedError(err);
    assert.equal(serialized.statusCode, 401);
    assert.equal(Object.hasOwn(serialized.error, 'details'), false);
    assert.equal(JSON.parse(JSON.stringify(serialized.error)).details, undefined);
    assert.equal('details' in JSON.parse(JSON.stringify(serialized.error)), false);
  });

  it('identifies SadockError instances accurately with isSadockError', () => {
    assert.equal(isSadockError(new SadockError('NOT_FOUND', 'missing')), true);
    assert.equal(isSadockError(createSadockError('QUOTA', 'exhausted')), true);

    assert.equal(isSadockError(new Error('plain')), false);
    assert.equal(isSadockError(new TypeError('bad arg')), false);
    assert.equal(
      isSadockError({
        name: 'SadockError',
        code: 'AUTH',
        errorClass: 'hard',
        statusCode: 401,
        retryable: false,
        feedsBreaker: true,
        message: 'spoofed',
      }),
      false,
    );
    assert.equal(isSadockError(null), false);
    assert.equal(isSadockError(undefined), false);
    assert.equal(isSadockError('AUTH'), false);
    assert.equal(isSadockError(500), false);
  });

  it('wraps arbitrary Errors and non-Error primitives into INTERNAL_ERROR (500, terminal, retryable=false)', () => {
    const fromError = toSerializedError(new RangeError('out of bounds'));
    assert.equal(fromError.statusCode, 500);
    assert.deepEqual(fromError.error, {
      code: 'INTERNAL_ERROR',
      errorClass: 'terminal',
      message: 'out of bounds',
      retryable: false,
    });
    assert.equal(Object.hasOwn(fromError.error, 'details'), false);

    const primitiveInputs: readonly unknown[] = ['raw failure', 42, false, null, undefined, { bad: 1 }];
    for (const input of primitiveInputs) {
      const wrapped = toSerializedError(input);
      assert.equal(wrapped.statusCode, 500);
      assert.deepEqual(wrapped.error, {
        code: 'INTERNAL_ERROR',
        errorClass: 'terminal',
        message: String(input),
        retryable: false,
      });
      assert.equal(Object.hasOwn(wrapped.error, 'details'), false);
    }
  });
});
