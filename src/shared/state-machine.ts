export const JOB_STATUSES = [
  'queued',
  'running',
  'backoff_r',
  'auto_resume_a',
  'retry_b',
  'verifying_manifest',
  'frozen_by_breaker',
  'succeeded',
  'failed',
  'cancelled',
] as const;

export type JobStatus = (typeof JOB_STATUSES)[number];

export const TERMINAL_JOB_STATUSES: ReadonlySet<JobStatus> = new Set<JobStatus>([
  'succeeded',
  'failed',
  'cancelled',
]);

export function isTerminalStatus(status: JobStatus): boolean {
  return TERMINAL_JOB_STATUSES.has(status);
}

// PRD §4.2: structural edges only; tombstones and retry intent are checked below.
export const ALLOWED_JOB_TRANSITIONS: Readonly<Record<JobStatus, readonly JobStatus[]>> = {
  queued: ['running', 'frozen_by_breaker', 'cancelled'],
  running: [
    'backoff_r',
    'auto_resume_a',
    'retry_b',
    'verifying_manifest',
    'succeeded',
    'failed',
    'cancelled',
  ],
  verifying_manifest: ['succeeded', 'auto_resume_a', 'failed', 'cancelled'],
  backoff_r: ['queued', 'cancelled'],
  auto_resume_a: ['queued', 'cancelled'],
  retry_b: ['queued', 'cancelled'],
  frozen_by_breaker: ['queued', 'failed', 'cancelled'],
  failed: ['queued'],
  succeeded: [],
  cancelled: [],
};

export const TRANSITION_TRIGGERS = ['system', 'cancel', 'manual_retry'] as const;
export type TransitionTrigger = (typeof TRANSITION_TRIGGERS)[number];

export interface TransitionCheckInput {
  from: JobStatus;
  to: JobStatus;
  cancelTombstone?: boolean | undefined;
  trigger?: TransitionTrigger | undefined;
}

export interface TransitionCheckResult {
  allowed: boolean;
  reason?: string;
}

export function validateJobTransition(input: TransitionCheckInput): TransitionCheckResult {
  const { from, to, cancelTombstone, trigger = 'system' } = input;
  if (!Object.hasOwn(ALLOWED_JOB_TRANSITIONS, from) || !ALLOWED_JOB_TRANSITIONS[from].includes(to)) {
    return { allowed: false, reason: 'invalid_transition' };
  }
  if (cancelTombstone === true && (isTerminalStatus(from) || to !== 'cancelled')) {
    return { allowed: false, reason: 'cancel_tombstone' };
  }
  if (from === 'failed' && to === 'queued' && trigger !== 'manual_retry') {
    return { allowed: false, reason: 'manual_retry_required' };
  }
  return { allowed: true };
}

export function canTransitionJob(
  from: JobStatus,
  to: JobStatus,
  cancelTombstone?: boolean,
  trigger?: TransitionTrigger,
): boolean {
  return validateJobTransition({ from, to, cancelTombstone, trigger }).allowed;
}

export const SIDE_EFFECT_EVIDENCE_KINDS = [
  'rejected_before_turn',
  'archive_verified',
  'stream_terminated',
  'none',
] as const;

export type SideEffectEvidenceKind = (typeof SIDE_EFFECT_EVIDENCE_KINDS)[number];

export interface ArchiveCheckSummary {
  frames: number;
  bytes: number;
  checksum_verified: boolean;
  terminator_found: boolean;
}

export interface SideEffectEvidenceInput {
  kind: SideEffectEvidenceKind;
  tool_call_count: number;
  archive_check?: ArchiveCheckSummary | undefined;
  stream_complete: boolean;
}

export interface BackoffRGateInput {
  readonlyTier: 1 | 2 | 3;
  permissionMode: 'read-only' | 'workspace-write' | 'danger-full-access';
  evidence: SideEffectEvidenceInput;
  overloadExhaustedReason?: string | undefined;
}

// PRD §4.2 invariant 4: zero observed calls alone cannot rule out a truncated stream.
function hasZeroSideEffectEvidence(evidence: SideEffectEvidenceInput): boolean {
  if (evidence.tool_call_count !== 0) return false;

  switch (evidence.kind) {
    case 'rejected_before_turn':
      return true;
    case 'stream_terminated':
      return evidence.stream_complete === true;
    case 'archive_verified': {
      const archive = evidence.archive_check;
      return (
        archive?.checksum_verified === true &&
        archive.terminator_found === true &&
        archive.frames > 0
      );
    }
    default:
      return false;
  }
}

export function canEnterBackoffR(input: BackoffRGateInput): { allowed: boolean; reason?: string } {
  if (input.overloadExhaustedReason) {
    return { allowed: false, reason: 'overload_exhausted' };
  }
  if (input.permissionMode === 'read-only' && input.readonlyTier === 1) {
    return { allowed: true };
  }
  if (!hasZeroSideEffectEvidence(input.evidence)) {
    return { allowed: false, reason: 'insufficient_zero_side_effect_evidence' };
  }
  return { allowed: true };
}
