import * as React from 'react';
import {
  Activity,
  ArrowRight,
  Layers,
  Sparkles,
  XCircle,
} from 'lucide-react';
import type { ViewProps } from '../app.js';
import {
  BeamSurface,
  BreakerBadge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  PillSelect,
  SlotDotProgress,
  StatusDotBadge,
  Tabs,
  TabsList,
  TabsTrigger,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '../components/ui/index.js';
import { formatStatusLabel } from '../i18n.js';
import {
  cn,
  extractChannelBreaker,
  filterJobsByWindow,
  formatCompactNumber,
  formatDurationMs,
  formatTimestamp,
  getJobBeamState,
  resolveJobTimeMs,
  resolveTimeWindowBounds,
} from '../lib/utils.js';
import {
  isJobTerminal,
  isWaitingRetryStatus,
  type BreakerState,
  type EngineKind,
  type JobSummaryView,
  type OverviewHeatmapMetric,
  type OverviewTimeWindow,
} from '../types.js';

const SPARKLINE_BUCKETS = 18;
const HEATMAP_COLS = 24;
const HEATMAP_ROWS = 3;
const HEATMAP_BUCKETS = HEATMAP_COLS * HEATMAP_ROWS;
const TIMELINE_SLOTS = 24;

function buildSparklinePath(values: readonly number[], width = 220, height = 38): { line: string; area: string } {
  const count = values.length;
  if (count === 0) {
    const mid = height - 4;
    return {
      line: `M 0 ${mid} L ${width} ${mid}`,
      area: `M 0 ${height} L 0 ${mid} L ${width} ${mid} L ${width} ${height} Z`,
    };
  }
  const maxVal = Math.max(...values, 0);
  const padTop = 5;
  const padBottom = 4;
  const usableHeight = Math.max(8, height - padTop - padBottom);
  const stepX = count > 1 ? width / (count - 1) : width;

  const points = values.map((val, index) => {
    const x = Number((index * stepX).toFixed(1));
    const ratio = maxVal > 0 ? Math.max(0, val) / maxVal : 0;
    const y = Number((height - padBottom - ratio * usableHeight).toFixed(1));
    return { x, y };
  });

  const first = points[0] ?? { x: 0, y: height - padBottom };
  const last = points[points.length - 1] ?? { x: width, y: height - padBottom };
  const segments = points.map((pt, idx) => `${idx === 0 ? 'M' : 'L'} ${pt.x} ${pt.y}`).join(' ');
  const area = `${segments} L ${last.x} ${height} L ${first.x} ${height} Z`;
  return { line: segments, area };
}

function MiniAreaSparkline({
  values,
  gradientId,
  strokeClassName = 'text-primary',
}: {
  values: readonly number[];
  gradientId: string;
  strokeClassName?: string;
}): React.JSX.Element {
  const { line, area } = React.useMemo(() => buildSparklinePath(values, 240, 38), [values]);
  return (
    <svg
      viewBox="0 0 240 38"
      preserveAspectRatio="none"
      aria-hidden="true"
      className={cn('h-9 w-full overflow-visible', strokeClassName)}
    >
      <defs>
        <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="currentColor" stopOpacity="0.24" />
          <stop offset="100%" stopColor="currentColor" stopOpacity="0.0" />
        </linearGradient>
      </defs>
      <path d={area} fill={`url(#${gradientId})`} />
      <path
        d={line}
        fill="none"
        stroke="currentColor"
        strokeWidth="1.65"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function resolveAdaptiveBounds(
  jobs: readonly JobSummaryView[],
  window: OverviewTimeWindow,
  nowMs: number,
): { startMs: number; endMs: number } {
  const raw = resolveTimeWindowBounds(window, nowMs);
  if (raw.startMs !== null) {
    return { startMs: raw.startMs, endMs: Math.max(raw.startMs + 60_000, raw.endMs) };
  }
  const timestamps = jobs
    .map((job) => resolveJobTimeMs(job))
    .filter((ts): ts is number => ts !== null);
  if (timestamps.length === 0) {
    return { startMs: nowMs - 24 * 3_600_000, endMs: nowMs };
  }
  const earliest = Math.min(...timestamps);
  const latest = Math.max(...timestamps, nowMs);
  const span = Math.max(3_600_000, latest - earliest);
  return { startMs: latest - span, endMs: latest };
}

function jobTotalTokens(job: JobSummaryView): number {
  const u = job.usage;
  if (!u) return 0;
  if (typeof u.total_tokens === 'number' && Number.isFinite(u.total_tokens)) return u.total_tokens;
  return (u.input_tokens ?? 0) + (u.output_tokens ?? 0);
}

export function OverviewView({ state, store, t }: ViewProps): React.JSX.Element {
  const snapshot = state.snapshot;
  const nowMs = snapshot?.generated_at ? Date.parse(snapshot.generated_at) || Date.now() : Date.now();

  const windowOptions = React.useMemo(
    () =>
      (['24h', 'today', '7d', 'all'] as const).map((value) => ({
        value,
        label: t(`overview.window.${value}`),
      })),
    [t],
  );

  const engineOptions = React.useMemo(
    () => [
      { value: 'all' as const, label: t('filter.allEngines') },
      { value: 'dsh' as const, label: t('engine.dsh') },
      { value: 'codex' as const, label: t('engine.codex') },
    ],
    [t],
  );

  const allJobs = snapshot?.jobs ?? [];
  const filteredJobs = React.useMemo(() => {
    const byWindow = filterJobsByWindow(allJobs, state.timeWindow, nowMs);
    return state.engineFilter === 'all'
      ? byWindow
      : byWindow.filter((job) => job.engine === state.engineFilter);
  }, [allJobs, state.timeWindow, state.engineFilter, nowMs]);

  const bounds = React.useMemo(
    () => resolveAdaptiveBounds(filteredJobs, state.timeWindow, nowMs),
    [filteredJobs, state.timeWindow, nowMs],
  );

  const rangeText = React.useMemo(() => {
    const fromStr = formatTimestamp(new Date(bounds.startMs).toISOString(), 'short');
    const toStr = formatTimestamp(new Date(bounds.endMs).toISOString(), 'short');
    return `${fromStr} — ${toStr}`;
  }, [bounds]);

  // Aggregate KPI metrics across filtered window (falling back to daemon totals when unfiltered & timestamps absent)
  const kpiStats = React.useMemo(() => {
    let succeeded = 0;
    let failed = 0;
    let active = 0;
    let inputTokens = 0;
    let outputTokens = 0;
    let totalTokens = 0;

    for (const job of filteredJobs) {
      if (job.status === 'succeeded') succeeded += 1;
      else if (job.status === 'failed') failed += 1;
      else if (!isJobTerminal(job.status)) active += 1;

      inputTokens += job.usage?.input_tokens ?? 0;
      outputTokens += job.usage?.output_tokens ?? 0;
      totalTokens += jobTotalTokens(job);
    }

    if (
      state.timeWindow === 'all' &&
      state.engineFilter === 'all' &&
      totalTokens === 0 &&
      (snapshot?.tokens.total_tokens ?? 0) > 0
    ) {
      totalTokens = snapshot?.tokens.total_tokens ?? 0;
      inputTokens = snapshot?.tokens.input_tokens ?? 0;
      outputTokens = snapshot?.tokens.output_tokens ?? 0;
    }

    const totalCount = filteredJobs.length;
    const avgTokens = totalCount > 0 ? Math.round(totalTokens / totalCount) : 0;

    // Sparkline buckets
    const jobSeries = Array.from({ length: SPARKLINE_BUCKETS }, () => 0);
    const tokenSeries = Array.from({ length: SPARKLINE_BUCKETS }, () => 0);
    const span = Math.max(1, bounds.endMs - bounds.startMs);

    filteredJobs.forEach((job, idx) => {
      const ts = resolveJobTimeMs(job);
      const bucket =
        ts !== null
          ? Math.min(
              SPARKLINE_BUCKETS - 1,
              Math.max(0, Math.floor(((ts - bounds.startMs) / span) * SPARKLINE_BUCKETS)),
            )
          : SPARKLINE_BUCKETS - 1 - (idx % SPARKLINE_BUCKETS);
      jobSeries[bucket] = (jobSeries[bucket] ?? 0) + 1;
      tokenSeries[bucket] = (tokenSeries[bucket] ?? 0) + jobTotalTokens(job);
    });

    return {
      totalCount,
      succeeded,
      failed,
      active,
      inputTokens,
      outputTokens,
      totalTokens,
      avgTokens,
      jobSeries,
      tokenSeries,
    };
  }, [filteredJobs, state.timeWindow, state.engineFilter, snapshot?.tokens, bounds]);

  // Heatmap 72-bucket matrix (3 rows x 24 cols, Powertools layout)
  const heatmapData = React.useMemo(() => {
    const span = Math.max(1, bounds.endMs - bounds.startMs);
    const bucketWidth = span / HEATMAP_BUCKETS;
    const rawValues = Array.from({ length: HEATMAP_BUCKETS }, () => 0);

    filteredJobs.forEach((job, idx) => {
      const ts = resolveJobTimeMs(job);
      const bucket =
        ts !== null
          ? Math.min(
              HEATMAP_BUCKETS - 1,
              Math.max(0, Math.floor(((ts - bounds.startMs) / span) * HEATMAP_BUCKETS)),
            )
          : HEATMAP_BUCKETS - 1 - (idx % HEATMAP_BUCKETS);
      const delta =
        state.heatmapMetric === 'tokens'
          ? jobTotalTokens(job)
          : state.heatmapMetric === 'duration'
            ? job.duration_ms ?? 0
            : 1;
      rawValues[bucket] = (rawValues[bucket] ?? 0) + delta;
    });

    const maxVal = Math.max(...rawValues, 0);
    return rawValues.map((value, index) => {
      const bucketStart = bounds.startMs + index * bucketWidth;
      const ratio = maxVal > 0 ? value / maxVal : 0;
      const level =
        value <= 0 ? 0 : ratio < 0.25 ? 1 : ratio < 0.5 ? 2 : ratio < 0.78 ? 3 : 4;
      return {
        index,
        value,
        level,
        timeLabel: formatTimestamp(new Date(bucketStart).toISOString(), 'short'),
      };
    });
  }, [filteredJobs, bounds, state.heatmapMetric]);

  // Model & Channel Health Timeline rows (up to 8 rows, 24 blocks each)
  const timelineRows = React.useMemo(() => {
    const breakerByChannel = new Map<string, BreakerState>();
    for (const ch of snapshot?.channels ?? []) {
      breakerByChannel.set(ch.channel, extractChannelBreaker(ch));
    }

    const grouped = new Map<
      string,
      { label: string; breaker: BreakerState; jobs: JobSummaryView[] }
    >();

    for (const job of filteredJobs) {
      const key = job.model || job.channel;
      const existing = grouped.get(key);
      const breaker = breakerByChannel.get(job.channel) ?? 'closed';
      if (existing) {
        existing.jobs.push(job);
        if (breaker === 'open' || (breaker === 'half_open' && existing.breaker === 'closed')) {
          existing.breaker = breaker;
        }
      } else {
        grouped.set(key, { label: key, breaker, jobs: [job] });
      }
    }

    for (const ch of snapshot?.channels ?? []) {
      if (state.engineFilter !== 'all' && !ch.channel.startsWith(state.engineFilter)) continue;
      if (![...grouped.values()].some((item) => item.label === ch.channel)) {
        const hasModelInChannel = filteredJobs.some((j) => j.channel === ch.channel);
        if (!hasModelInChannel) {
          grouped.set(ch.channel, {
            label: ch.channel,
            breaker: extractChannelBreaker(ch),
            jobs: [],
          });
        }
      }
    }

    const span = Math.max(1, bounds.endMs - bounds.startMs);
    return [...grouped.values()].slice(0, 8).map((row) => {
      const slots: Array<{ state: 'ok' | 'warn' | 'fail' | 'idle'; count: number; label: string }> =
        Array.from({ length: TIMELINE_SLOTS }, (_, slotIdx) => {
          const slotTs = bounds.startMs + (slotIdx / TIMELINE_SLOTS) * span;
          return {
            state: 'idle',
            count: 0,
            label: formatTimestamp(new Date(slotTs).toISOString(), 'short'),
          };
        });

      let finished = 0;
      let succeeded = 0;

      row.jobs.forEach((job, idx) => {
        if (job.status === 'succeeded') {
          finished += 1;
          succeeded += 1;
        } else if (job.status === 'failed') {
          finished += 1;
        }

        const ts = resolveJobTimeMs(job);
        const slotIndex =
          ts !== null
            ? Math.min(
                TIMELINE_SLOTS - 1,
                Math.max(0, Math.floor(((ts - bounds.startMs) / span) * TIMELINE_SLOTS)),
              )
            : TIMELINE_SLOTS - 1 - (idx % TIMELINE_SLOTS);
        const target = slots[slotIndex];
        if (!target) return;
        target.count += 1;
        if (job.status === 'failed' || job.status === 'frozen_by_breaker') {
          target.state = 'fail';
        } else if (
          target.state !== 'fail' &&
          (isWaitingRetryStatus(job.status) || job.attempts_count > 1 || job.status === 'running')
        ) {
          target.state = 'warn';
        } else if (target.state === 'idle' && job.status === 'succeeded') {
          target.state = 'ok';
        }
      });

      const rate = finished > 0 ? Math.round((succeeded / finished) * 100) : row.breaker === 'open' ? 0 : 100;
      return {
        label: row.label,
        breaker: row.breaker,
        slots,
        rate,
        hasSamples: row.jobs.length > 0,
      };
    });
  }, [filteredJobs, snapshot?.channels, state.engineFilter, bounds]);

  const activeJobs = React.useMemo(
    () => allJobs.filter((job) => !isJobTerminal(job.status)),
    [allJobs],
  );

  if (!snapshot) {
    return (
      <Card className="p-8 text-center text-xs text-muted-foreground" role="status">
        {t('common.loading')}
      </Card>
    );
  }

  const formatHeatValue = (val: number): string => {
    if (state.heatmapMetric === 'tokens') return `${formatCompactNumber(val, state.language)} tok`;
    if (state.heatmapMetric === 'duration') return formatDurationMs(val, state.language, t);
    return t('job.count', { count: val });
  };

  return (
    <section className="space-y-4">
      {/* Powertools-style top capsule filter bar */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <PillSelect<OverviewTimeWindow>
            value={state.timeWindow}
            onValueChange={(next) => store.setTimeWindow(next)}
            options={windowOptions}
            ariaLabel={t('overview.window.24h')}
          />
          <PillSelect<'all' | EngineKind>
            value={state.engineFilter}
            onValueChange={(next) => store.setEngineFilter(next)}
            options={engineOptions}
            ariaLabel={t('filter.engine')}
          />
          <span className="px-1 text-xs text-muted-foreground tabular-nums">
            {t('overview.windowRange', { range: rangeText })}
          </span>
        </div>

        <Button
          variant="ghost"
          size="sm"
          onClick={() => store.setTab('jobs')}
          className="text-xs text-muted-foreground hover:text-foreground"
        >
          <span>{t('overview.viewAllJobs')}</span>
          <ArrowRight className="h-3.5 w-3.5" />
        </Button>
      </div>

      {/* 3 KPI Metric Cards with Icon Badges & Area Sparklines */}
      <div className="grid grid-cols-1 gap-3.5 md:grid-cols-3">
        {/* KPI 1: Concurrency Slots */}
        <Card className="flex flex-col justify-between p-5">
          <div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-muted-foreground">{t('kpi.slots')}</span>
              <span className="inline-flex h-7 w-7 items-center justify-center rounded-lg bg-primary/10 text-primary">
                <Layers className="h-3.5 w-3.5" />
              </span>
            </div>
            <div className="mt-2 text-3xl font-bold tracking-tight text-foreground tabular-nums">
              {snapshot.slots.active}
              <span className="text-lg font-medium text-muted-foreground"> / {snapshot.slots.max}</span>
            </div>
            <div className="mt-2 flex items-center gap-3 text-xs text-muted-foreground">
              <span className="inline-flex items-center gap-1.5">
                <span className="h-1.5 w-1.5 rounded-full bg-primary" />
                {t('kpi.running')} <strong className="text-foreground">{snapshot.slots.active}</strong>
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="h-1.5 w-1.5 rounded-full bg-amber-500" />
                {t('kpi.queued')} <strong className="text-foreground">{snapshot.slots.queued}</strong>
              </span>
            </div>
          </div>
          <div className="mt-4 pt-1">
            <SlotDotProgress
              active={snapshot.slots.active}
              queued={snapshot.slots.queued}
              max={snapshot.slots.max}
              label={t('kpi.slots')}
            />
          </div>
        </Card>

        {/* KPI 2: Job Execution + Sparkline */}
        <Card className="flex flex-col justify-between p-5 pb-3.5">
          <div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-muted-foreground">{t('kpi.jobs')}</span>
              <span className="inline-flex h-7 w-7 items-center justify-center rounded-lg bg-primary/10 text-primary">
                <Activity className="h-3.5 w-3.5" />
              </span>
            </div>
            <div className="mt-2 text-3xl font-bold tracking-tight text-foreground tabular-nums">
              {formatCompactNumber(kpiStats.totalCount, state.language)}
            </div>
            <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
              <span className="inline-flex items-center gap-1 text-emerald-600 dark:text-emerald-400 font-medium">
                <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                {kpiStats.succeeded} {t('kpi.succeeded')}
              </span>
              <span className="inline-flex items-center gap-1 text-red-600 dark:text-red-400 font-medium">
                <span className="h-1.5 w-1.5 rounded-full bg-red-500" />
                {kpiStats.failed} {t('kpi.failed')}
              </span>
              {kpiStats.active > 0 && (
                <span className="inline-flex items-center gap-1 text-primary font-medium">
                  <span className="h-1.5 w-1.5 rounded-full bg-primary animate-pulse" />
                  {kpiStats.active} {t('kpi.running')}
                </span>
              )}
            </div>
          </div>
          <div className="mt-3">
            <MiniAreaSparkline values={kpiStats.jobSeries} gradientId="sd-spark-jobs" />
          </div>
        </Card>

        {/* KPI 3: Token Usage + Sparkline */}
        <Card className="flex flex-col justify-between p-5 pb-3.5">
          <div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-muted-foreground">{t('kpi.tokens')}</span>
              <span className="inline-flex h-7 w-7 items-center justify-center rounded-lg bg-primary/10 text-primary">
                <Sparkles className="h-3.5 w-3.5" />
              </span>
            </div>
            <div className="mt-2 text-3xl font-bold tracking-tight text-foreground tabular-nums">
              {formatCompactNumber(kpiStats.totalTokens, state.language, '0')}
            </div>
            <div className="mt-2 space-y-0.5 text-[11px] text-muted-foreground tabular-nums">
              <div>
                {t('overview.ioSummary', {
                  input: formatCompactNumber(kpiStats.inputTokens, state.language, '0'),
                  output: formatCompactNumber(kpiStats.outputTokens, state.language, '0'),
                })}
              </div>
              <div className="text-emerald-600 dark:text-emerald-400 font-medium">
                {t('overview.avgTokens', {
                  avg: formatCompactNumber(kpiStats.avgTokens, state.language, '0'),
                })}
              </div>
            </div>
          </div>
          <div className="mt-2">
            <MiniAreaSparkline values={kpiStats.tokenSeries} gradientId="sd-spark-tokens" />
          </div>
        </Card>
      </div>

      {/* Active & Queued Spotlight (streaming glow when running/waiting) */}
      {activeJobs.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <span className="h-2 w-2 rounded-full bg-primary animate-pulse" />
              <span>{t('overview.spotlightTitle')}</span>
              <span className="text-xs font-normal text-muted-foreground">({activeJobs.length})</span>
            </CardTitle>
          </CardHeader>
          <CardContent className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            {activeJobs.map((job) => (
              <BeamSurface
                key={job.job_id}
                beam={getJobBeamState(job.status)}
                enabled={state.beamEnabled}
                palette={state.beamPalette}
                speed={state.beamSpeed}
                className="rounded-xl"
              >
                <div
                  role="button"
                  tabIndex={0}
                  onClick={() => void store.selectJob(job.job_id)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      void store.selectJob(job.job_id);
                    }
                  }}
                  className="rounded-xl border border-border bg-card p-3.5 transition-colors hover:bg-accent/40 cursor-pointer space-y-2"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="truncate text-xs font-semibold text-foreground">{job.name}</div>
                      <div className="truncate font-mono text-[11px] text-muted-foreground">
                        {job.engine} · {job.model}
                      </div>
                    </div>
                    <StatusDotBadge status={job.status} label={formatStatusLabel(state.language, job.status)} pill />
                  </div>

                  {job.preview_lines && job.preview_lines.length > 0 && (
                    <pre className="m-0 line-clamp-2 overflow-hidden rounded-lg bg-secondary/70 px-2.5 py-1.5 font-mono text-[10px] leading-relaxed text-muted-foreground whitespace-pre-wrap">
                      {job.preview_lines.slice(-2).join('\n')}
                    </pre>
                  )}

                  <div className="flex items-center justify-between gap-2 pt-0.5 text-[11px] text-muted-foreground">
                    <span className="tabular-nums">
                      {t('job.attemptsUnit', { count: job.attempts_count })} ·{' '}
                      {formatDurationMs(job.duration_ms, state.language, t)}
                    </span>
                    <Button
                      variant="destructive"
                      size="sm"
                      disabled={state.actionInFlight !== null}
                      onClick={(e) => {
                        e.stopPropagation();
                        void store.runJobAction('cancel', job.job_id);
                      }}
                    >
                      <XCircle className="h-3 w-3" />
                      <span>{t('action.cancel')}</span>
                    </Button>
                  </div>
                </div>
              </BeamSurface>
            ))}
          </CardContent>
        </Card>
      )}

      {/* Powertools-style Dispatch Activity Heatmap */}
      <Card>
        <CardHeader className="pb-3">
          <CardTitle>{t('overview.heatmapTitle')}</CardTitle>
          <Tabs
            value={state.heatmapMetric}
            onValueChange={(val) => store.setHeatmapMetric(val as OverviewHeatmapMetric)}
          >
            <TabsList className="h-7 p-0.5">
              {(['jobs', 'tokens', 'duration'] as const).map((metric) => (
                <TabsTrigger key={metric} value={metric} className="px-2.5 py-0.5 text-[11px]">
                  {t(`overview.heatmap.${metric}`)}
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
        </CardHeader>
        <CardContent className="space-y-2">
          <div
            className="grid gap-1.5"
            style={{ gridTemplateColumns: `repeat(${HEATMAP_COLS}, minmax(0, 1fr))` }}
          >
            {Array.from({ length: HEATMAP_ROWS }, (_, rowIdx) =>
              Array.from({ length: HEATMAP_COLS }, (_, colIdx) => {
                // Column-major chronological flow like Powertools / GitHub contribution matrices
                const cellIndex = colIdx * HEATMAP_ROWS + rowIdx;
                const cell = heatmapData[cellIndex];
                if (!cell) return null;
                const levelClass =
                  cell.level === 0
                    ? 'bg-secondary/80'
                    : cell.level === 1
                      ? 'bg-primary/22'
                      : cell.level === 2
                        ? 'bg-primary/45'
                        : cell.level === 3
                          ? 'bg-primary/72'
                          : 'bg-primary';
                return (
                  <Tooltip key={cell.index}>
                    <TooltipTrigger asChild>
                      <span
                        tabIndex={0}
                        aria-label={`${cell.timeLabel}: ${formatHeatValue(cell.value)}`}
                        className={cn(
                          'aspect-square w-full min-h-2.5 rounded-[4px] transition-transform hover:scale-115 cursor-default',
                          levelClass,
                        )}
                      />
                    </TooltipTrigger>
                    <TooltipContent>
                      {t('overview.heatmapBucket', {
                        time: cell.timeLabel,
                        value: formatHeatValue(cell.value),
                      })}
                    </TooltipContent>
                  </Tooltip>
                );
              }),
            )}
          </div>
          <div className="flex items-center justify-between pt-1 text-[11px] text-muted-foreground tabular-nums">
            <span>{formatTimestamp(new Date(bounds.startMs).toISOString(), 'short')}</span>
            <span>
              {formatTimestamp(
                new Date(bounds.startMs + (bounds.endMs - bounds.startMs) / 2).toISOString(),
                'short',
              )}
            </span>
            <span>{formatTimestamp(new Date(bounds.endMs).toISOString(), 'short')}</span>
          </div>
        </CardContent>
      </Card>

      {/* Powertools-style Model & Channel Health Timeline */}
      <Card>
        <CardHeader className="pb-3">
          <CardTitle>{t('overview.timelineTitle')}</CardTitle>
          {timelineRows.length > 0 && (
            <span className="text-xs text-muted-foreground tabular-nums">
              {t('kpi.successRate')}{' '}
              <strong className="text-foreground">
                {kpiStats.succeeded + kpiStats.failed > 0
                  ? `${Math.round((kpiStats.succeeded / (kpiStats.succeeded + kpiStats.failed)) * 100)}%`
                  : '100%'}
              </strong>
            </span>
          )}
        </CardHeader>
        <CardContent>
          {timelineRows.length === 0 ? (
            <p className="py-4 text-center text-xs text-muted-foreground m-0">
              {t('overview.timelineEmpty')}
            </p>
          ) : (
            <div className="space-y-2.5">
              {timelineRows.map((row) => (
                <div
                  key={row.label}
                  className="grid grid-cols-1 items-center gap-2 sm:grid-cols-[minmax(160px,230px)_1fr_52px]"
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <span
                      title={row.label}
                      className="truncate font-mono text-xs text-foreground"
                    >
                      {row.label}
                    </span>
                    {row.breaker !== 'closed' && (
                      <BreakerBadge
                        state={row.breaker}
                        label={t(`breaker.${row.breaker}`)}
                        className="px-1.5 py-0 text-[10px]"
                      />
                    )}
                  </div>

                  <div
                    className="grid gap-1"
                    style={{ gridTemplateColumns: `repeat(${TIMELINE_SLOTS}, minmax(0, 1fr))` }}
                  >
                    {row.slots.map((slot, idx) => {
                      const blockClass =
                        slot.state === 'ok'
                          ? 'bg-emerald-500/85'
                          : slot.state === 'warn'
                            ? 'bg-amber-500/85'
                            : slot.state === 'fail'
                              ? 'bg-red-500/85'
                              : 'bg-secondary/85';
                      return (
                        <Tooltip key={idx}>
                          <TooltipTrigger asChild>
                            <span
                              className={cn(
                                'h-4 w-full rounded-[4px] transition-opacity hover:opacity-85',
                                blockClass,
                              )}
                            />
                          </TooltipTrigger>
                          <TooltipContent>
                            {slot.label} · {t('job.count', { count: slot.count })}
                          </TooltipContent>
                        </Tooltip>
                      );
                    })}
                  </div>

                  <span
                    className={cn(
                      'text-right text-xs font-medium tabular-nums',
                      row.rate >= 95
                        ? 'text-emerald-600 dark:text-emerald-400'
                        : row.rate >= 70
                          ? 'text-amber-600 dark:text-amber-400'
                          : 'text-red-600 dark:text-red-400',
                    )}
                  >
                    {row.rate}%
                  </span>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>
    </section>
  );
}
