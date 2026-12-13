export const SADOCK_ERROR_CLASSES = [
  'hard',
  'throttle',
  'transient',
  'contention',
  'admission',
  'terminal',
] as const;
export type SadockErrorClass = (typeof SADOCK_ERROR_CLASSES)[number];

export const SADOCK_ERROR_CODES = [
  'AUTH',
  'QUOTA',
  'INVALID_REQUEST',
  'PI_AI_ERROR',
  'CWD_MISMATCH',
  'IMAGE_OFFLOAD_REQUIRED',
  'NOT_ADOPTABLE',
  'RECURSION_BLOCKED',
  'ENGINE_UNAVAILABLE',
  'RATE_LIMIT',
  'OVERLOAD',
  'JOB_TIMEOUT',
  'TRANSPORT',
  'EMPTY_RESPONSE',
  'SERVER',
  'ORPHAN_LOST',
  'SESSION_BUSY',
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
  'CANCELLED',
  'INTERNAL_ERROR',
] as const;
export type SadockErrorCode = (typeof SADOCK_ERROR_CODES)[number];

export interface ErrorTaxonomyEntry {
  readonly errorClass: SadockErrorClass;
  readonly statusCode: number;
  readonly defaultRetryable: boolean;
  readonly feedsBreaker: boolean;
}

function entry(
  errorClass: SadockErrorClass,
  statusCode: number,
  feedsBreaker = false,
): ErrorTaxonomyEntry {
  return {
    errorClass,
    statusCode,
    defaultRetryable:
      errorClass === 'throttle' || errorClass === 'transient' || errorClass === 'contention',
    feedsBreaker,
  };
}

// PRD §3.1.1: HTTP status is not a retry or breaker signal (QUOTA and RATE_LIMIT share 429).
export const ERROR_TAXONOMY: Readonly<Record<SadockErrorCode, ErrorTaxonomyEntry>> = {
  AUTH: entry('hard', 401, true),
  QUOTA: entry('hard', 429, true),
  INVALID_REQUEST: entry('hard', 400),
  PI_AI_ERROR: entry('hard', 502),
  CWD_MISMATCH: entry('hard', 409),
  IMAGE_OFFLOAD_REQUIRED: entry('hard', 413),
  NOT_ADOPTABLE: entry('hard', 409),
  RECURSION_BLOCKED: entry('hard', 403),
  ENGINE_UNAVAILABLE: entry('hard', 503),
  RATE_LIMIT: entry('throttle', 429),
  OVERLOAD: entry('throttle', 503),
  JOB_TIMEOUT: entry('transient', 504),
  TRANSPORT: entry('transient', 502),
  EMPTY_RESPONSE: entry('transient', 502),
  SERVER: entry('transient', 502),
  ORPHAN_LOST: entry('transient', 500),
  SESSION_BUSY: entry('contention', 409),
  INVALID_ARGUMENT: entry('admission', 400),
  IDEMPOTENCY_CONFLICT: entry('admission', 409),
  WRITE_SET_CONFLICT: entry('admission', 409),
  CONFIG_VERSION_CONFLICT: entry('admission', 409),
  FORBIDDEN_UI_BINARY_EDIT: entry('admission', 403),
  UNAUTHORIZED: entry('admission', 401),
  ORIGIN_REJECTED: entry('admission', 403),
  NOT_FOUND: entry('admission', 404),
  CHANNEL_BREAKER_OPEN: entry('admission', 503),
  DAEMON_UNAVAILABLE: entry('admission', 503),
  CANCELLED: entry('terminal', 499),
  INTERNAL_ERROR: entry('terminal', 500),
};

export interface SadockErrorOptions {
  statusCode?: number;
  retryable?: boolean;
  details?: Record<string, unknown>;
  cause?: unknown;
}

export interface SerializedSadockError {
  code: SadockErrorCode;
  errorClass: SadockErrorClass;
  message: string;
  retryable: boolean;
  details?: Record<string, unknown>;
}

export class SadockError extends Error {
  public readonly code: SadockErrorCode;
  public readonly errorClass: SadockErrorClass;
  public readonly statusCode: number;
  public readonly retryable: boolean;
  public readonly feedsBreaker: boolean;
  public readonly details?: Record<string, unknown>;

  constructor(code: SadockErrorCode, message: string, options: SadockErrorOptions = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    const metadata = ERROR_TAXONOMY[code];
    this.name = 'SadockError';
    this.code = code;
    this.errorClass = metadata.errorClass;
    this.statusCode = options.statusCode ?? metadata.statusCode;
    this.retryable = options.retryable ?? metadata.defaultRetryable;
    this.feedsBreaker = metadata.feedsBreaker;
    if (options.details !== undefined) {
      this.details = options.details;
    }
  }

  public toJSON(): SerializedSadockError {
    const out: SerializedSadockError = {
      code: this.code,
      errorClass: this.errorClass,
      message: this.message,
      retryable: this.retryable,
    };
    if (this.details !== undefined) {
      out.details = this.details;
    }
    return out;
  }
}

export function createSadockError(
  code: SadockErrorCode,
  message: string,
  options?: SadockErrorOptions,
): SadockError {
  return new SadockError(code, message, options);
}

export function isSadockError(value: unknown): value is SadockError {
  return value instanceof SadockError;
}

export function toSerializedError(err: unknown): { statusCode: number; error: SerializedSadockError } {
  const error = isSadockError(err)
    ? err
    : createSadockError('INTERNAL_ERROR', err instanceof Error ? err.message : String(err));
  return { statusCode: error.statusCode, error: error.toJSON() };
}
