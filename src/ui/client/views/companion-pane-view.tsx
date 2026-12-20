import * as React from 'react';
import {
  ChevronDown,
  ChevronRight,
  FileText,
  RotateCcw,
  XCircle,
} from 'lucide-react';
import type { ViewProps } from '../app.js';
import {
  Badge,
  BeamSurface,
  BreakerBadge,
  Button,
  Card,
  CardHeader,
  CardTitle,
  SlotDotProgress,
  StatusDotBadge,
} from '../components/ui/index.js';
import { formatStatusLabel } from '../i18n.js';
import {
  cn,
  extractChannelBreaker,
  formatDurationMs,
  getJobBeamState,
} from '../lib/utils.js';
import { isJobTerminal, type ChannelHealthView, type JobSummaryView } from '../types.js';
import { ThreadTranscript } from './thread-transcript.js';

export interface CompanionPaneViewProps extends ViewProps {
  readonly onOpenInspector?: () => void;
}

function mergeChannels(state: ViewProps['state']): ChannelHealthView[] {
  const channels = new Map<string, ChannelHealthView>();
  for (const channel of state.snapshot?.channels ?? []) channels.set(channel.channel, channel);
  const globalMax = state.configDraft?.global_max_concurrent ?? state.snapshot?.slots.max ?? 12;
  for (const [channel, rule] of Object.entries(state.configDraft?.channels ?? {})) {
    if (channels.has(channel)) continue;
    channels.set(channel, {
      channel,
      state: 'closed',
      active: 0,
      queued: 0,
      max_concurrent: rule.max_concurrent ?? globalMax,
      recent_hard_errors: 0,
    });
  }
  return [...channels.values()].sort((a, b) => {
    const aScore = a.active + a.queued;
    const bScore = b.active + b.queued;
    return bScore - aScore || a.channel.localeCompare(b.channel);
  });
}

function JobThreadCard({
  job,
  state,
  store,
  t,
}: {
  readonly job: JobSummaryView;
  readonly state: ViewProps['state'];
  readonly store: ViewProps['store'];
  readonly t: ViewProps['t'];
}): React.JSX.Element {
  const selected = state.inspector.jobId === job.job_id;
  const active = !isJobTerminal(job.status);
  const canRetry = job.status === 'failed' || job.status === 'frozen_by_breaker';
  const beam = getJobBeamState(job.status);
  const preview = job.preview_lines?.slice(-2) ?? [];
  return (
    <BeamSurface
      beam={beam}
      enabled={state.beamEnabled}
      palette={state.beamPalette}
      speed={state.beamSpeed}
      className={cn('rounded-xl', selected && 'ring-1 ring-primary/25')}
    >
      <div
        role="button"
        tabIndex={0}
        className="cursor-pointer rounded-xl border border-border bg-card/95 px-3 py-2.5 transition-colors hover:bg-accent/45 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
        onClick={() => void store.selectJob(selected ? null : job.job_id)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            void store.selectJob(selected ? null : job.job_id);
          }
        }}
      >
        <div className="flex min-w-0 items-start justify-between gap-2">
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 items-center gap-1.5">
              {selected ? <ChevronDown className="h-3.5 w-3.5 shrink-0 text-primary" /> : <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />}
              <span className="truncate text-xs font-semibold text-foreground">{job.name}</span>
            </div>
            <div className="mt-1 flex min-w-0 flex-wrap items-center gap-1.5 text-[10px] text-muted-foreground">
              <span>{job.engine}</span>
              <span>·</span>
              <code className="max-w-[11rem] truncate font-mono text-foreground">{job.model}</code>
              <span>·</span>
              <span>{formatDurationMs(job.duration_ms, state.language, t)}</span>
            </div>
          </div>
          <StatusDotBadge status={job.status} label={formatStatusLabel(state.language, job.status)} pill />
        </div>

        {preview.length > 0 ? (
          <pre className="m-0 mt-2 max-h-9 overflow-hidden whitespace-pre-wrap break-words font-mono text-[10px] leading-4 text-muted-foreground">{preview.join('\n')}</pre>
        ) : (
          <p className="m-0 mt-2 text-[10px] text-muted-foreground">{active ? t('common.loading') : t('transcript.noAnswer')}</p>
        )}

        <div className="mt-2 flex items-center justify-end gap-1.5" onClick={(event) => event.stopPropagation()} onKeyDown={(event) => event.stopPropagation()}>
          {active && (
            <Button variant="destructive" size="sm" className="h-6 px-2 text-[10px]" disabled={state.actionInFlight !== null} onClick={() => void store.runJobAction('cancel', job.job_id)}>
              <XCircle className="h-3 w-3" />
              <span>{t('action.cancel')}</span>
            </Button>
          )}
          {canRetry && (
            <Button variant="outline" size="sm" className="h-6 px-2 text-[10px]" disabled={state.actionInFlight !== null} onClick={() => void store.runJobAction('retry', job.job_id)}>
              <RotateCcw className="h-3 w-3" />
              <span>{t('action.retry')}</span>
            </Button>
          )}
        </div>
      </div>
    </BeamSurface>
  );
}

export function CompanionPaneView({ state, store, t, onOpenInspector }: CompanionPaneViewProps): React.JSX.Element {
  const snapshot = state.snapshot;
  const channels = mergeChannels(state);
  const jobs = React.useMemo(
    () => [...(snapshot?.jobs ?? [])].sort((a, b) => {
      const activeDiff = Number(isJobTerminal(a.status)) - Number(isJobTerminal(b.status));
      if (activeDiff !== 0) return activeDiff;
      const aTime = Date.parse(a.created_at ?? '') || 0;
      const bTime = Date.parse(b.created_at ?? '') || 0;
      return bTime - aTime;
    }),
    [snapshot?.jobs],
  );
  const selectedJobId = state.inspector.jobId;
  const selectedJob = selectedJobId ? jobs.find((job) => job.job_id === selectedJobId) ?? null : null;
  const active = snapshot?.slots.active ?? 0;
  const queued = snapshot?.slots.queued ?? 0;
  const max = snapshot?.slots.max ?? state.configDraft?.global_max_concurrent ?? 12;

  return (
    <section className="sd-companion-pane space-y-3">
      <Card className="overflow-hidden">
        <CardHeader className="px-4 pb-2 pt-3">
          <div className="min-w-0">
            <CardTitle>{t('companion.capacity')}</CardTitle>
            <p className="m-0 mt-0.5 text-[10px] text-muted-foreground">{t('companion.queued', { count: queued })}</p>
          </div>
          <div className="text-right">
            <div className="text-sm font-semibold tabular-nums text-foreground">{active} / {max}</div>
            <SlotDotProgress active={active} queued={queued} max={max} label={t('companion.capacity')} />
          </div>
        </CardHeader>
        <div className="space-y-2 border-t border-border/70 px-4 py-3">
          <div className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">{t('companion.channels')}</div>
          {channels.length === 0 ? (
            <p className="m-0 text-[11px] text-muted-foreground">{t('companion.noChannels')}</p>
          ) : (
            channels.slice(0, 6).map((channel) => {
              const breaker = extractChannelBreaker(channel);
              const used = Math.min(channel.active, channel.max_concurrent);
              return (
                <div key={channel.channel} className="flex items-center gap-2">
                  <code className="min-w-0 w-24 truncate text-[10px] text-foreground">{channel.channel}</code>
                  <div className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-secondary">
                    <div className={cn('h-full rounded-full', breaker === 'open' ? 'bg-red-500' : breaker === 'half_open' ? 'bg-amber-500' : 'bg-primary')} style={{ width: `${Math.min(100, (used / Math.max(1, channel.max_concurrent)) * 100)}%` }} />
                  </div>
                  <span className="shrink-0 text-[10px] tabular-nums text-muted-foreground">{used}/{channel.max_concurrent}</span>
                  <BreakerBadge state={breaker} label={t(`companion.${breaker === 'closed' ? 'normal' : breaker === 'half_open' ? 'halfOpen' : 'open'}`)} className="px-1.5 py-0 text-[10px]" />
                  {breaker !== 'closed' && (
                    <Button variant="ghost" size="sm" className="h-6 px-1.5 text-[10px]" disabled={state.actionInFlight !== null} onClick={() => void store.runJobAction('reset_breaker', channel.channel)}>
                      {t('companion.reset')}
                    </Button>
                  )}
                </div>
              );
            })
          )}
        </div>
      </Card>

      <Card className="overflow-hidden">
        <CardHeader className="px-4 pb-2 pt-3">
          <CardTitle>{t('companion.threads')}</CardTitle>
          <Badge tone="neutral" className="px-2 py-0 text-[10px]">{jobs.length}</Badge>
        </CardHeader>
        <div className="space-y-2 border-t border-border/70 px-3 py-3">
          {jobs.length === 0 ? (
            <p className="m-0 px-1 text-xs text-muted-foreground">{t('companion.noThreads')}</p>
          ) : (
            jobs.slice(0, 8).map((job) => <JobThreadCard key={job.job_id} job={job} state={state} store={store} t={t} />)
          )}
        </div>
      </Card>

      {selectedJobId && (
        <Card className="overflow-hidden">
          <CardHeader className="items-start px-4 pb-2 pt-3">
            <div className="min-w-0">
              <CardTitle className="truncate">{selectedJob?.name ?? selectedJobId}</CardTitle>
              <p className="m-0 mt-0.5 text-[10px] text-muted-foreground">{t('transcript.reply')}</p>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              <Button variant="outline" size="sm" className="h-7 px-2" onClick={() => { store.setInspectorTab('logs'); onOpenInspector?.(); }}>
                <FileText className="h-3.5 w-3.5" />
                <span>{t('companion.openLogs')}</span>
              </Button>
              <Button variant="ghost" size="iconSm" aria-label={t('companion.collapse')} title={t('companion.collapse')} onClick={() => void store.selectJob(null)}>
                <ChevronDown className="h-3.5 w-3.5" />
              </Button>
            </div>
          </CardHeader>
          <div className="border-t border-border/70 px-3 py-3">
            <ThreadTranscript state={state} store={store} t={t} job={selectedJob} compact />
          </div>
        </Card>
      )}
    </section>
  );
}
