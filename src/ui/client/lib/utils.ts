import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';
import {
  isJobTerminal,
  isWaitingRetryStatus,
  type BreakerState,
  type ChannelHealthView,
  type JobStatus,
  type JobSummaryView,
  type OverviewTimeWindow,
  type TranslateFn,
  type UiBeamPalette,
  type UiLanguage,
} from '../types.js';

export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}

export function formatCompactNumber(
  value: number | null | undefined,
  lang: UiLanguage = 'en',
  unavailable = '—',
): string {
  if (value == null || !Number.isFinite(value)) return unavailable;
  if (Math.abs(value) < 1_000) {
    return new Intl.NumberFormat(lang, { maximumFractionDigits: 0 }).format(value);
  }
  const abs = Math.abs(value);
  if (abs >= 1_000_000) {
    return `${stripTrailingZero((value / 1_000_000).toFixed(2))}M`;
  }
  return `${stripTrailingZero((value / 1_000).toFixed(abs >= 100_000 ? 1 : 2))}K`;
}

function stripTrailingZero(raw: string): string {
  return raw.replace(/\.0+$|(\.\d*[1-9])0+$/, '$1');
}

export function formatDurationMs(
  ms: number | null | undefined,
  lang: UiLanguage,
  t: TranslateFn,
): string {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return t('common.unavailable');
  if (ms < 1_000) return `${Math.max(0, Math.round(ms))}ms`;
  if (ms < 60_000) return `${(ms / 1_000).toFixed(1)}s`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.floor(ms / 1_000) % 60;
  return lang.startsWith('zh') ? `${minutes}m ${seconds}s` : `${minutes}m ${seconds}s`;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

export function formatTimestamp(
  iso: string | null | undefined,
  mode: 'full' | 'short' = 'full',
  unavailable = '—',
): string {
  if (!iso) return unavailable;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return unavailable;
  const d = new Date(ms);
  if (mode === 'short') {
    return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

export function resolveJobTimeMs(job: JobSummaryView): number | null {
  const raw = job.created_at ?? job.started_at ?? job.ended_at;
  if (!raw) return null;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

export function resolveTimeWindowBounds(
  window: OverviewTimeWindow,
  nowMs = Date.now(),
): { startMs: number | null; endMs: number } {
  if (window === 'all') return { startMs: null, endMs: nowMs };
  if (window === 'today') {
    const start = new Date(nowMs);
    start.setHours(0, 0, 0, 0);
    return { startMs: start.getTime(), endMs: nowMs };
  }
  if (window === '24h') {
    return { startMs: nowMs - 24 * 3_600_000, endMs: nowMs };
  }
  return { startMs: nowMs - 7 * 24 * 3_600_000, endMs: nowMs };
}

export function filterJobsByWindow(
  jobs: readonly JobSummaryView[],
  window: OverviewTimeWindow,
  nowMs = Date.now(),
): JobSummaryView[] {
  const { startMs } = resolveTimeWindowBounds(window, nowMs);
  if (startMs === null) return [...jobs];
  return jobs.filter((job) => {
    const ts = resolveJobTimeMs(job);
    // Jobs lacking timestamps (e.g. legacy fixtures) remain visible rather than disappearing.
    if (ts === null) return true;
    return ts >= startMs;
  });
}

export function getJobTone(status: JobStatus): 'primary' | 'success' | 'warning' | 'danger' | 'neutral' {
  if (status === 'running') return 'primary';
  if (status === 'succeeded') return 'success';
  if (status === 'failed') return 'danger';
  if (isWaitingRetryStatus(status)) return 'warning';
  return 'neutral';
}

export function getJobBeamState(status: JobStatus): 'running' | 'waiting' | 'none' {
  if (status === 'running') return 'running';
  if (isWaitingRetryStatus(status)) return 'waiting';
  if (!isJobTerminal(status) && status === 'queued') return 'waiting';
  return 'none';
}

export function extractChannelBreaker(channel: ChannelHealthView): BreakerState {
  const rec = channel as unknown as Record<string, unknown>;
  const raw = rec.breaker_state ?? rec.breaker ?? rec.state;
  const val = raw && typeof raw === 'object' && 'state' in raw ? (raw as { state: unknown }).state : raw;
  return val === 'open' || val === 'half_open' ? val : 'closed';
}

export const BEAM_PALETTE_SWATCHES: Readonly<Record<UiBeamPalette, string>> = {
  gemini: 'linear-gradient(135deg, #4285F4, #9B72CB, #EB4335, #34A853)',
  aurora: 'linear-gradient(135deg, #10B981, #06B6D4, #3B82F6)',
  vivid: 'linear-gradient(135deg, #EC4899, #8B5CF6, #06B6D4)',
  neon: 'linear-gradient(135deg, #22D3EE, #A855F7, #F43F5E)',
  theme: 'linear-gradient(135deg, #1D4ED8, #60A5FA)',
  amber: 'linear-gradient(135deg, #D97706, #FBBF24)',
};
