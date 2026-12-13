import { randomBytes } from 'node:crypto';
import {
  DEFAULT_LAUNCH_CODE_TTL_MS,
} from '../shared/constants.js';
import type { IClock } from '../shared/contracts.js';
import { SadockError } from '../shared/errors.js';
import { SystemClock } from '../core/slot-scheduler.js';
import {
  DEFAULT_SSE_TICKET_TTL_MS,
  ITicketStore,
  MAX_ACTIVE_SINGLE_USE_CODES,
  type SingleUseCodeMintResult,
} from './contracts.js';

export interface SingleUseCodeStoreOptions {
  readonly clock?: IClock;
  readonly launchCodeTtlMs?: number;
  readonly sseTicketTtlMs?: number;
  readonly maxActiveCodes?: number;
}

interface StoredCode {
  readonly expires_at_ms: number;
}

export class SingleUseCodeStore implements ITicketStore {
  private readonly clock: IClock;
  private readonly launchCodeTtlMs: number;
  private readonly sseTicketTtlMs: number;
  private readonly maxActiveCodes: number;
  private readonly launchCodes = new Map<string, StoredCode>();
  private readonly sseTickets = new Map<string, StoredCode>();

  constructor(options: SingleUseCodeStoreOptions = {}) {
    this.clock = options.clock ?? new SystemClock();
    this.launchCodeTtlMs = options.launchCodeTtlMs ?? DEFAULT_LAUNCH_CODE_TTL_MS;
    this.sseTicketTtlMs = options.sseTicketTtlMs ?? DEFAULT_SSE_TICKET_TTL_MS;
    this.maxActiveCodes = options.maxActiveCodes ?? MAX_ACTIVE_SINGLE_USE_CODES;
  }

  mintLaunchCode(): SingleUseCodeMintResult {
    return this.mint(this.launchCodes, this.launchCodeTtlMs);
  }

  consumeLaunchCode(code: string): void {
    this.consume(this.launchCodes, code);
  }

  mintSseTicket(): SingleUseCodeMintResult {
    return this.mint(this.sseTickets, this.sseTicketTtlMs);
  }

  consumeSseTicket(ticket: string): void {
    this.consume(this.sseTickets, ticket);
  }

  private mint(store: Map<string, StoredCode>, ttlMs: number): SingleUseCodeMintResult {
    const now = this.clock.nowMs();
    this.removeExpired(this.launchCodes, now);
    this.removeExpired(this.sseTickets, now);
    if (this.launchCodes.size + this.sseTickets.size >= this.maxActiveCodes) {
      throw new SadockError('DAEMON_UNAVAILABLE', 'Too many active single-use codes.');
    }

    const code = randomBytes(32).toString('base64url');
    const expires_at_ms = now + ttlMs;
    store.set(code, { expires_at_ms });
    return { code, expires_at_ms };
  }

  private consume(store: Map<string, StoredCode>, code: string): void {
    const stored = typeof code === 'string' ? store.get(code) : undefined;
    if (typeof code === 'string') store.delete(code);
    if (stored === undefined || code.length === 0 || this.clock.nowMs() >= stored.expires_at_ms) {
      throw new SadockError('UNAUTHORIZED', 'Missing, expired, or already consumed single-use code.');
    }
  }

  private removeExpired(store: Map<string, StoredCode>, now: number): void {
    for (const [code, stored] of store) {
      if (now >= stored.expires_at_ms) store.delete(code);
    }
  }
}
