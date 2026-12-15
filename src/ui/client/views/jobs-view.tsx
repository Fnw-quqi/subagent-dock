import * as React from 'react';
import {
  ChevronRight,
  FilterX,
  Inbox,
  Play,
  RotateCcw,
  Search,
  Trash2,
  XCircle,
} from 'lucide-react';
import type { ViewProps } from '../app.js';
import {
  Badge,
  BeamSurface,
  Button,
  Card,
  CopyCmdBox,
  PillSelect,
  SearchPillInput,
  StatusDotBadge,
  TierBadge,
} from '../components/ui/index.js';
import { formatStatusLabel } from '../i18n.js';
import {
  cn,
  formatCompactNumber,
  formatDurationMs,
  formatTimestamp,
  getJobBeamState,
} from '../lib/utils.js';
import {
  isJobTerminal,
  isWaitingRetryStatus,
  type EngineKind,
  type JobFilterStatus,
  type JobSummaryView,
} from '../types.js';

function shortEntityId(raw: string): string {
  const stripped = raw.replace(/^(?:job|batch|sess|session)[_-]/i, '');
  return stripped.length > 8 ? stripped.slice(0, 8) : stripped;
}

function matchesStatusFilter(job: JobSummaryView, filter: JobFilterStatus): boolean {
  if (filter === 'all') return true;
  if (filter === 'active') return !isJobTerminal(job.status);
  if (filter === 'waiting') return isWaitingRetryStatus(job.status);
  if (filter === 'succeeded') return job.status === 'succeeded';
  if (filter === 'failed') return job.status === 'failed';
  if (filter === 'cancelled') return job.status === 'cancelled';
  return true;
}

function matchesSearchQuery(job: JobSummaryView, normalizedQuery: string): boolean {
  if (!normalizedQuery) return true;
  const fields = [
    job.name,
    job.job_id,
    job.batch_id,
    job.session_id,
    job.engine,
    job.model,
    job.channel,
    job.provider,
    job.error_code,
  ];
  return fields.some((field) => typeof field === 'string' && field.toLowerCase().includes(normalizedQuery));
}

function renderTokenUsage(job: JobSummaryView, lang: ViewProps['state']['language'], unavailable: string): React.JSX.Element {
  const usage = job.usage;
  if (!usage) {
    return <span className="text-muted-foreground">{unavailable}</span>;
  }
  const hasIo = usage.input_tokens !== undefined || usage.output_tokens !== undefined;
  if (hasIo) {
    const inputText = formatCompactNumber(usage.input_tokens, lang, unavailable);
    const outputText = formatCompactNumber(usage.output_tokens, lang, unavailable);
    const totalText =
      usage.total_tokens !== undefined ? formatCompactNumber(usage.total_tokens, lang, unavailable) : null;
    return (
      <div className="tabular-nums">
        <div className="text-xs font-medium text-foreground whitespace-nowrap">
          {inputText} <span className="text-muted-foreground font-normal">/</span> {outputText}
        </div>
        {totalText && (
          <div className="text-[11px] text-muted-foreground whitespace-nowrap">Σ {totalText}</div>
        )}
      </div>
    );
  }
  if (usage.total_tokens !== undefined) {
    return (
      <span className="text-xs font-medium text-foreground tabular-nums whitespace-nowrap">
        {formatCompactNumber(usage.total_tokens, lang, unavailable)}
      </span>
    );
  }
  return <span className="text-muted-foreground">{unavailable}</span>;
}

export function JobsView({ state, store, t }: ViewProps): React.JSX.Element {
  const [cancelAllArmed, setCancelAllArmed] = React.useState(false);

  const snapshot = state.snapshot;
  const allJobs = snapshot?.jobs ?? [];
  const hasActiveJobs = React.useMemo(
    () => allJobs.some((job) => !isJobTerminal(job.status)),
    [allJobs],
  );

  React.useEffect(() => {
    if (!hasActiveJobs && cancelAllArmed) {
      setCancelAllArmed(false);
    }
  }, [hasActiveJobs, cancelAllArmed]);

  React.useEffect(() => {
    if (!cancelAllArmed) return;
    const timer = window.setTimeout(() => setCancelAllArmed(false), 5_000);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setCancelAllArmed(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [cancelAllArmed]);

  const channelOptions = React.useMemo(() => {
    const channels = new Set<string>();
    for (const ch of snapshot?.channels ?? []) {
      if (ch.channel) channels.add(ch.channel);
    }
    for (const job of allJobs) {
      if (job.channel) channels.add(job.channel);
    }
    if (state.channelFilter !== 'all' && state.channelFilter.trim()) {
      channels.add(state.channelFilter);
    }
    const sorted = [...channels].sort((a, b) => a.localeCompare(b));
    return [
      { value: 'all', label: t('filter.allChannels') },
      ...sorted.map((ch) => ({ value: ch, label: ch })),
    ];
  }, [snapshot?.channels, allJobs, state.channelFilter, t]);

  const batchOptions = React.useMemo(() => {
    const batches: string[] = [];
    const seen = new Set<string>();
    for (const job of allJobs) {
      if (job.batch_id && !seen.has(job.batch_id)) {
        seen.add(job.batch_id);
        batches.push(job.batch_id);
      }
    }
    if (state.batchFilter !== 'all' && state.batchFilter.trim() && !seen.has(state.batchFilter)) {
      batches.push(state.batchFilter);
    }
    return [
      { value: 'all', label: t('filter.allBatches') },
      ...batches.map((batchId) => ({
        value: batchId,
        label: t('job.batchShort', { id: shortEntityId(batchId) }),
      })),
    ];
  }, [allJobs, state.batchFilter, t]);

  const engineOptions = React.useMemo<ReadonlyArray<{ value: 'all' | EngineKind; label: string }>>(
    () => [
      { value: 'all', label: t('filter.allEngines') },
      { value: 'dsh', label: t('engine.dsh') },
      { value: 'codex', label: t('engine.codex') },
    ],
    [t],
  );

  const statusOptions = React.useMemo<ReadonlyArray<{ value: JobFilterStatus; label: string }>>(
    () => [
      { value: 'all', label: t('filter.allStatuses') },
      { value: 'active', label: t('filter.active') },
      { value: 'waiting', label: t('filter.waiting') },
      { value: 'succeeded', label: t('filter.succeeded') },
      { value: 'failed', label: t('filter.failed') },
      { value: 'cancelled', label: t('filter.cancelled') },
    ],
    [t],
  );

  const normalizedQuery = state.searchQuery.trim().toLowerCase();
  const hasAnyFilter =
    normalizedQuery.length > 0 ||
    state.engineFilter !== 'all' ||
    state.channelFilter !== 'all' ||
    state.batchFilter !== 'all' ||
    state.statusFilter !== 'all';

  const filteredJobs = React.useMemo(
    () =>
      allJobs.filter((job) => {
        if (state.engineFilter !== 'all' && job.engine !== state.engineFilter) return false;
        if (state.channelFilter !== 'all' && job.channel !== state.channelFilter) return false;
        if (state.batchFilter !== 'all' && job.batch_id !== state.batchFilter) return false;
        if (!matchesStatusFilter(job, state.statusFilter)) return false;
        return matchesSearchQuery(job, normalizedQuery);
      }),
    [allJobs, state.engineFilter, state.channelFilter, state.batchFilter, state.statusFilter, normalizedQuery],
  );

  const clearAllFilters = () => {
    store.setSearchQuery('');
    store.setEngineFilter('all');
    store.setChannelFilter('all');
    store.setBatchFilter('all');
    store.setStatusFilter('all');
  };

  const handleCancelAllClick = () => {
    if (!cancelAllArmed) {
      setCancelAllArmed(true);
      return;
    }
    setCancelAllArmed(false);
    void store.runJobAction('cancel_all');
  };

  const renderQuickActions = (job: JobSummaryView) => {
    const nonTerminal = !isJobTerminal(job.status);
    const canRetry = job.status === 'failed' || job.status === 'frozen_by_breaker';
    const cancelBusy = state.actionInFlight === `cancel:${job.job_id}`;
    const retryBusy = state.actionInFlight === `retry:${job.job_id}`;
    const anyBusy = state.actionInFlight !== null;

    return (
      <div
        className="inline-flex items-center justify-end gap-1.5"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => event.stopPropagation()}
      >
        {nonTerminal && (
          <Button
            variant="destructive"
            size="sm"
            disabled={anyBusy}
            onClick={() => void store.runJobAction('cancel', job.job_id)}
          >
            <XCircle className="h-3.5 w-3.5" />
            <span>{cancelBusy ? t('action.pending') : t('action.cancel')}</span>
          </Button>
        )}
        {canRetry && (
          <Button
            variant="outline"
            size="sm"
            disabled={anyBusy}
            onClick={() => void store.runJobAction('retry', job.job_id)}
          >
            {job.status === 'frozen_by_breaker' ? (
              <Play className="h-3.5 w-3.5" />
            ) : (
              <RotateCcw className="h-3.5 w-3.5" />
            )}
            <span>
              {retryBusy
                ? t('action.pending')
                : job.status === 'frozen_by_breaker'
                  ? t('action.resume')
                  : t('action.retry')}
            </span>
          </Button>
        )}
        <Button
          variant="ghost"
          size="iconSm"
          aria-label={t('job.details')}
          title={t('job.details')}
          onClick={() => void store.selectJob(job.job_id)}
        >
          <ChevronRight className="h-3.5 w-3.5" />
        </Button>
      </div>
    );
  };

  return (
    <div className="space-y-3.5">
      {/* Powertools-style pill filter bar */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <SearchPillInput
          icon={<Search className="h-3.5 w-3.5" />}
          aria-label={t('filter.search')}
          placeholder={t('monitor.search')}
          value={state.searchQuery}
          onChange={(event) => store.setSearchQuery(event.currentTarget.value)}
          containerClassName="min-w-[220px] flex-1 sm:max-w-xs"
        />

        <div className="flex flex-wrap items-center gap-2">
          <PillSelect
            value={state.engineFilter}
            onValueChange={(next) => store.setEngineFilter(next)}
            options={engineOptions}
            ariaLabel={t('filter.engine')}
          />
          <PillSelect
            value={state.channelFilter}
            onValueChange={(next) => store.setChannelFilter(next)}
            options={channelOptions}
            ariaLabel={t('filter.channel')}
            className="max-w-[190px]"
          />
          <PillSelect
            value={state.batchFilter}
            onValueChange={(next) => store.setBatchFilter(next)}
            options={batchOptions}
            ariaLabel={t('filter.batch')}
          />
          <PillSelect
            value={state.statusFilter}
            onValueChange={(next) => store.setStatusFilter(next)}
            options={statusOptions}
            ariaLabel={t('filter.status')}
          />

          {hasActiveJobs && (
            <Button
              variant={cancelAllArmed ? 'destructiveSolid' : 'destructive'}
              size="pill"
              disabled={state.actionInFlight !== null}
              onClick={handleCancelAllClick}
            >
              <Trash2 className="h-3.5 w-3.5" />
              <span>
                {state.actionInFlight === 'cancel_all:'
                  ? t('action.pending')
                  : cancelAllArmed
                    ? t('action.confirmCancelAll')
                    : t('action.cancelAll')}
              </span>
            </Button>
          )}
        </div>
      </div>

      {/* Subtle summary bar when jobs are loaded */}
      {snapshot && allJobs.length > 0 && (
        <div className="flex items-center justify-between gap-2 px-1 text-[11px] text-muted-foreground">
          <span className="tabular-nums">{t('job.count', { count: filteredJobs.length })}</span>
          {hasAnyFilter && (
            <button
              type="button"
              onClick={clearAllFilters}
              className="inline-flex items-center gap-1 text-[11px] font-medium text-primary hover:underline cursor-pointer"
            >
              <FilterX className="h-3 w-3" />
              <span>{t('monitor.clearFilters')}</span>
            </button>
          )}
        </div>
      )}

      {/* Loading / Empty / No-Matches / Data Views */}
      {!snapshot ? (
        <Card className="px-6 py-12 text-center">
          <p className="text-xs text-muted-foreground m-0">{t('common.loading')}</p>
        </Card>
      ) : allJobs.length === 0 ? (
        <Card className="mx-auto flex flex-col items-center justify-center gap-3 px-6 py-14 text-center">
          <span className="inline-flex h-11 w-11 items-center justify-center rounded-2xl bg-primary/10 text-primary border border-primary/15">
            <Inbox className="h-5 w-5" />
          </span>
          <div className="max-w-md space-y-1">
            <h2 className="text-sm font-semibold text-foreground m-0">{t('monitor.emptyTitle')}</h2>
            <p className="text-xs leading-relaxed text-muted-foreground m-0">{t('monitor.emptyHint')}</p>
          </div>
          <CopyCmdBox
            command="sadock_dispatch"
            copyLabel={t('common.copy')}
            copiedLabel={t('common.copied')}
            className="mt-1 max-w-xs"
          />
        </Card>
      ) : filteredJobs.length === 0 ? (
        <Card className="flex flex-col items-center justify-center gap-3 px-6 py-12 text-center">
          <span className="inline-flex h-10 w-10 items-center justify-center rounded-2xl bg-secondary text-muted-foreground">
            <FilterX className="h-4.5 w-4.5" />
          </span>
          <p className="text-xs font-medium text-foreground m-0">{t('monitor.noMatches')}</p>
          <Button variant="outline" size="pill" onClick={clearAllFilters}>
            {t('monitor.clearFilters')}
          </Button>
        </Card>
      ) : (
        <>
          {/* Wide Viewport Borderless-Vertical-Line High-Density Table */}
          <div className="sd-wide-only">
            <Card className="overflow-hidden">
              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-left">
                  <thead>
                    <tr className="border-b border-border/80 bg-secondary/35 text-[11px] font-medium text-muted-foreground">
                      <th className="px-4 py-2.5 font-medium whitespace-nowrap">{t('job.time')}</th>
                      <th className="px-3.5 py-2.5 font-medium">{t('job.name')}</th>
                      <th className="px-3.5 py-2.5 font-medium">{t('job.route')}</th>
                      <th className="px-3.5 py-2.5 font-medium whitespace-nowrap">{t('job.status')}</th>
                      <th className="px-3.5 py-2.5 font-medium whitespace-nowrap">{t('job.attemptsDuration')}</th>
                      <th className="px-3.5 py-2.5 font-medium whitespace-nowrap">{t('job.tokens')}</th>
                      <th className="px-4 py-2.5 text-right font-medium whitespace-nowrap">{t('job.actions')}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border/65">
                    {filteredJobs.map((job) => {
                      const selected = job.job_id === state.inspector.jobId;
                      const active = !isJobTerminal(job.status);
                      const timeText = formatTimestamp(
                        job.created_at ?? job.started_at,
                        'full',
                        t('common.unavailable'),
                      );
                      const tierTitle = `${t(`tier.${job.readonly_tier}`)} · ${t(`permission.${job.permission_mode}`)}`;

                      return (
                        <tr
                          key={job.job_id}
                          tabIndex={0}
                          aria-selected={selected}
                          onClick={() => void store.selectJob(job.job_id)}
                          onKeyDown={(event) => {
                            if (event.key === 'Enter' || event.key === ' ') {
                              event.preventDefault();
                              void store.selectJob(job.job_id);
                            }
                          }}
                          className={cn(
                            'cursor-pointer transition-colors hover:bg-accent/45 focus-visible:outline-none focus-visible:bg-accent/55',
                            selected && 'bg-primary/[0.06] hover:bg-primary/[0.09]',
                          )}
                        >
                          {/* 1. Time */}
                          <td className="px-4 py-3 align-top tabular-nums text-xs text-muted-foreground whitespace-nowrap">
                            {timeText}
                          </td>

                          {/* 2. Job / Batch + Live Preview */}
                          <td className="px-3.5 py-3 align-top min-w-[180px] max-w-[280px]">
                            <div className="flex items-center gap-1.5">
                              <span className="truncate text-xs font-semibold text-foreground">
                                {job.name}
                              </span>
                            </div>
                            <div className="mt-0.5 flex flex-wrap items-center gap-1.5 font-mono text-[11px] text-muted-foreground">
                              <span>{shortEntityId(job.job_id)}</span>
                              <span>·</span>
                              <span className="rounded bg-secondary/80 px-1.5 py-0 text-[10px]">
                                {t('job.batchShort', { id: shortEntityId(job.batch_id) })}
                              </span>
                            </div>
                            {active && job.preview_lines && job.preview_lines.length > 0 && (
                              <div className="mt-1.5 line-clamp-2 rounded-md border border-border/60 bg-secondary/45 px-2 py-1 font-mono text-[11px] leading-snug text-muted-foreground">
                                {job.preview_lines.slice(-2).join('\n')}
                              </div>
                            )}
                          </td>

                          {/* 3. Engine · Model / Channel */}
                          <td className="px-3.5 py-3 align-top max-w-[230px]">
                            <div className="flex items-center gap-1.5 min-w-0">
                              <Badge tone="neutral" className="px-1.5 py-0 text-[10px] font-semibold shrink-0">
                                {t(`engine.${job.engine}`)}
                              </Badge>
                              <span className="truncate font-mono text-xs text-foreground" title={job.model}>
                                {job.model}
                              </span>
                            </div>
                            <div
                              className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground"
                              title={job.channel}
                            >
                              {job.channel}
                            </div>
                          </td>

                          {/* 4. Status + Sandbox Tier */}
                          <td className="px-3.5 py-3 align-top">
                            <div className="flex flex-col items-start gap-1">
                              <StatusDotBadge
                                status={job.status}
                                label={formatStatusLabel(state.language, job.status)}
                              />
                              <div className="flex flex-wrap items-center gap-1">
                                <TierBadge
                                  tier={job.readonly_tier}
                                  mode={job.permission_mode}
                                  label={`T${job.readonly_tier}`}
                                  title={tierTitle}
                                />
                                {job.replayed_from_idempotency && (
                                  <Badge tone="primary" className="px-1.5 py-0 text-[10px]">
                                    {t('job.replayed')}
                                  </Badge>
                                )}
                              </div>
                            </div>
                          </td>

                          {/* 5. Attempts / Duration */}
                          <td className="px-3.5 py-3 align-top tabular-nums whitespace-nowrap">
                            <div className="text-xs font-medium text-foreground">
                              {t('job.attemptsUnit', { count: job.attempts_count })}
                            </div>
                            <div className="mt-0.5 text-[11px] text-muted-foreground">
                              {formatDurationMs(job.duration_ms, state.language, t)}
                            </div>
                          </td>

                          {/* 6. Input / Output Tokens */}
                          <td className="px-3.5 py-3 align-top">
                            {renderTokenUsage(job, state.language, t('common.unavailable'))}
                          </td>

                          {/* 7. Quick Actions */}
                          <td className="px-4 py-3 align-top text-right whitespace-nowrap">
                            {renderQuickActions(job)}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </Card>
          </div>

          {/* Narrow Sidebar (< 700px container) Adaptive Card Stream */}
          <div className="sd-narrow-only space-y-2.5">
            {filteredJobs.map((job) => {
              const selected = job.job_id === state.inspector.jobId;
              const active = !isJobTerminal(job.status);
              const tierTitle = `${t(`tier.${job.readonly_tier}`)} · ${t(`permission.${job.permission_mode}`)}`;

              return (
                <BeamSurface
                  key={job.job_id}
                  beam={getJobBeamState(job.status)}
                  enabled={state.beamEnabled}
                  palette={state.beamPalette}
                  speed={state.beamSpeed}
                  className="rounded-2xl"
                >
                  <Card
                    tabIndex={0}
                    role="button"
                    aria-pressed={selected}
                    onClick={() => void store.selectJob(job.job_id)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault();
                        void store.selectJob(job.job_id);
                      }
                    }}
                    className={cn(
                      'cursor-pointer p-3.5 space-y-2.5 transition-colors hover:bg-accent/35 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40',
                      selected && 'border-primary/50 bg-primary/[0.04]',
                    )}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-xs font-semibold text-foreground">{job.name}</div>
                        <div className="mt-0.5 flex flex-wrap items-center gap-1.5 font-mono text-[11px] text-muted-foreground">
                          <span>{shortEntityId(job.job_id)}</span>
                          <span>·</span>
                          <span>{t('job.batchShort', { id: shortEntityId(job.batch_id) })}</span>
                        </div>
                      </div>
                      <StatusDotBadge
                        status={job.status}
                        label={formatStatusLabel(state.language, job.status)}
                        pill
                      />
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                      <Badge tone="neutral" className="px-1.5 py-0 text-[10px] font-semibold">
                        {t(`engine.${job.engine}`)}
                      </Badge>
                      <span className="truncate font-mono text-foreground">{job.model}</span>
                      <span className="text-muted-foreground">·</span>
                      <span className="truncate font-mono text-muted-foreground">{job.channel}</span>
                      <TierBadge
                        tier={job.readonly_tier}
                        mode={job.permission_mode}
                        label={`T${job.readonly_tier}`}
                        title={tierTitle}
                      />
                      {job.replayed_from_idempotency && (
                        <Badge tone="primary" className="px-1.5 py-0 text-[10px]">
                          {t('job.replayed')}
                        </Badge>
                      )}
                    </div>

                    {active && job.preview_lines && job.preview_lines.length > 0 && (
                      <div className="line-clamp-2 rounded-lg border border-border/60 bg-secondary/50 px-2.5 py-1.5 font-mono text-[11px] leading-snug text-muted-foreground">
                        {job.preview_lines.slice(-2).join('\n')}
                      </div>
                    )}

                    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-2 text-[11px] text-muted-foreground tabular-nums">
                      <div className="flex flex-wrap items-center gap-2">
                        <span>
                          {formatTimestamp(job.created_at ?? job.started_at, 'short', t('common.unavailable'))}
                        </span>
                        <span>·</span>
                        <span>{t('job.attemptsUnit', { count: job.attempts_count })}</span>
                        <span>·</span>
                        <span>{formatDurationMs(job.duration_ms, state.language, t)}</span>
                        {job.usage && (
                          <>
                            <span>·</span>
                            <span>
                              {formatCompactNumber(
                                job.usage.total_tokens ??
                                  (job.usage.input_tokens ?? 0) + (job.usage.output_tokens ?? 0),
                                state.language,
                                t('common.unavailable'),
                              )}{' '}
                              tok
                            </span>
                          </>
                        )}
                      </div>
                      {renderQuickActions(job)}
                    </div>
                  </Card>
                </BeamSurface>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
}
