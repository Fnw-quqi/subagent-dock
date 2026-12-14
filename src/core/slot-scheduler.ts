import { DEFAULT_GLOBAL_MAX_CONCURRENT } from '../shared/index.js';
import type {
  ChannelRule,
  IClock,
  ISlotScheduler,
  SlotAcquisition,
  SlotSummary,
  TimerHandle,
} from '../shared/index.js';
import { clearTimeout, setTimeout } from 'node:timers';

/** Resolves the exact/wildcard rule and its shared capacity/failure bucket key. */
export function matchChannelRuleEntry(
  channel: string,
  rules: Readonly<Record<string, ChannelRule>>,
): { key: string; rule: ChannelRule } | undefined {
  const exact = rules[channel];
  if (exact !== undefined) return { key: channel, rule: exact };

  let bestPrefixLength = -1;
  let best: { key: string; rule: ChannelRule } | undefined;
  for (const [pattern, rule] of Object.entries(rules)) {
    if (!pattern.endsWith('*') || pattern.indexOf('*') !== pattern.length - 1) continue;
    const prefix = pattern.slice(0, -1);
    // A slash-terminated pattern names a path segment suffix: `fragile-relay/*`
    // therefore also matches `provider-responses/fragile-relay/grok-4.7`.
    const matches = channel.startsWith(prefix) || (prefix.endsWith('/') && channel.includes(`/${prefix}`));
    if (prefix.length > bestPrefixLength && matches) {
      bestPrefixLength = prefix.length;
      best = { key: pattern, rule };
    }
  }
  return best;
}

/** Selects an exact channel rule first, then the longest wildcard prefix. */
export function matchChannelRule(
  channel: string,
  rules: Readonly<Record<string, ChannelRule>>,
): ChannelRule | undefined {
  return matchChannelRuleEntry(channel, rules)?.rule;
}

/** Wall-clock implementation used by production code; injectable clocks remain deterministic in tests. */
export class SystemClock implements IClock {
  nowMs(): number {
    return Date.now();
  }

  nowIso(): string {
    return new Date().toISOString();
  }

  setTimer(delayMs: number, callback: () => void): TimerHandle {
    const timer = setTimeout(callback, Math.max(0, delayMs));
    return { cancel: () => clearTimeout(timer) };
  }
}

interface QueuedJob {
  readonly jobId: string;
  readonly channel: string;
  readonly sequence: number;
}

/** Fair global/channel slot scheduler with per-channel FIFO queues and round-robin backfilling. */
export class TwoLevelSlotScheduler implements ISlotScheduler {
  private globalMaxConcurrent = DEFAULT_GLOBAL_MAX_CONCURRENT;
  private channelRules: Readonly<Record<string, ChannelRule>> = {};
  private readonly active = new Map<string, string>();
  private readonly queues = new Map<string, QueuedJob[]>();
  private readonly knownChannels: string[] = [];
  private nextSequence = 0;
  private roundRobinIndex = 0;

  configure(globalMaxConcurrent: number, channels: Readonly<Record<string, ChannelRule>>): void {
    this.globalMaxConcurrent = Number.isSafeInteger(globalMaxConcurrent) && globalMaxConcurrent > 0
      ? globalMaxConcurrent
      : DEFAULT_GLOBAL_MAX_CONCURRENT;
    this.channelRules = channels;
  }

  resolveChannelCap(channel: string): number {
    return matchChannelRule(channel, this.channelRules)?.max_concurrent ?? this.globalMaxConcurrent;
  }

  private bucketKey(channel: string): string {
    return matchChannelRuleEntry(channel, this.channelRules)?.key ?? channel;
  }

  enqueue(jobId: string, channel: string): void {
    if (this.active.has(jobId) || this.isQueued(jobId)) return;
    this.rememberChannel(channel);
    const queue = this.queues.get(channel) ?? [];
    queue.push({ jobId, channel, sequence: this.nextSequence++ });
    this.queues.set(channel, queue);
  }

  removeQueued(jobId: string): boolean {
    for (const [channel, queue] of this.queues) {
      const index = queue.findIndex((item) => item.jobId === jobId);
      if (index < 0) continue;
      queue.splice(index, 1);
      if (queue.length === 0) this.queues.delete(channel);
      return true;
    }
    return false;
  }

  drainEligible(canAcquire: (jobId: string, channel: string) => boolean = () => true): SlotAcquisition[] {
    const acquired: SlotAcquisition[] = [];
    while (this.active.size < this.globalMaxConcurrent) {
      const channelCount = this.knownChannels.length;
      if (channelCount === 0) break;

      let selectedChannel: string | undefined;
      let selectedQueueIndex = -1;
      let selectedOrderIndex = -1;
      for (let offset = 0; offset < channelCount; offset += 1) {
        const orderIndex = (this.roundRobinIndex + offset) % channelCount;
        const channel = this.knownChannels[orderIndex];
        if (channel === undefined) continue;
        const queue = this.queues.get(channel);
        if (queue === undefined || queue.length === 0) continue;
        if (this.countActiveOnChannel(channel) >= this.resolveChannelCap(channel)) continue;

        const eligibleIndex = queue.findIndex((item) => canAcquire(item.jobId, channel));
        if (eligibleIndex < 0) continue;
        selectedChannel = channel;
        selectedQueueIndex = eligibleIndex;
        selectedOrderIndex = orderIndex;
        break;
      }

      if (selectedChannel === undefined || selectedQueueIndex < 0) break;
      const queue = this.queues.get(selectedChannel);
      const selected = queue?.splice(selectedQueueIndex, 1)[0];
      if (queue?.length === 0) this.queues.delete(selectedChannel);
      if (selected === undefined) continue;

      this.active.set(selected.jobId, selected.channel);
      acquired.push({ jobId: selected.jobId, channel: selected.channel });
      this.roundRobinIndex = (selectedOrderIndex + 1) % channelCount;
    }
    return acquired;
  }

  /** Restores an already-running job after ledger/process reconciliation. */
  adoptActive(jobId: string, channel: string): void {
    if (this.active.has(jobId)) return;
    this.removeQueued(jobId);
    this.rememberChannel(channel);
    this.active.set(jobId, channel);
  }

  /** Frees one slot; the next drainEligible call backfills it one-for-one. */
  releaseActive(jobId: string): boolean {
    return this.active.delete(jobId);
  }

  isActive(jobId: string): boolean {
    return this.active.has(jobId);
  }

  isQueued(jobId: string): boolean {
    for (const queue of this.queues.values()) {
      if (queue.some((item) => item.jobId === jobId)) return true;
    }
    return false;
  }

  getSlotSummary(): SlotSummary {
    let queued = 0;
    for (const queue of this.queues.values()) queued += queue.length;
    return { active: this.active.size, queued, max: this.globalMaxConcurrent };
  }

  getChannelCounts(channel: string): { active: number; queued: number; max_concurrent: number } {
    return {
      active: this.countActiveOnChannel(channel),
      queued: this.queues.get(channel)?.length ?? 0,
      max_concurrent: this.resolveChannelCap(channel),
    };
  }

  listKnownChannels(): string[] {
    return [...this.knownChannels];
  }

  private rememberChannel(channel: string): void {
    if (this.knownChannels.includes(channel)) return;
    this.knownChannels.push(channel);
  }

  private countActiveOnChannel(channel: string): number {
    let count = 0;
    const bucket = this.bucketKey(channel);
    for (const activeChannel of this.active.values()) {
      if (this.bucketKey(activeChannel) === bucket) count += 1;
    }
    return count;
  }
}
