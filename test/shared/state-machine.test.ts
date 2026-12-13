import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  ALLOWED_JOB_TRANSITIONS,
  JOB_STATUSES,
  SIDE_EFFECT_EVIDENCE_KINDS,
  TERMINAL_JOB_STATUSES,
  TRANSITION_TRIGGERS,
  canEnterBackoffR,
  canTransitionJob,
  isTerminalStatus,
  validateJobTransition,
  type JobStatus,
  type SideEffectEvidenceInput,
  type TransitionTrigger,
} from '../../src/shared/state-machine.js';

// Authoritative 24-edge transition table derived directly from PRD §4.2 stateDiagram-v2.
const PRD_ALLOWED_EDGES: ReadonlyArray<readonly [JobStatus, JobStatus]> = [
  // Queued (3)
  ['queued', 'running'],
  ['queued', 'frozen_by_breaker'],
  ['queued', 'cancelled'],
  // Running (7)
  ['running', 'backoff_r'],
  ['running', 'auto_resume_a'],
  ['running', 'retry_b'],
  ['running', 'verifying_manifest'],
  ['running', 'succeeded'],
  ['running', 'failed'],
  ['running', 'cancelled'],
  // VerifyingManifest (4)
  ['verifying_manifest', 'succeeded'],
  ['verifying_manifest', 'auto_resume_a'],
  ['verifying_manifest', 'failed'],
  ['verifying_manifest', 'cancelled'],
  // BackoffR (2)
  ['backoff_r', 'queued'],
  ['backoff_r', 'cancelled'],
  // AutoResumeA (2)
  ['auto_resume_a', 'queued'],
  ['auto_resume_a', 'cancelled'],
  // RetryB (2)
  ['retry_b', 'queued'],
  ['retry_b', 'cancelled'],
  // FrozenByBreaker (3)
  ['frozen_by_breaker', 'queued'],
  ['frozen_by_breaker', 'failed'],
  ['frozen_by_breaker', 'cancelled'],
  // Failed (1, requires trigger === 'manual_retry' and !cancelTombstone)
  ['failed', 'queued'],
];

const PRD_ALLOWED_EDGE_SET = new Set<string>(
  PRD_ALLOWED_EDGES.map(([from, to]) => `${from}->${to}`),
);

const NON_TERMINAL_STATUSES: readonly JobStatus[] = JOB_STATUSES.filter(
  (status) => !TERMINAL_JOB_STATUSES.has(status),
);

function createMulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pickRandom<T>(rng: () => number, items: readonly T[]): T {
  const idx = Math.floor(rng() * items.length);
  const value = items[idx];
  assert.ok(value !== undefined, 'pickRandom called with non-empty array');
  return value;
}

function makeEvidence(overrides: Partial<SideEffectEvidenceInput> = {}): SideEffectEvidenceInput {
  return {
    kind: 'none',
    tool_call_count: 0,
    stream_complete: false,
    ...overrides,
  };
}

describe('PRD §4.2 CAS state machine invariants', () => {
  it('defines all 10 job statuses, 3 terminal statuses, and 24 structural edges', () => {
    assert.equal(JOB_STATUSES.length, 10);
    assert.equal(new Set(JOB_STATUSES).size, 10);
    assert.deepEqual([...TERMINAL_JOB_STATUSES].sort(), ['cancelled', 'failed', 'succeeded']);
    assert.equal(NON_TERMINAL_STATUSES.length, 7);
    assert.deepEqual([...TRANSITION_TRIGGERS], ['system', 'cancel', 'manual_retry']);
    assert.deepEqual([...SIDE_EFFECT_EVIDENCE_KINDS], [
      'rejected_before_turn',
      'archive_verified',
      'stream_terminated',
      'none',
    ]);

    for (const status of JOB_STATUSES) {
      assert.equal(isTerminalStatus(status), TERMINAL_JOB_STATUSES.has(status));
    }

    assert.deepEqual([...Object.keys(ALLOWED_JOB_TRANSITIONS)].sort(), [...JOB_STATUSES].sort());
    assert.equal(PRD_ALLOWED_EDGES.length, 24);
    assert.equal(PRD_ALLOWED_EDGE_SET.size, 24);

    let structuralCount = 0;
    for (const from of JOB_STATUSES) {
      structuralCount += ALLOWED_JOB_TRANSITIONS[from].length;
    }
    assert.equal(structuralCount, 24);
  });

  it('exhaustively validates all 10x10 = 100 (from, to) pairs (24 allowed, 76 rejected)', () => {
    let allowedCount = 0;
    let rejectedCount = 0;

    for (const from of JOB_STATUSES) {
      for (const to of JOB_STATUSES) {
        const edgeKey = `${from}->${to}`;
        const isPrdAllowed = PRD_ALLOWED_EDGE_SET.has(edgeKey);
        const trigger: TransitionTrigger =
          from === 'failed' && to === 'queued' ? 'manual_retry' : 'system';

        const result = validateJobTransition({ from, to, trigger });

        if (isPrdAllowed) {
          allowedCount += 1;
          assert.deepEqual(result, { allowed: true }, `Expected ${edgeKey} to be allowed`);
          assert.equal(canTransitionJob(from, to, undefined, trigger), true);
          assert.equal(canTransitionJob(from, to, false, trigger), true);
        } else {
          rejectedCount += 1;
          assert.deepEqual(
            result,
            { allowed: false, reason: 'invalid_transition' },
            `Expected ${edgeKey} to be rejected`,
          );
          for (const anyTrigger of TRANSITION_TRIGGERS) {
            assert.deepEqual(
              validateJobTransition({ from, to, trigger: anyTrigger }),
              { allowed: false, reason: 'invalid_transition' },
              `Expected ${edgeKey} (${anyTrigger}) to remain rejected`,
            );
            assert.equal(canTransitionJob(from, to, false, anyTrigger), false);
          }
        }
      }
    }

    assert.equal(allowedCount, 24);
    assert.equal(rejectedCount, 76);
    assert.equal(allowedCount + rejectedCount, 100);

    // Self-loops, terminal exits from succeeded/cancelled, and prototype keys must always fail.
    for (const status of JOB_STATUSES) {
      assert.equal(canTransitionJob(status, status, false, 'manual_retry'), false);
    }
    for (const to of JOB_STATUSES) {
      assert.equal(canTransitionJob('succeeded', to, false, 'manual_retry'), false);
      assert.equal(canTransitionJob('cancelled', to, false, 'manual_retry'), false);
    }
    for (const rogue of ['__proto__', 'constructor', 'toString', 'unknown_status']) {
      assert.deepEqual(
        validateJobTransition({ from: rogue as JobStatus, to: 'queued' }),
        { allowed: false, reason: 'invalid_transition' },
      );
    }
  });

  it('enforces manual_retry trigger guard on failed -> queued', () => {
    assert.deepEqual(validateJobTransition({ from: 'failed', to: 'queued' }), {
      allowed: false,
      reason: 'manual_retry_required',
    });
    assert.deepEqual(
      validateJobTransition({ from: 'failed', to: 'queued', trigger: 'system' }),
      { allowed: false, reason: 'manual_retry_required' },
    );
    assert.deepEqual(
      validateJobTransition({ from: 'failed', to: 'queued', trigger: 'cancel' }),
      { allowed: false, reason: 'manual_retry_required' },
    );
    assert.deepEqual(
      validateJobTransition({ from: 'failed', to: 'queued', trigger: 'manual_retry' }),
      { allowed: true },
    );
    assert.deepEqual(
      validateJobTransition({
        from: 'failed',
        to: 'queued',
        trigger: 'manual_retry',
        cancelTombstone: false,
      }),
      { allowed: true },
    );

    assert.equal(canTransitionJob('failed', 'queued'), false);
    assert.equal(canTransitionJob('failed', 'queued', false, 'system'), false);
    assert.equal(canTransitionJob('failed', 'queued', false, 'cancel'), false);
    assert.equal(canTransitionJob('failed', 'queued', false, 'manual_retry'), true);
  });

  it('enforces irreversible cancelTombstone across all 10 states and all triggers', () => {
    for (const from of JOB_STATUSES) {
      for (const to of JOB_STATUSES) {
        for (const trigger of TRANSITION_TRIGGERS) {
          const result = validateJobTransition({
            from,
            to,
            cancelTombstone: true,
            trigger,
          });

          if (!isTerminalStatus(from) && to === 'cancelled') {
            assert.deepEqual(
              result,
              { allowed: true },
              `Tombstoned non-terminal ${from} -> cancelled (${trigger}) must be allowed`,
            );
          } else if (PRD_ALLOWED_EDGE_SET.has(`${from}->${to}`)) {
            assert.deepEqual(
              result,
              { allowed: false, reason: 'cancel_tombstone' },
              `Tombstoned structural edge ${from} -> ${to} (${trigger}) must fail with cancel_tombstone`,
            );
          } else {
            assert.deepEqual(
              result,
              { allowed: false, reason: 'invalid_transition' },
              `Non-structural edge ${from} -> ${to} (${trigger}) must fail`,
            );
          }
        }
      }
    }

    // Explicitly verify failed -> queued under manual_retry is blocked when tombstoned.
    assert.deepEqual(
      validateJobTransition({
        from: 'failed',
        to: 'queued',
        cancelTombstone: true,
        trigger: 'manual_retry',
      }),
      { allowed: false, reason: 'cancel_tombstone' },
    );
  });

  it('satisfies PRD §7 Gate 4 property test (1,000 runs x 40 seeded interleaved events)', () => {
    const rng = createMulberry32(0x5ad0c402);
    const forbiddenAfterTombstone = new Set<JobStatus>(
      JOB_STATUSES.filter((status) => status !== 'cancelled'),
    );

    let sawCancelled = 0;
    let sawSucceeded = 0;
    let sawManualRetry = 0;
    let sawTombstoneBlocked = 0;
    const visitedStatuses = new Set<JobStatus>(['queued']);

    for (let run = 0; run < 1000; run += 1) {
      let status: JobStatus = 'queued';
      let cancelTombstone: boolean = false;
      let stateVersion = 0;
      const armedCallbacks: Array<{
        expectedVersion: number;
        from: JobStatus;
        to: JobStatus;
        trigger: TransitionTrigger;
      }> = [];

      for (let step = 0; step < 40; step += 1) {
        const prevStatus: JobStatus = status;
        const wasTombstoned: boolean = cancelTombstone;
        const roll = rng();
        let candidateTo: JobStatus;
        let trigger: TransitionTrigger = 'system';

        if (roll < 0.08) {
          // Activate irreversible cancel tombstone (simulating user/API cancel request).
          cancelTombstone = true;
          candidateTo = 'cancelled';
          trigger = 'cancel';
        } else if (roll < 0.22 && armedCallbacks.length > 0) {
          // Stale or current timer/process-exit/manifest callback firing out of order.
          // Probe the FSM directly even when expectedVersion mismatches stateVersion
          // to prove the FSM itself never resurrects tombstoned jobs or violates edges.
          const cbIdx = Math.floor(rng() * armedCallbacks.length);
          const [cb] = armedCallbacks.splice(cbIdx, 1);
          assert.ok(cb !== undefined);
          candidateTo = cb.to;
          trigger = cb.trigger;
        } else if (roll < 0.32) {
          // Manual retry attempt (often racing against tombstone or wrong state).
          candidateTo = 'queued';
          trigger = rng() < 0.7 ? 'manual_retry' : pickRandom(rng, ['system', 'cancel'] as const);
        } else if (roll < 0.74) {
          // Plausible workflow step from current state (timers, retries, manifest outcomes, completion).
          const structuralTargets: readonly JobStatus[] = ALLOWED_JOB_TRANSITIONS[prevStatus].filter(
            (target) => target !== 'cancelled',
          );
          if (structuralTargets.length > 0) {
            candidateTo = pickRandom(rng, structuralTargets);
          } else {
            candidateTo = pickRandom(rng, JOB_STATUSES);
          }
          if (
            prevStatus === 'running' &&
            (candidateTo === 'backoff_r' || candidateTo === 'auto_resume_a' || candidateTo === 'retry_b')
          ) {
            armedCallbacks.push({
              expectedVersion: stateVersion,
              from: candidateTo,
              to: 'queued',
              trigger: 'system',
            });
          } else if (prevStatus === 'verifying_manifest') {
            armedCallbacks.push({
              expectedVersion: stateVersion,
              from: 'verifying_manifest',
              to: rng() < 0.5 ? 'succeeded' : 'auto_resume_a',
              trigger: 'system',
            });
          } else if (prevStatus === 'queued' && candidateTo === 'running') {
            // Simulate an in-flight worker completion/failure callback armed while running.
            armedCallbacks.push({
              expectedVersion: stateVersion + 1,
              from: 'running',
              to: rng() < 0.5 ? 'succeeded' : 'failed',
              trigger: 'system',
            });
          }
        } else {
          // Completely arbitrary target + trigger fuzzing.
          candidateTo = pickRandom(rng, JOB_STATUSES);
          trigger = pickRandom(rng, TRANSITION_TRIGGERS);
        }

        const effectiveTombstone: boolean = cancelTombstone;
        const check = validateJobTransition({
          from: prevStatus,
          to: candidateTo,
          cancelTombstone: effectiveTombstone,
          trigger,
        });

        if (check.allowed) {
          assert.equal(check.reason, undefined);
          assert.equal(
            PRD_ALLOWED_EDGE_SET.has(`${prevStatus}->${candidateTo}`),
            true,
            `Run ${run} step ${step}: illegal edge ${prevStatus}->${candidateTo} accepted`,
          );

          if (prevStatus === 'failed' && candidateTo === 'queued') {
            assert.equal(trigger, 'manual_retry');
            assert.equal(effectiveTombstone, false);
            sawManualRetry += 1;
          }

          if (effectiveTombstone) {
            assert.equal(
              forbiddenAfterTombstone.has(candidateTo),
              false,
              `Run ${run} step ${step}: tombstoned job transitioned to ${candidateTo}`,
            );
            assert.equal(candidateTo, 'cancelled');
            assert.equal(isTerminalStatus(prevStatus), false);
          }

          assert.notEqual(prevStatus, 'succeeded', 'succeeded state must be absorbing');
          assert.notEqual(prevStatus, 'cancelled', 'cancelled state must be absorbing');
          assert.equal(wasTombstoned && candidateTo !== 'cancelled', false);

          status = candidateTo;
          stateVersion += 1;
          visitedStatuses.add(status);

          if (status === 'cancelled') sawCancelled += 1;
          if (status === 'succeeded') sawSucceeded += 1;
        } else {
          if (effectiveTombstone && candidateTo !== 'cancelled') {
            sawTombstoneBlocked += 1;
          }
        }
      }
    }

    assert.equal(visitedStatuses.size, 10, 'Property test must visit all 10 job statuses');
    assert.ok(sawCancelled > 100, `Expected substantial cancelled coverage, got ${sawCancelled}`);
    assert.ok(sawSucceeded > 100, `Expected substantial succeeded coverage, got ${sawSucceeded}`);
    assert.ok(sawManualRetry > 20, `Expected manual_retry coverage, got ${sawManualRetry}`);
    assert.ok(sawTombstoneBlocked > 100, `Expected tombstone rejection coverage, got ${sawTombstoneBlocked}`);
  });
});

describe('PRD §4.2 invariant 4: canEnterBackoffR positive-evidence gate', () => {
  const nonFastPathContexts: ReadonlyArray<{
    readonly permissionMode: 'read-only' | 'workspace-write' | 'danger-full-access';
    readonly readonlyTier: 1 | 2 | 3;
  }> = [
    { permissionMode: 'read-only', readonlyTier: 2 },
    { permissionMode: 'read-only', readonlyTier: 3 },
    { permissionMode: 'workspace-write', readonlyTier: 1 },
    { permissionMode: 'workspace-write', readonlyTier: 2 },
    { permissionMode: 'workspace-write', readonlyTier: 3 },
    { permissionMode: 'danger-full-access', readonlyTier: 1 },
    { permissionMode: 'danger-full-access', readonlyTier: 2 },
    { permissionMode: 'danger-full-access', readonlyTier: 3 },
  ];

  it('rejects immediately when overloadExhaustedReason is non-empty, even for Tier 1 read-only', () => {
    const perfectEvidence = makeEvidence({
      kind: 'rejected_before_turn',
      tool_call_count: 0,
      stream_complete: true,
    });

    for (const permissionMode of ['read-only', 'workspace-write', 'danger-full-access'] as const) {
      for (const readonlyTier of [1, 2, 3] as const) {
        assert.deepEqual(
          canEnterBackoffR({
            permissionMode,
            readonlyTier,
            evidence: perfectEvidence,
            overloadExhaustedReason: 'overload_budget_exhausted',
          }),
          { allowed: false, reason: 'overload_exhausted' },
          `Expected overload_exhausted rejection for ${permissionMode} tier ${readonlyTier}`,
        );
      }
    }
  });

  it('allows Tier 1 read-only when overloadExhaustedReason is empty or undefined, even with evidence=none', () => {
    assert.deepEqual(
      canEnterBackoffR({
        permissionMode: 'read-only',
        readonlyTier: 1,
        evidence: makeEvidence({ kind: 'none', tool_call_count: 0, stream_complete: false }),
      }),
      { allowed: true },
    );

    assert.deepEqual(
      canEnterBackoffR({
        permissionMode: 'read-only',
        readonlyTier: 1,
        evidence: makeEvidence({ kind: 'none', tool_call_count: 4, stream_complete: false }),
        overloadExhaustedReason: '',
      }),
      { allowed: true },
    );
  });

  it('rejects Tier 2/3 read-only and all writable modes without positive zero-side-effect proof', () => {
    const invalidEvidences: ReadonlyArray<{ label: string; evidence: SideEffectEvidenceInput }> = [
      {
        label: 'kind=none with 0 calls',
        evidence: makeEvidence({ kind: 'none', tool_call_count: 0, stream_complete: true }),
      },
      {
        label: 'rejected_before_turn with tool_call_count > 0',
        evidence: makeEvidence({ kind: 'rejected_before_turn', tool_call_count: 1, stream_complete: true }),
      },
      {
        label: 'stream_terminated with stream_complete=false',
        evidence: makeEvidence({ kind: 'stream_terminated', tool_call_count: 0, stream_complete: false }),
      },
      {
        label: 'stream_terminated with tool_call_count > 0',
        evidence: makeEvidence({ kind: 'stream_terminated', tool_call_count: 2, stream_complete: true }),
      },
      {
        label: 'archive_verified missing archive_check',
        evidence: makeEvidence({ kind: 'archive_verified', tool_call_count: 0, stream_complete: false }),
      },
      {
        label: 'archive_verified with checksum_verified=false',
        evidence: makeEvidence({
          kind: 'archive_verified',
          tool_call_count: 0,
          stream_complete: false,
          archive_check: {
            frames: 2,
            bytes: 256,
            checksum_verified: false,
            terminator_found: true,
          },
        }),
      },
      {
        label: 'archive_verified with terminator_found=false',
        evidence: makeEvidence({
          kind: 'archive_verified',
          tool_call_count: 0,
          stream_complete: false,
          archive_check: {
            frames: 2,
            bytes: 256,
            checksum_verified: true,
            terminator_found: false,
          },
        }),
      },
      {
        label: 'archive_verified with frames=0',
        evidence: makeEvidence({
          kind: 'archive_verified',
          tool_call_count: 0,
          stream_complete: false,
          archive_check: {
            frames: 0,
            bytes: 0,
            checksum_verified: true,
            terminator_found: true,
          },
        }),
      },
      {
        label: 'archive_verified with frames=-1',
        evidence: makeEvidence({
          kind: 'archive_verified',
          tool_call_count: 0,
          stream_complete: false,
          archive_check: {
            frames: -1,
            bytes: 64,
            checksum_verified: true,
            terminator_found: true,
          },
        }),
      },
      {
        label: 'archive_verified with tool_call_count > 0',
        evidence: makeEvidence({
          kind: 'archive_verified',
          tool_call_count: 1,
          stream_complete: true,
          archive_check: {
            frames: 1,
            bytes: 128,
            checksum_verified: true,
            terminator_found: true,
          },
        }),
      },
    ];

    for (const ctx of nonFastPathContexts) {
      for (const { label, evidence } of invalidEvidences) {
        assert.deepEqual(
          canEnterBackoffR({
            permissionMode: ctx.permissionMode,
            readonlyTier: ctx.readonlyTier,
            evidence,
          }),
          { allowed: false, reason: 'insufficient_zero_side_effect_evidence' },
          `Expected rejection for ${ctx.permissionMode} tier ${ctx.readonlyTier} with ${label}`,
        );
      }
    }
  });

  it('allows Tier 2/3 read-only and all writable modes only with positive zero-side-effect proof', () => {
    const validEvidences: ReadonlyArray<{ label: string; evidence: SideEffectEvidenceInput }> = [
      {
        label: 'rejected_before_turn + tool_call_count=0',
        evidence: makeEvidence({
          kind: 'rejected_before_turn',
          tool_call_count: 0,
          stream_complete: false,
        }),
      },
      {
        label: 'stream_terminated + stream_complete=true + tool_call_count=0',
        evidence: makeEvidence({
          kind: 'stream_terminated',
          tool_call_count: 0,
          stream_complete: true,
        }),
      },
      {
        label: 'archive_verified + checksum + terminator + frames>0 + tool_call_count=0',
        evidence: makeEvidence({
          kind: 'archive_verified',
          tool_call_count: 0,
          stream_complete: false,
          archive_check: {
            frames: 3,
            bytes: 512,
            checksum_verified: true,
            terminator_found: true,
          },
        }),
      },
    ];

    for (const ctx of nonFastPathContexts) {
      for (const { label, evidence } of validEvidences) {
        assert.deepEqual(
          canEnterBackoffR({
            permissionMode: ctx.permissionMode,
            readonlyTier: ctx.readonlyTier,
            evidence,
          }),
          { allowed: true },
          `Expected admission for ${ctx.permissionMode} tier ${ctx.readonlyTier} with ${label}`,
        );
      }
    }
  });
});
