import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { setImmediate } from 'node:timers';
import assert from 'node:assert/strict';
import { AntiRecursionGuard } from '../../src/core/anti-recursion.js';
import { ChannelCircuitBreaker } from '../../src/core/circuit-breaker.js';
import { CompletionManifestVerifier } from '../../src/core/manifest-verifier.js';
import { matchChannelRule, TwoLevelSlotScheduler } from '../../src/core/slot-scheduler.js';
import {
  DEFAULT_BREAKER_COOLDOWN_MS,
  DEFAULT_BREAKER_WINDOW_MS,
  ENV_SUBAGENT_CAP_TOKEN,
  ENV_SUBAGENT_DEPTH,
  ENV_SUBAGENT_PARENT_JOB,
  MAX_BREAKER_COOLDOWN_MS,
  SadockError,
  type IClock,
  type TimerHandle,
} from '../../src/shared/index.js';

const FRAGILE_GLOB = 'fragile-relay/*';
const FRAGILE_CHANNEL = 'fragile-relay/grok';
const DEEP_CHANNEL_A = 'provider-responses/fragile-relay/grok-4.7';
const DEEP_CHANNEL_B = 'provider-responses/fragile-relay/grok-4.7-build-fast';
const EXACT_CHANNEL = 'fragile-relay/exact';
const WILD_CHANNEL = 'fragile-relay/wild';
const HEALTHY_A = 'openai/gpt';
const HEALTHY_B = 'anthropic/claude';

const tempRoots: string[] = [];

after(async () => {
  await Promise.all(tempRoots.map(async (dir) => {
    await rm(dir, { recursive: true, force: true });
  }));
});

class VirtualClock implements IClock {
  private current = 0;
  private nextId = 0;
  private readonly timers: Array<{
    id: number;
    due: number;
    callback: () => void;
    cancelled: boolean;
  }> = [];

  nowMs(): number {
    return this.current;
  }

  nowIso(): string {
    return new Date(this.current).toISOString();
  }

  setTimer(delayMs: number, callback: () => void): TimerHandle {
    const entry = {
      id: ++this.nextId,
      due: this.current + Math.max(0, delayMs),
      callback,
      cancelled: false,
    };
    this.timers.push(entry);
    return {
      cancel: () => {
        entry.cancelled = true;
      },
    };
  }

  elapse(ms: number): void {
    this.current += ms;
  }

  async advance(ms: number): Promise<void> {
    const target = this.current + ms;
    for (;;) {
      const due = this.timers
        .filter((timer) => !timer.cancelled && timer.due <= target)
        .sort((left, right) => left.due - right.due || left.id - right.id);
      const next = due[0];
      if (next === undefined) break;
      this.current = next.due;
      next.cancelled = true;
      next.callback();
      await drainEventLoop();
    }
    this.current = target;
  }
}

async function drainEventLoop(): Promise<void> {
  for (let i = 0; i < 8; i += 1) {
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
}

function sha256(content: Buffer | string): string {
  return createHash('sha256').update(content).digest('hex');
}

function countChannel(items: readonly { channel: string }[], channel: string): number {
  return items.filter((item) => item.channel === channel).length;
}

function saturateScheduler(): TwoLevelSlotScheduler {
  const scheduler = new TwoLevelSlotScheduler();
  scheduler.configure(12, { [FRAGILE_GLOB]: { max_concurrent: 2 } });
  for (let i = 0; i < 30; i += 1) scheduler.enqueue(`grok-${i}`, FRAGILE_CHANNEL);
  for (let i = 0; i < 30; i += 1) scheduler.enqueue(`gpt-${i}`, HEALTHY_A);
  for (let i = 0; i < 30; i += 1) scheduler.enqueue(`claude-${i}`, HEALTHY_B);
  return scheduler;
}

function assertRecursionBlocked(run: () => void): void {
  assert.throws(run, (error: unknown) => {
    if (!(error instanceof SadockError)) return false;
    assert.equal(error.code, 'RECURSION_BLOCKED');
    assert.equal(error.statusCode, 403);
    return true;
  });
}

async function tempWorkspace(): Promise<{ root: string; cwd: string }> {
  const root = await mkdtemp(join(tmpdir(), 'sadock-policies-'));
  tempRoots.push(root);
  const cwd = join(root, 'work');
  await mkdir(cwd);
  return { root, cwd };
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await writeFile(path, `${JSON.stringify(value)}\n`, 'utf8');
}

describe('TwoLevelSlotScheduler', () => {
  it('matches path-segment suffix rules and shares their in-flight cap across model channels', () => {
    const scheduler = new TwoLevelSlotScheduler();
    scheduler.configure(12, {
      'fragile-relay/*': { max_concurrent: 3 },
      'provider-responses/fragile-relay/*': { max_concurrent: 2 },
      [DEEP_CHANNEL_A]: { max_concurrent: 1 },
    });

    assert.deepEqual(matchChannelRule(DEEP_CHANNEL_A, {
      'fragile-relay/*': { max_concurrent: 3 },
      'provider-responses/fragile-relay/*': { max_concurrent: 2 },
      [DEEP_CHANNEL_A]: { max_concurrent: 1 },
    }), { max_concurrent: 1 }, 'exact rules outrank wildcards');
    assert.deepEqual(matchChannelRule(DEEP_CHANNEL_B, {
      'fragile-relay/*': { max_concurrent: 3 },
      'provider-responses/fragile-relay/*': { max_concurrent: 2 },
    }), { max_concurrent: 2 }, 'the longest matching segment rule wins');
    assert.equal(scheduler.resolveChannelCap(DEEP_CHANNEL_B), 2);

    // Remove the exact override so both model aliases share the same deepest bucket.
    scheduler.configure(12, { 'provider-responses/fragile-relay/*': { max_concurrent: 1 } });
    scheduler.enqueue('grok-a-1', DEEP_CHANNEL_A);
    scheduler.enqueue('grok-a-2', DEEP_CHANNEL_A);
    scheduler.enqueue('grok-b-1', DEEP_CHANNEL_B);
    const firstWave = scheduler.drainEligible();
    assert.equal(firstWave.length, 1);
    assert.equal(scheduler.getChannelCounts(DEEP_CHANNEL_A).active, 1);
    assert.equal(scheduler.getChannelCounts(DEEP_CHANNEL_B).active, 1);
    assert.equal(scheduler.getChannelCounts(DEEP_CHANNEL_B).queued, 1);
    assert.equal(scheduler.releaseActive(firstWave[0]!.jobId), true);
    assert.equal(scheduler.drainEligible().length, 1);
  });

  it('prefers an exact channel cap over the fragile-relay/* wildcard', () => {
    const scheduler = new TwoLevelSlotScheduler();
    scheduler.configure(12, {
      [FRAGILE_GLOB]: { max_concurrent: 2 },
      [EXACT_CHANNEL]: { max_concurrent: 6 },
    });

    assert.equal(scheduler.resolveChannelCap(EXACT_CHANNEL), 6);
    assert.equal(scheduler.resolveChannelCap(WILD_CHANNEL), 2);
    assert.equal(scheduler.resolveChannelCap(HEALTHY_A), 12);

    for (let i = 0; i < 20; i += 1) {
      scheduler.enqueue(`exact-${i}`, EXACT_CHANNEL);
      scheduler.enqueue(`wild-${i}`, WILD_CHANNEL);
    }
    const acquired = scheduler.drainEligible();
    assert.equal(countChannel(acquired, EXACT_CHANNEL), 6);
    assert.equal(countChannel(acquired, WILD_CHANNEL), 2);
    assert.equal(scheduler.getSlotSummary().active, 8);
    assert.equal(scheduler.getChannelCounts(EXACT_CHANNEL).active, 6);
    assert.equal(scheduler.getChannelCounts(WILD_CHANNEL).active, 2);
    assert.equal(scheduler.getChannelCounts(WILD_CHANNEL).max_concurrent, 2);
    assert.deepEqual(scheduler.drainEligible(), []);
  });

  it('keeps a full 2/2 fragile channel from starving healthy channels out of the other 10 slots', () => {
    const scheduler = saturateScheduler();
    const acquired = scheduler.drainEligible();

    assert.equal(acquired.length, 12);
    assert.equal(countChannel(acquired, FRAGILE_CHANNEL), 2);
    assert.equal(countChannel(acquired, HEALTHY_A), 5);
    assert.equal(countChannel(acquired, HEALTHY_B), 5);
    assert.deepEqual(scheduler.getSlotSummary(), { active: 12, queued: 78, max: 12 });
    assert.deepEqual(scheduler.getChannelCounts(FRAGILE_CHANNEL), {
      active: 2,
      queued: 28,
      max_concurrent: 2,
    });
    assert.equal(scheduler.getChannelCounts(HEALTHY_A).active, 5);
    assert.equal(scheduler.getChannelCounts(HEALTHY_B).active, 5);
    assert.equal(scheduler.getChannelCounts(HEALTHY_A).queued, 25);
    assert.equal(scheduler.getChannelCounts(HEALTHY_B).queued, 25);
    assert.deepEqual(scheduler.drainEligible(), []);
  });

  it('backfills exactly one queued job after releaseActive frees one slot', () => {
    const scheduler = saturateScheduler();
    const acquired = scheduler.drainEligible();
    const healthy = acquired.find((item) => item.channel === HEALTHY_A);
    assert.ok(healthy);

    assert.equal(scheduler.releaseActive(healthy.jobId), true);
    assert.equal(scheduler.isActive(healthy.jobId), false);
    assert.equal(scheduler.getSlotSummary().active, 11);

    const backfill = scheduler.drainEligible();
    assert.equal(backfill.length, 1);
    const only = backfill[0];
    assert.ok(only);
    assert.equal(only.channel, HEALTHY_A);
    assert.notEqual(only.jobId, healthy.jobId);
    assert.equal(scheduler.getSlotSummary().active, 12);
    assert.equal(scheduler.getChannelCounts(FRAGILE_CHANNEL).active, 2);
    assert.equal(scheduler.getChannelCounts(HEALTHY_A).active, 5);
    assert.equal(scheduler.releaseActive(healthy.jobId), false);
    assert.deepEqual(scheduler.drainEligible(), []);
  });

  it('adoptActive occupies a global slot and a fragile channel slot', () => {
    const scheduler = new TwoLevelSlotScheduler();
    scheduler.configure(12, { [FRAGILE_GLOB]: { max_concurrent: 2 } });
    scheduler.enqueue('queued-then-adopted', HEALTHY_A);
    scheduler.adoptActive('queued-then-adopted', HEALTHY_A);
    scheduler.adoptActive('adopt-fragile-1', FRAGILE_CHANNEL);
    scheduler.adoptActive('adopt-fragile-2', FRAGILE_CHANNEL);

    assert.equal(scheduler.isQueued('queued-then-adopted'), false);
    assert.equal(scheduler.isActive('queued-then-adopted'), true);
    assert.equal(scheduler.isActive('adopt-fragile-1'), true);
    assert.equal(scheduler.isActive('adopt-fragile-2'), true);
    assert.equal(scheduler.getSlotSummary().active, 3);
    assert.equal(scheduler.getChannelCounts(FRAGILE_CHANNEL).active, 2);

    for (let i = 0; i < 20; i += 1) {
      scheduler.enqueue(`grok-${i}`, FRAGILE_CHANNEL);
      scheduler.enqueue(`gpt-${i}`, HEALTHY_A);
    }
    const acquired = scheduler.drainEligible();
    assert.equal(acquired.length, 9);
    assert.equal(countChannel(acquired, FRAGILE_CHANNEL), 0);
    assert.equal(countChannel(acquired, HEALTHY_A), 9);
    assert.equal(scheduler.getSlotSummary().active, 12);
    assert.equal(scheduler.getChannelCounts(FRAGILE_CHANNEL).active, 2);
    assert.equal(scheduler.getChannelCounts(HEALTHY_A).active, 10);
    assert.equal(scheduler.getChannelCounts(FRAGILE_CHANNEL).queued, 20);
  });
});

describe('ChannelCircuitBreaker', () => {
  it('shares hard-error counts, open state, cooldown, and half-open probe by wildcard rule bucket', () => {
    const clock = new VirtualClock();
    const breaker = new ChannelCircuitBreaker(clock);
    breaker.configure({ 'fragile-relay/*': { breaker_threshold: 2, breaker_cooldown_sec: 10 } });

    assert.equal(breaker.recordBreakerFailure(DEEP_CHANNEL_A, 'job-a', 'AUTH').state, 'closed');
    assert.equal(breaker.getSnapshot(DEEP_CHANNEL_B).recent_hard_errors, 1);
    const trip = breaker.recordBreakerFailure(DEEP_CHANNEL_B, 'job-b', 'AUTH');
    assert.deepEqual([trip.newly_opened, trip.state], [true, 'open']);
    assert.equal(breaker.getState(DEEP_CHANNEL_A), 'open');
    assert.equal(breaker.getState(DEEP_CHANNEL_B), 'open');
    assert.equal(breaker.getSnapshot(DEEP_CHANNEL_A).cooldown_until_ms, 10_000);
    assert.equal(breaker.tryAcquireExecution(DEEP_CHANNEL_A, 'too-early'), false);

    clock.elapse(10_000);
    assert.equal(breaker.getState(DEEP_CHANNEL_B), 'half_open');
    assert.equal(breaker.tryAcquireExecution(DEEP_CHANNEL_B, 'probe'), true);
    assert.equal(breaker.tryAcquireExecution(DEEP_CHANNEL_A, 'second-probe'), false);
    assert.equal(breaker.getSnapshot(DEEP_CHANNEL_A).active_probe_job_id, 'probe');
    assert.equal(breaker.recordSuccess(DEEP_CHANNEL_B, 'probe'), 'closed');
    assert.equal(breaker.getState(DEEP_CHANNEL_A), 'closed');
    assert.equal(breaker.getSnapshot(DEEP_CHANNEL_A).recent_hard_errors, 0);
  });

  it('counts repeated AUTH or QUOTA from one job_id only once and does not open', () => {
    const breaker = new ChannelCircuitBreaker(new VirtualClock());
    for (const code of ['AUTH', 'QUOTA'] as const) {
      const channel = `repeat-${code}`;
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const trip = breaker.recordBreakerFailure(channel, 'same-job', code);
        assert.equal(trip.state, 'closed');
        assert.equal(trip.newly_opened, false);
      }
      assert.equal(breaker.getState(channel), 'closed');
      assert.equal(breaker.getSnapshot(channel).recent_hard_errors, 1);
      assert.equal(breaker.canAdmitNewDispatch(channel), true);
    }
  });

  for (const code of ['AUTH', 'QUOTA'] as const) {
    it(`opens after two distinct job_ids fail with ${code} and leaves other channels closed`, () => {
      const clock = new VirtualClock();
      const breaker = new ChannelCircuitBreaker(clock);
      const channel = `trip-${code}`;
      const first = breaker.recordBreakerFailure(channel, 'job-a', code);
      assert.equal(first.newly_opened, false);
      assert.equal(first.state, 'closed');

      const second = breaker.recordBreakerFailure(channel, 'job-b', code);
      assert.equal(second.newly_opened, true);
      assert.equal(second.state, 'open');
      assert.equal(breaker.getState(channel), 'open');
      assert.equal(breaker.canAdmitNewDispatch(channel), false);
      assert.equal(breaker.tryAcquireExecution(channel, 'blocked'), false);
      assert.equal(
        breaker.getSnapshot(channel).cooldown_until_ms,
        clock.nowMs() + DEFAULT_BREAKER_COOLDOWN_MS,
      );
      assert.equal(breaker.getState(HEALTHY_A), 'closed');
      assert.equal(breaker.canAdmitNewDispatch(HEALTHY_A), true);
      assert.equal(breaker.tryAcquireExecution(HEALTHY_A, 'healthy-job'), true);
    });
  }

  it('does not open when the two failures use different canonical codes', () => {
    const breaker = new ChannelCircuitBreaker(new VirtualClock());
    assert.equal(breaker.recordBreakerFailure('mixed-jobs', 'job-a', 'AUTH').newly_opened, false);
    assert.equal(breaker.recordBreakerFailure('mixed-jobs', 'job-b', 'QUOTA').newly_opened, false);
    assert.equal(breaker.getState('mixed-jobs'), 'closed');
    assert.equal(breaker.getSnapshot('mixed-jobs').recent_hard_errors, 2);
    assert.equal(breaker.canAdmitNewDispatch('mixed-jobs'), true);

    assert.equal(breaker.recordBreakerFailure('mixed-same', 'job-a', 'AUTH').newly_opened, false);
    assert.equal(breaker.recordBreakerFailure('mixed-same', 'job-a', 'QUOTA').newly_opened, false);
    assert.equal(breaker.getState('mixed-same'), 'closed');
    assert.equal(breaker.getSnapshot('mixed-same').recent_hard_errors, 2);
  });

  it('drops failures that slide out of the default 5 minute window', () => {
    const clock = new VirtualClock();
    const breaker = new ChannelCircuitBreaker(clock);
    assert.equal(breaker.recordBreakerFailure('window', 'job-old', 'AUTH').newly_opened, false);
    clock.elapse(DEFAULT_BREAKER_WINDOW_MS + 1);
    assert.equal(breaker.recordBreakerFailure('window', 'job-new', 'AUTH').newly_opened, false);
    assert.equal(breaker.getState('window'), 'closed');
    assert.equal(breaker.getSnapshot('window').recent_hard_errors, 1);
    assert.equal(breaker.recordBreakerFailure('window', 'job-pair', 'AUTH').newly_opened, true);
    assert.equal(breaker.getState('window'), 'open');
  });

  it('admits exactly one half-open probe after cooldown and rejects a concurrent second probe', () => {
    const clock = new VirtualClock();
    const breaker = new ChannelCircuitBreaker(clock);
    breaker.recordBreakerFailure('probe', 'job-a', 'AUTH');
    breaker.recordBreakerFailure('probe', 'job-b', 'AUTH');

    clock.elapse(DEFAULT_BREAKER_COOLDOWN_MS - 1);
    assert.equal(breaker.getState('probe'), 'open');
    assert.equal(breaker.tryAcquireExecution('probe', 'too-early'), false);

    clock.elapse(1);
    assert.equal(breaker.getState('probe'), 'half_open');
    assert.equal(breaker.tryAcquireExecution('probe', 'probe-1'), true);
    assert.equal(breaker.tryAcquireExecution('probe', 'probe-2'), false);
    assert.equal(breaker.getSnapshot('probe').state, 'half_open');
    assert.equal(breaker.getSnapshot('probe').active_probe_job_id, 'probe-1');
  });

  it('closes and clears the failure window when the half-open probe succeeds', () => {
    const clock = new VirtualClock();
    const breaker = new ChannelCircuitBreaker(clock);
    breaker.recordBreakerFailure('recover', 'job-a', 'QUOTA');
    breaker.recordBreakerFailure('recover', 'job-b', 'QUOTA');
    clock.elapse(DEFAULT_BREAKER_COOLDOWN_MS);
    assert.equal(breaker.tryAcquireExecution('recover', 'probe-ok'), true);

    assert.equal(breaker.recordSuccess('recover', 'probe-ok'), 'closed');
    assert.equal(breaker.getState('recover'), 'closed');
    assert.equal(breaker.getSnapshot('recover').recent_hard_errors, 0);
    assert.equal(breaker.getSnapshot('recover').active_probe_job_id, undefined);
    assert.equal(breaker.canAdmitNewDispatch('recover'), true);

    assert.equal(breaker.recordBreakerFailure('recover', 'fresh-1', 'AUTH').newly_opened, false);
    assert.equal(breaker.getState('recover'), 'closed');
    const reopened = breaker.recordBreakerFailure('recover', 'fresh-2', 'AUTH');
    assert.equal(reopened.newly_opened, true);
    assert.equal(
      breaker.getSnapshot('recover').cooldown_until_ms,
      clock.nowMs() + DEFAULT_BREAKER_COOLDOWN_MS,
    );
  });

  it('reopens on a probe AUTH/QUOTA with doubled cooldown capped at 3600s', () => {
    const clock = new VirtualClock();
    const breaker = new ChannelCircuitBreaker(clock);
    breaker.recordBreakerFailure('again', 'job-a', 'AUTH');
    breaker.recordBreakerFailure('again', 'job-b', 'AUTH');
    clock.elapse(DEFAULT_BREAKER_COOLDOWN_MS);
    assert.equal(breaker.tryAcquireExecution('again', 'probe-fail'), true);
    const doubled = breaker.recordBreakerFailure('again', 'probe-fail', 'QUOTA');
    assert.equal(doubled.newly_opened, true);
    assert.equal(doubled.state, 'open');
    assert.equal(
      breaker.getSnapshot('again').cooldown_until_ms,
      clock.nowMs() + DEFAULT_BREAKER_COOLDOWN_MS * 2,
    );
    assert.equal(breaker.tryAcquireExecution('again', 'during-doubled-cooldown'), false);

    const cappedClock = new VirtualClock();
    const capped = new ChannelCircuitBreaker(cappedClock);
    capped.configure({ fragile: { breaker_cooldown_sec: 2_000 } });
    capped.recordBreakerFailure('fragile', 'job-a', 'AUTH');
    capped.recordBreakerFailure('fragile', 'job-b', 'AUTH');
    assert.equal(capped.getSnapshot('fragile').cooldown_until_ms, 2_000_000);
    cappedClock.elapse(2_000_000);
    assert.equal(capped.getState('fragile'), 'half_open');
    assert.equal(capped.tryAcquireExecution('fragile', 'probe-cap'), true);
    const atCap = capped.recordBreakerFailure('fragile', 'probe-cap', 'AUTH');
    assert.equal(atCap.newly_opened, true);
    assert.equal(atCap.state, 'open');
    assert.equal(
      capped.getSnapshot('fragile').cooldown_until_ms,
      cappedClock.nowMs() + MAX_BREAKER_COOLDOWN_MS,
    );

    cappedClock.elapse(MAX_BREAKER_COOLDOWN_MS);
    assert.equal(capped.tryAcquireExecution('fragile', 'probe-cap-2'), true);
    assert.equal(capped.tryAcquireExecution('fragile', 'probe-cap-extra'), false);
    const stillCapped = capped.recordBreakerFailure('fragile', 'probe-cap-2', 'QUOTA');
    assert.equal(stillCapped.newly_opened, true);
    assert.equal(
      capped.getSnapshot('fragile').cooldown_until_ms,
      cappedClock.nowMs() + MAX_BREAKER_COOLDOWN_MS,
    );
    assert.ok(MAX_BREAKER_COOLDOWN_MS === 3_600_000);
  });

  it('keeps half_open and releases the probe lease after JOB_TIMEOUT or CANCELLED', () => {
    const clock = new VirtualClock();
    const breaker = new ChannelCircuitBreaker(clock);
    breaker.recordBreakerFailure('soft', 'job-a', 'AUTH');
    breaker.recordBreakerFailure('soft', 'job-b', 'AUTH');
    clock.elapse(DEFAULT_BREAKER_COOLDOWN_MS);
    assert.equal(breaker.tryAcquireExecution('soft', 'probe-timeout'), true);
    const before = breaker.getSnapshot('soft').recent_hard_errors;

    const timeoutTrip = breaker.recordBreakerFailure('soft', 'probe-timeout', 'JOB_TIMEOUT');
    assert.equal(timeoutTrip.newly_opened, false);
    assert.equal(timeoutTrip.state, 'half_open');
    assert.equal(breaker.getSnapshot('soft').recent_hard_errors, before);
    assert.equal(breaker.releaseProbeOnNonBreakerExit('soft', 'probe-timeout'), 'half_open');
    assert.equal(breaker.getState('soft'), 'half_open');
    assert.equal(breaker.getSnapshot('soft').active_probe_job_id, undefined);
    assert.equal(breaker.tryAcquireExecution('soft', 'probe-cancelled'), true);
    assert.equal(breaker.tryAcquireExecution('soft', 'probe-rejected'), false);

    const cancelledTrip = breaker.recordBreakerFailure('soft', 'probe-cancelled', 'CANCELLED');
    assert.equal(cancelledTrip.newly_opened, false);
    assert.equal(cancelledTrip.state, 'half_open');
    assert.equal(breaker.releaseProbeOnNonBreakerExit('soft', 'probe-cancelled'), 'half_open');
    assert.equal(breaker.getState('soft'), 'half_open');
    assert.equal(breaker.tryAcquireExecution('soft', 'probe-next'), true);
    assert.equal(breaker.tryAcquireExecution('soft', 'probe-next-rejected'), false);
  });

  it('reset clears state, the failure window, cooldown, and any probe lease', () => {
    const clock = new VirtualClock();
    const breaker = new ChannelCircuitBreaker(clock);
    breaker.recordBreakerFailure('reset-me', 'job-a', 'QUOTA');
    breaker.recordBreakerFailure('reset-me', 'job-b', 'QUOTA');
    clock.elapse(DEFAULT_BREAKER_COOLDOWN_MS);
    assert.equal(breaker.tryAcquireExecution('reset-me', 'probe'), true);
    breaker.recordBreakerFailure('reset-me', 'probe', 'AUTH');
    assert.equal(breaker.getState('reset-me'), 'open');

    breaker.reset('reset-me');
    assert.equal(breaker.getState('reset-me'), 'closed');
    assert.equal(breaker.getSnapshot('reset-me').recent_hard_errors, 0);
    assert.equal(breaker.getSnapshot('reset-me').cooldown_until_ms, undefined);
    assert.equal(breaker.getSnapshot('reset-me').active_probe_job_id, undefined);
    assert.equal(breaker.canAdmitNewDispatch('reset-me'), true);
    assert.equal(breaker.tryAcquireExecution('reset-me', 'after-reset-a'), true);
    assert.equal(breaker.tryAcquireExecution('reset-me', 'after-reset-b'), true);
    assert.equal(breaker.recordBreakerFailure('reset-me', 'fresh-1', 'AUTH').newly_opened, false);
    const reopened = breaker.recordBreakerFailure('reset-me', 'fresh-2', 'AUTH');
    assert.equal(reopened.newly_opened, true);
    assert.equal(
      breaker.getSnapshot('reset-me').cooldown_until_ms,
      clock.nowMs() + DEFAULT_BREAKER_COOLDOWN_MS,
    );
  });
});

describe('AntiRecursionGuard', () => {
  it('cross-checks capability_token and env_parent_job_id with max(env_depth, parentDepth + 1)', () => {
    const guard = new AntiRecursionGuard();
    const tokenDeep = guard.issueChildEnv('job-token', 3);
    assert.equal(tokenDeep.env[ENV_SUBAGENT_DEPTH], '4');
    assert.equal(tokenDeep.env[ENV_SUBAGENT_PARENT_JOB], 'job-token');
    assert.equal(tokenDeep.env[ENV_SUBAGENT_CAP_TOKEN], tokenDeep.capabilityToken);

    const tokenWins = guard.assertDispatchAllowed({
      host: 'codex',
      env_depth: 0,
      env_parent_job_id: 'job-token',
      capability_token: tokenDeep.capabilityToken,
    }, 10, () => 0);
    assert.equal(tokenWins.host, 'codex');
    assert.equal(tokenWins.effective_depth, 4);
    assert.equal(tokenWins.parent_job_id, 'job-token');

    const envWins = guard.assertDispatchAllowed({
      host: 'agy',
      env_depth: 6,
      env_parent_job_id: 'job-token',
      capability_token: tokenDeep.capabilityToken,
    }, 10, () => 0);
    assert.equal(envWins.effective_depth, 6);
    assert.equal(envWins.parent_job_id, 'job-token');

    const otherParent = guard.issueChildEnv('job-low', 1);
    const crossed = guard.assertDispatchAllowed({
      host: 'dsh',
      env_depth: 0,
      env_parent_job_id: 'job-ledger',
      capability_token: otherParent.capabilityToken,
    }, 20, (jobId) => jobId === 'job-ledger' ? 6 : undefined);
    assert.equal(crossed.effective_depth, 7);
    assert.equal(crossed.parent_job_id, 'job-low');

    const child = guard.issueChildEnv('root-job', 0);
    assertRecursionBlocked(() => {
      guard.assertDispatchAllowed({
        host: 'dsh',
        env_depth: Number(child.env[ENV_SUBAGENT_DEPTH]),
        env_parent_job_id: child.env[ENV_SUBAGENT_PARENT_JOB],
        capability_token: child.capabilityToken,
      }, 1, () => 0);
    });
    const nested = guard.assertDispatchAllowed({
      host: 'legacy',
      env_depth: Number(child.env[ENV_SUBAGENT_DEPTH]),
      env_parent_job_id: child.env[ENV_SUBAGENT_PARENT_JOB],
      capability_token: child.capabilityToken,
    }, 2, () => undefined);
    assert.equal(nested.effective_depth, 1);
    assert.equal(nested.parent_job_id, 'root-job');
  });

  it('fail-closes forged unknown parent_job_id or unknown capability_token with RECURSION_BLOCKED 403', () => {
    const guard = new AntiRecursionGuard();
    const real = guard.issueChildEnv('real-parent', 0);

    assertRecursionBlocked(() => {
      guard.assertDispatchAllowed({
        host: 'dsh',
        env_depth: 0,
        env_parent_job_id: 'forged-parent',
      }, 20, () => undefined);
    });
    assertRecursionBlocked(() => {
      guard.assertDispatchAllowed({
        host: 'dsh',
        env_depth: 0,
        capability_token: 'f'.repeat(64),
      }, 20, () => 0);
    });
    assertRecursionBlocked(() => {
      guard.assertDispatchAllowed({
        host: 'agy',
        env_depth: 0,
        env_parent_job_id: 'real-parent',
        capability_token: 'forged-token',
      }, 20, (jobId) => jobId === 'real-parent' ? 0 : undefined);
    });
    assertRecursionBlocked(() => {
      guard.assertDispatchAllowed({
        host: 'codex',
        env_depth: 0,
        env_parent_job_id: 'forged-parent',
        capability_token: real.capabilityToken,
      }, 20, () => undefined);
    });
  });

  it('revokeJobTokens invalidates every capability token of that job only', () => {
    const guard = new AntiRecursionGuard();
    const first = guard.issueChildEnv('doomed', 0);
    const second = guard.issueChildEnv('doomed', 0);
    const kept = guard.issueChildEnv('kept', 0);
    guard.assertDispatchAllowed({
      host: 'dsh',
      env_depth: 1,
      env_parent_job_id: 'doomed',
      capability_token: first.capabilityToken,
    }, 5, () => 0);

    guard.revokeJobTokens('doomed');
    assertRecursionBlocked(() => {
      guard.assertDispatchAllowed({
        host: 'dsh',
        env_depth: 1,
        env_parent_job_id: 'doomed',
        capability_token: first.capabilityToken,
      }, 5, () => 0);
    });
    assertRecursionBlocked(() => {
      guard.assertDispatchAllowed({
        host: 'dsh',
        env_depth: 1,
        env_parent_job_id: 'doomed',
        capability_token: second.capabilityToken,
      }, 5, () => 0);
    });
    const survivor = guard.assertDispatchAllowed({
      host: 'dsh',
      env_depth: 1,
      env_parent_job_id: 'kept',
      capability_token: kept.capabilityToken,
    }, 5, () => 0);
    assert.equal(survivor.effective_depth, 1);
    assert.equal(survivor.parent_job_id, 'kept');
  });
});

describe('CompletionManifestVerifier', () => {
  it('stops polling once completed:true is observed', async () => {
    const { cwd } = await tempWorkspace();
    const manifestPath = join(cwd, 'completion.json');
    const clock = new VirtualClock();
    const verifier = new CompletionManifestVerifier(clock, 200);
    let hits = 0;
    const handle = verifier.watchForCompletion({ path: manifestPath }, () => {
      hits += 1;
    });

    await clock.advance(199);
    assert.equal(hits, 0);
    await clock.advance(1);
    assert.equal(hits, 0);

    await writeJson(manifestPath, { completed: false, files: [] });
    await clock.advance(200);
    assert.equal(hits, 0);

    await writeJson(manifestPath, { completed: true, files: [] });
    await clock.advance(200);
    assert.equal(hits, 1);
    await clock.advance(1_000);
    assert.equal(hits, 1);
    handle.cancel();
    await clock.advance(1_000);
    assert.equal(hits, 1);
  });

  it('accepts an in-cwd regular file whose size and sha256 match', async () => {
    const { cwd } = await tempWorkspace();
    const body = Buffer.from('hello-manifest');
    await writeFile(join(cwd, 'artifact.txt'), body);
    const manifestPath = join(cwd, 'completion.json');
    await writeJson(manifestPath, {
      completed: true,
      files: [{ path: 'artifact.txt', size_bytes: body.length, sha256: sha256(body) }],
    });

    const result = await new CompletionManifestVerifier().verifyPostExit({
      path: manifestPath,
      expected_files: ['artifact.txt'],
    }, cwd);
    assert.equal(result.verified, true);
    assert.deepEqual(result.verified_files, ['artifact.txt']);
  });

  it('rejects a manifest that omits an expected file', async () => {
    const { cwd } = await tempWorkspace();
    const kept = Buffer.from('kept');
    const needed = Buffer.from('needed');
    await writeFile(join(cwd, 'kept.txt'), kept);
    await writeFile(join(cwd, 'needed.txt'), needed);
    const manifestPath = join(cwd, 'completion.json');
    await writeJson(manifestPath, {
      completed: true,
      files: [{ path: 'kept.txt', size_bytes: kept.length, sha256: sha256(kept) }],
    });

    const result = await new CompletionManifestVerifier().verifyPostExit({
      path: manifestPath,
      expected_files: ['kept.txt', 'needed.txt'],
    }, cwd);
    assert.equal(result.verified, false);
    assert.match(result.reason ?? '', /expected_file_missing_from_manifest: needed\.txt/);
    assert.deepEqual(result.verified_files, []);
  });

  it('rejects a symlink and a directory listed in the manifest', async () => {
    const { cwd } = await tempWorkspace();
    const body = Buffer.from('symlink-target');
    await writeFile(join(cwd, 'real.txt'), body);
    await symlink(join(cwd, 'real.txt'), join(cwd, 'alias.txt'), 'file');
    await mkdir(join(cwd, 'nested'));
    const manifestPath = join(cwd, 'completion.json');
    const verifier = new CompletionManifestVerifier();

    await writeJson(manifestPath, {
      completed: true,
      files: [{ path: 'alias.txt', size_bytes: body.length, sha256: sha256(body) }],
    });
    const linkResult = await verifier.verifyPostExit({ path: manifestPath }, cwd);
    assert.equal(linkResult.verified, false);
    assert.match(linkResult.reason ?? '', /manifest_path_not_regular_file: alias\.txt/);

    await writeJson(manifestPath, {
      completed: true,
      files: [{ path: 'nested', size_bytes: 0, sha256: sha256('') }],
    });
    const dirResult = await verifier.verifyPostExit({ path: manifestPath }, cwd);
    assert.equal(dirResult.verified, false);
    assert.match(dirResult.reason ?? '', /manifest_path_not_regular_file: nested/);
  });

  it('rejects an absolute path that resolves outside the job cwd', async () => {
    const { root, cwd } = await tempWorkspace();
    const body = Buffer.from('classified-absolute');
    const outside = join(root, 'secret.txt');
    await writeFile(outside, body);
    const manifestPath = join(cwd, 'completion.json');
    await writeJson(manifestPath, {
      completed: true,
      files: [{ path: outside, size_bytes: body.length, sha256: sha256(body) }],
    });

    const result = await new CompletionManifestVerifier().verifyPostExit({ path: manifestPath }, cwd);
    assert.equal(result.verified, false, 'absolute path outside cwd must be rejected');
    assert.match(
      result.reason ?? '',
      /escap|outside|boundary|contain|traversal|within|cwd|workspace|jail|越界|realpath/i,
    );
    assert.deepEqual(result.verified_files, []);
  });

  it('rejects a relative path that resolves outside the job cwd', async () => {
    const { root, cwd } = await tempWorkspace();
    const body = Buffer.from('classified-relative');
    await writeFile(join(root, 'secret.txt'), body);
    const manifestPath = join(cwd, 'completion.json');
    await writeJson(manifestPath, {
      completed: true,
      files: [{ path: '../secret.txt', size_bytes: body.length, sha256: sha256(body) }],
    });

    const result = await new CompletionManifestVerifier().verifyPostExit({ path: manifestPath }, cwd);
    assert.equal(result.verified, false, 'relative path escaping cwd must be rejected');
    assert.match(
      result.reason ?? '',
      /escap|outside|boundary|contain|traversal|within|cwd|workspace|jail|越界|realpath/i,
    );
    assert.deepEqual(result.verified_files, []);
  });

  it('rejects a symlink-directory pivot that lands outside the job cwd', async () => {
    const { root, cwd } = await tempWorkspace();
    const outsideDir = join(root, 'outside-dir');
    await mkdir(outsideDir);
    const body = Buffer.from('via-symlink-dir');
    await writeFile(join(outsideDir, 'note.txt'), body);
    await symlink(outsideDir, join(cwd, 'jump'), 'dir');
    const manifestPath = join(cwd, 'completion.json');
    await writeJson(manifestPath, {
      completed: true,
      files: [{ path: 'jump/note.txt', size_bytes: body.length, sha256: sha256(body) }],
    });

    const result = await new CompletionManifestVerifier().verifyPostExit({ path: manifestPath }, cwd);
    assert.equal(result.verified, false, 'symlink directory escaping cwd must be rejected');
    assert.match(
      result.reason ?? '',
      /escap|outside|boundary|contain|traversal|within|cwd|workspace|jail|越界|realpath/i,
    );
    assert.deepEqual(result.verified_files, []);
  });

  it('rejects byte-size tampering and same-length sha256 tampering', async () => {
    const { cwd } = await tempWorkspace();
    const body = Buffer.from('aaaa');
    await writeFile(join(cwd, 'out.txt'), body);
    const manifestPath = join(cwd, 'completion.json');
    const verifier = new CompletionManifestVerifier();

    await writeJson(manifestPath, {
      completed: true,
      files: [{ path: 'out.txt', size_bytes: body.length - 1, sha256: sha256(body) }],
    });
    const sizeResult = await verifier.verifyPostExit({ path: manifestPath }, cwd);
    assert.equal(sizeResult.verified, false);
    assert.match(sizeResult.reason ?? '', /manifest_size_mismatch: out\.txt/);

    await writeJson(manifestPath, {
      completed: true,
      files: [{ path: 'out.txt', size_bytes: body.length, sha256: sha256('bbbb') }],
    });
    const hashResult = await verifier.verifyPostExit({ path: manifestPath }, cwd);
    assert.equal(hashResult.verified, false);
    assert.match(hashResult.reason ?? '', /manifest_sha256_mismatch: out\.txt/);
    assert.deepEqual(hashResult.verified_files, []);
  });
});
