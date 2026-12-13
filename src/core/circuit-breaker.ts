import {
  DEFAULT_BREAKER_COOLDOWN_MS,
  DEFAULT_BREAKER_THRESHOLD,
  DEFAULT_BREAKER_WINDOW_MS,
  MAX_BREAKER_COOLDOWN_MS,
  type BreakerTripResult,
  type BreakerState,
  type ChannelBreakerSnapshot,
  type ChannelRule,
  type IChannelCircuitBreaker,
  type IClock,
  type TimerHandle,
} from '../shared/index.js';
import type { SadockErrorCode } from '../shared/index.js';
import { clearTimeout, setTimeout } from 'node:timers';

function findChannelRule(
  channel: string,
  rules: Readonly<Record<string, ChannelRule>>,
): ChannelRule | undefined {
  const exact = rules[channel];
  if (exact !== undefined) return exact;
  let longestPrefix = -1;
  let result: ChannelRule | undefined;
  for (const [pattern, rule] of Object.entries(rules)) {
    if (!pattern.endsWith('*') || pattern.indexOf('*') !== pattern.length - 1) continue;
    const prefix = pattern.slice(0, -1);
    if (channel.startsWith(prefix) && prefix.length > longestPrefix) {
      result = rule;
      longestPrefix = prefix.length;
    }
  }
  return result;
}

class DefaultClock implements IClock {
  nowMs(): number { return Date.now(); }
  nowIso(): string { return new Date().toISOString(); }
  setTimer(delayMs: number, callback: () => void): TimerHandle {
    const timer = setTimeout(callback, Math.max(0, delayMs));
    return { cancel: () => clearTimeout(timer) };
  }
}

interface FailureEvent {
  readonly jobId: string;
  readonly atMs: number;
}

interface MutableChannelState {
  state: BreakerState;
  readonly failuresByCode: Map<'AUTH' | 'QUOTA', FailureEvent[]>;
  cooldownMs: number;
  cooldownUntilMs?: number;
  probeJobId?: string;
}

/** Per-channel, per-canonical-code sliding-window breaker with a single half-open lease. */
export class ChannelCircuitBreaker implements IChannelCircuitBreaker {
  private readonly clock: IClock;
  private rules: Readonly<Record<string, ChannelRule>> = {};
  private readonly channels = new Map<string, MutableChannelState>();

  constructor(clock?: IClock) {
    this.clock = clock ?? new DefaultClock();
  }

  configure(channels: Readonly<Record<string, ChannelRule>>): void {
    this.rules = channels;
  }

  getState(channel: string): BreakerState {
    return this.getOrCreate(channel).state === 'open'
      ? this.transitionAfterCooldown(channel).state
      : this.getOrCreate(channel).state;
  }

  getSnapshot(channel: string): ChannelBreakerSnapshot {
    const state = this.getOrCreate(channel);
    this.transitionAfterCooldown(channel);
    this.pruneFailures(channel, state);
    const recentErrors = [...state.failuresByCode.values()]
      .reduce((total, events) => total + events.length, 0);
    return {
      channel,
      state: state.state,
      recent_hard_errors: recentErrors,
      ...(state.state === 'open' && state.cooldownUntilMs !== undefined
        ? { cooldown_until_ms: state.cooldownUntilMs }
        : {}),
      ...(state.state === 'half_open' && state.probeJobId !== undefined
        ? { active_probe_job_id: state.probeJobId }
        : {}),
    };
  }

  listChannels(): string[] {
    const names = new Set<string>([...Object.keys(this.rules), ...this.channels.keys()]);
    return [...names].sort();
  }

  canAdmitNewDispatch(channel: string): boolean {
    return this.getState(channel) === 'closed';
  }

  tryAcquireExecution(channel: string, jobId: string): boolean {
    const state = this.getOrCreate(channel);
    this.transitionAfterCooldown(channel);
    if (state.state === 'closed') return true;
    if (state.state !== 'half_open' || state.probeJobId !== undefined) return false;
    state.probeJobId = jobId;
    return true;
  }

  recordBreakerFailure(channel: string, jobId: string, code: SadockErrorCode): BreakerTripResult {
    if (code !== 'AUTH' && code !== 'QUOTA') {
      return { state: this.getState(channel), newly_opened: false };
    }

    const state = this.getOrCreate(channel);
    this.transitionAfterCooldown(channel);
    if (state.state === 'half_open') {
      if (state.probeJobId !== jobId) return { state: state.state, newly_opened: false };
      state.cooldownMs = Math.min(
        Math.max(state.cooldownMs, this.baseCooldownMs(channel)) * 2,
        MAX_BREAKER_COOLDOWN_MS,
      );
      state.state = 'open';
      state.cooldownUntilMs = this.clock.nowMs() + state.cooldownMs;
      delete state.probeJobId;
      return { state: state.state, newly_opened: true };
    }
    if (state.state !== 'closed') return { state: state.state, newly_opened: false };

    this.pruneFailures(channel, state);
    const events = state.failuresByCode.get(code) ?? [];
    if (!events.some((event) => event.jobId === jobId)) {
      events.push({ jobId, atMs: this.clock.nowMs() });
      state.failuresByCode.set(code, events);
    }

    const threshold = findChannelRule(channel, this.rules)?.breaker_threshold ?? DEFAULT_BREAKER_THRESHOLD;
    if (events.length < threshold) return { state: state.state, newly_opened: false };

    state.state = 'open';
    state.cooldownMs = this.baseCooldownMs(channel);
    state.cooldownUntilMs = this.clock.nowMs() + state.cooldownMs;
    delete state.probeJobId;
    return { state: state.state, newly_opened: true };
  }

  recordSuccess(channel: string, jobId: string): BreakerState {
    const state = this.getOrCreate(channel);
    this.transitionAfterCooldown(channel);
    if (state.state === 'half_open' && state.probeJobId === jobId) {
      state.state = 'closed';
      state.failuresByCode.clear();
      state.cooldownMs = this.baseCooldownMs(channel);
      delete state.cooldownUntilMs;
      delete state.probeJobId;
    }
    return state.state;
  }

  releaseProbeOnNonBreakerExit(channel: string, jobId: string): BreakerState {
    const state = this.getOrCreate(channel);
    this.transitionAfterCooldown(channel);
    if (state.state === 'half_open' && state.probeJobId === jobId) {
      delete state.probeJobId;
    }
    return state.state;
  }

  reset(channel: string): void {
    const state = this.getOrCreate(channel);
    state.state = 'closed';
    state.failuresByCode.clear();
    state.cooldownMs = this.baseCooldownMs(channel);
    delete state.cooldownUntilMs;
    delete state.probeJobId;
  }

  private getOrCreate(channel: string): MutableChannelState {
    let state = this.channels.get(channel);
    if (state === undefined) {
      state = {
        state: 'closed',
        failuresByCode: new Map(),
        cooldownMs: this.baseCooldownMs(channel),
      };
      this.channels.set(channel, state);
    }
    return state;
  }

  private transitionAfterCooldown(channel: string): MutableChannelState {
    const state = this.getOrCreate(channel);
    if (
      state.state === 'open' &&
      state.cooldownUntilMs !== undefined &&
      this.clock.nowMs() >= state.cooldownUntilMs
    ) {
      state.state = 'half_open';
      delete state.cooldownUntilMs;
      delete state.probeJobId;
    }
    this.pruneFailures(channel, state);
    return state;
  }

  private pruneFailures(channel: string, state: MutableChannelState): void {
    const windowMs = (findChannelRule(channel, this.rules)?.breaker_window_sec ??
      DEFAULT_BREAKER_WINDOW_MS / 1000) * 1000;
    const cutoff = this.clock.nowMs() - windowMs;
    for (const [code, events] of state.failuresByCode) {
      const kept = events.filter((event) => event.atMs >= cutoff);
      if (kept.length === 0) state.failuresByCode.delete(code);
      else state.failuresByCode.set(code, kept);
    }
  }

  private baseCooldownMs(channel: string): number {
    const configured = findChannelRule(channel, this.rules)?.breaker_cooldown_sec;
    return configured === undefined ? DEFAULT_BREAKER_COOLDOWN_MS : configured * 1000;
  }
}
