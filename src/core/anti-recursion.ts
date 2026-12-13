import { randomBytes } from 'node:crypto';
import {
  ENV_SUBAGENT_CAP_TOKEN,
  ENV_SUBAGENT_DEPTH,
  ENV_SUBAGENT_PARENT_JOB,
  SadockError,
  type BridgeTrustContext,
  type HostKind,
  type IAntiRecursionGuard,
  type ResolvedRecursionContext,
} from '../shared/index.js';

interface TokenOwner {
  readonly jobId: string;
  readonly nestingDepth: number;
}

/** Capability-backed recursion guard; unknown bridge ancestry fails closed. */
export class AntiRecursionGuard implements IAntiRecursionGuard {
  private readonly tokenOwners = new Map<string, TokenOwner>();

  assertDispatchAllowed(
    trust: BridgeTrustContext | undefined,
    maxNestingDepth: number,
    lookupOwnedJobDepth: (jobId: string) => number | undefined,
  ): ResolvedRecursionContext {
    const maxDepth = Number.isSafeInteger(maxNestingDepth) && maxNestingDepth >= 0
      ? maxNestingDepth
      : 0;
    const host: HostKind = trust?.host ?? 'legacy';
    let effectiveDepth = trust?.env_depth ?? 0;
    let parentJobId: string | undefined;
    let failClosed = false;
    const parentDepths: number[] = [];

    if (trust?.capability_token !== undefined) {
      const owner = this.tokenOwners.get(trust.capability_token);
      if (owner === undefined) {
        failClosed = true;
      } else {
        parentJobId = owner.jobId;
        parentDepths.push(owner.nestingDepth);
      }
    }

    if (trust?.env_parent_job_id !== undefined) {
      const envParentId = trust.env_parent_job_id;
      const tokenOwner = trust.capability_token === undefined
        ? undefined
        : this.tokenOwners.get(trust.capability_token);
      const depth = tokenOwner?.jobId === envParentId
        ? tokenOwner.nestingDepth
        : lookupOwnedJobDepth(envParentId);
      if (depth === undefined) {
        failClosed = true;
      } else {
        parentDepths.push(depth);
      }
      if (parentJobId === undefined) parentJobId = envParentId;
    }

    for (const parentDepth of parentDepths) {
      effectiveDepth = Math.max(effectiveDepth, parentDepth + 1);
    }
    if (failClosed) effectiveDepth = maxDepth;

    if (effectiveDepth >= maxDepth) {
      throw new SadockError(
        'RECURSION_BLOCKED',
        `Dispatch nesting depth ${effectiveDepth} reaches the configured maximum ${maxDepth}.`,
        { statusCode: 403, details: { effective_depth: effectiveDepth, max_nesting_depth: maxDepth } },
      );
    }

    const resolved: ResolvedRecursionContext = { host, effective_depth: effectiveDepth };
    if (parentJobId !== undefined) {
      return { ...resolved, parent_job_id: parentJobId };
    }
    return resolved;
  }

  issueChildEnv(jobId: string, jobNestingDepth: number): {
    capabilityToken: string;
    env: Record<string, string>;
  } {
    let capabilityToken: string;
    do {
      capabilityToken = randomBytes(32).toString('hex');
    } while (this.tokenOwners.has(capabilityToken));
    this.tokenOwners.set(capabilityToken, { jobId, nestingDepth: jobNestingDepth });
    return {
      capabilityToken,
      env: {
        [ENV_SUBAGENT_DEPTH]: String(jobNestingDepth + 1),
        [ENV_SUBAGENT_PARENT_JOB]: jobId,
        [ENV_SUBAGENT_CAP_TOKEN]: capabilityToken,
      },
    };
  }

  revokeJobTokens(jobId: string): void {
    for (const [token, owner] of this.tokenOwners) {
      if (owner.jobId === jobId) this.tokenOwners.delete(token);
    }
  }
}
