/** @jsxRuntime classic */
/** @jsx h */
import { h, type JSX } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import {
  formatRuntimeMessage,
  formatStatusLabel,
  t as i18nTranslate,
} from './i18n.js';
import { InspectorDrawer } from './inspector-drawer.js';
import {
  BeamSurface,
  BreakerBadge,
  KpiCard,
  SlotDotProgress,
  StatusBadge,
  TierBadge,
} from './primitives.js';
import {
  isJobTerminal,
  isWaitingRetryStatus,
  type AppSnapshot,
  type BreakerState,
  type ChannelHealthView,
  type DashboardState,
  type IDashboardStore,
  type JobFilterStatus,
  type JobSummaryView,
  type ReadonlyTier,
  type TranslateFn,
} from './types.js';

export { InspectorDrawer };

interface ViewProps {
  state: DashboardState;
  store: IDashboardStore;
  t: TranslateFn;
}

interface JobProps extends ViewProps {
  job: JobSummaryView;
}

function viewTranslator({ state, t }: ViewProps): TranslateFn {
  return (key, params) => {
    const result = t(key, params);
    return result && result !== key ? result : i18nTranslate(state.language, key, params);
  };
}

function JobRoute({ job, t }: JobProps): JSX.Element {
  const engineLabel = t(`engine.${job.engine}`);
  return (
    <div class="sd-job-route">
      <span title={t('job.engine')}>{engineLabel !== `engine.${job.engine}` ? engineLabel : job.engine}</span>
      <span title={t('job.channel')}>{job.channel}</span>
      <span title={t('job.model')}>{job.model}</span>
    </div>
  );
}

function JobBadges({ job, state, t }: JobProps): JSX.Element {
  const view: JobSummaryView & {
    readonly_tier?: ReadonlyTier | null | undefined;
    tier?: ReadonlyTier | null | undefined;
  } = job;
  const tier = view.readonly_tier ?? view.tier;
  const tierLabel = tier != null ? t(`tier.${tier}`) : '';
  const modeLabel = job.permission_mode ? t(`permission.${job.permission_mode}`) : '';
  return (
    <div class="sd-job-badges">
      <StatusBadge status={job.status} label={formatStatusLabel(state.language, job.status)} />
      {tier != null && (
        <TierBadge
          tier={tier}
          mode={job.permission_mode}
          label={tierLabel}
          title={modeLabel ? `${tierLabel} · ${modeLabel}` : tierLabel}
        />
      )}
      {job.replayed_from_idempotency && (
        <span class="sd-badge" data-tone="default">{t('job.replayed')}</span>
      )}
    </div>
  );
}

function JobActions({ job, state, store, t }: JobProps): JSX.Element | null {
  const cancellable = !isJobTerminal(job.status);
  const retryable = job.status === 'failed' || job.status === 'frozen_by_breaker';
  if (!cancellable && !retryable) return null;
  const busy = state.actionInFlight !== null;
  return (
    <div class="sd-job-actions">
      {cancellable && (
        <button type="button" class="sd-btn sd-btn-danger" disabled={busy}
          onClick={() => void store.runJobAction('cancel', job.job_id)}>
          {t('action.cancel')}
        </button>
      )}
      {retryable && (
        <button type="button" class="sd-btn" disabled={busy}
          onClick={() => void store.runJobAction('retry', job.job_id)}>
          {job.status === 'failed' ? t('action.retry') : t('action.resume')}
        </button>
      )}
    </div>
  );
}

const breakers: readonly BreakerState[] = ['closed', 'half_open', 'open'];
const totalStatuses = ['running', 'succeeded', 'failed', 'cancelled'] as const;

function channelBreaker(channel: ChannelHealthView): BreakerState | null {
  const breaker = 'breaker_state' in channel ? channel.breaker_state
    : 'breaker' in channel ? channel.breaker : 'state' in channel ? channel.state : null;
  const value = breaker && typeof breaker === 'object' && 'state' in breaker ? breaker.state : breaker;
  return value === 'closed' || value === 'half_open' || value === 'open' ? value : null;
}

function MonitorKpis({ snapshot, state, store, t }: ViewProps & { snapshot: AppSnapshot }): JSX.Element {
  const { slots, channels, totals, tokens } = snapshot;
  const lang = state.language;
  const numbers = new Intl.NumberFormat(lang, { useGrouping: true });
  const count = (n: number | null | undefined) => n == null ? t('common.unavailable') : numbers.format(n);
  const card = (title: string, value: string) => ({ title, value });
  const badge = (breaker: BreakerState) => ({ state: breaker, label: t(`breaker.${breaker}`) });
  const health = channels.map((ch) => ({ channel: ch.channel, breaker: channelBreaker(ch) }));
  return (
    <div class="sd-kpi-grid">
      <KpiCard {...card(t('kpi.slots'), `${count(slots.active)} / ${count(slots.max)}`)}>
        <SlotDotProgress
          active={slots.active}
          queued={slots.queued}
          max={slots.max}
          label={t('kpi.slots')}
          valueText={t('kpi.slotProgress', {
            active: count(slots.active),
            max: count(slots.max),
            queued: count(slots.queued),
          })}
        />
        <span>{t('kpi.queued')} <strong>{count(slots.queued)}</strong></span>
      </KpiCard>
      <KpiCard {...card(t('kpi.channels'), count(channels.length))}>
        <div class="sd-kpi-counts">
          {breakers.map((breaker) => (
            <span key={breaker}>
              <BreakerBadge {...badge(breaker)} />
              <strong>{count(health.filter((ch) => ch.breaker === breaker).length)}</strong>
            </span>
          ))}
        </div>
        {health.map((ch) => (ch.breaker === 'open' || ch.breaker === 'half_open') && (
          <div class="sd-breaker-reset" key={ch.channel}>
            <code>{ch.channel}</code>
            <BreakerBadge {...badge(ch.breaker)} />
            <button type="button" class="sd-btn" disabled={state.actionInFlight !== null}
              onClick={() => void store.runJobAction('reset_breaker', ch.channel)}>
              {t('action.reset')}
            </button>
          </div>
        ))}
      </KpiCard>
      <KpiCard {...card(t('kpi.jobs'), count(totals.total_jobs))}>
        <div class="sd-kpi-counts">
          {totalStatuses.map((status) => (
            <span key={status}>{formatStatusLabel(lang, status)} <strong>{count(totals[status])}</strong></span>
          ))}
        </div>
        <span>{t('kpi.tokens')} <strong>{count(tokens.total_tokens)}</strong></span>
      </KpiCard>
    </div>
  );
}

const statusFilters: readonly JobFilterStatus[] = ['all', 'active', 'waiting', 'succeeded', 'failed', 'cancelled'];
const engineFilters: readonly DashboardState['engineFilter'][] = ['all', 'dsh', 'codex'];

function filterJobs(state: DashboardState): JobSummaryView[] {
  const query = state.searchQuery.trim().toLowerCase();
  return (state.snapshot?.jobs ?? []).filter((job) => {
    if (state.engineFilter !== 'all' && state.engineFilter !== job.engine) return false;
    if (query && ![job.name, job.job_id, job.model, job.channel].some(
      (value) => value?.toLowerCase().includes(query),
    )) return false;
    switch (state.statusFilter) {
      case 'all': return true;
      case 'active': return !isJobTerminal(job.status);
      case 'waiting': return isWaitingRetryStatus(job.status);
      default: return job.status === state.statusFilter;
    }
  });
}

function CancelAll({ state, store, t }: ViewProps): JSX.Element {
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (!armed) return;
    const timer = setTimeout(() => setArmed(false), 5_000);
    return () => clearTimeout(timer);
  }, [armed]);
  return (
    <button type="button" class="sd-btn sd-btn-danger" disabled={state.actionInFlight !== null}
      aria-pressed={armed} onBlur={() => setArmed(false)}
      onKeyDown={(event) => { if (event.key === 'Escape') setArmed(false); }}
      onClick={() => {
        if (!armed) {
          setArmed(true);
          return;
        }
        setArmed(false);
        void store.runJobAction('cancel_all');
      }}>
      {armed ? t('action.confirmCancelAll') : t('action.cancelAll')}
    </button>
  );
}

function MonitorToolbar(props: ViewProps): JSX.Element {
  const { state, store, t } = props;
  // Confirmation covers all unfinished jobs, not just the visible search results.
  const targets = (state.snapshot?.jobs ?? []).filter((job) => !isJobTerminal(job.status))
    .map((job) => job.job_id).sort();
  return (
    <div class="sd-toolbar">
      <input type="search" aria-label={t('monitor.search')} placeholder={t('monitor.search')}
        value={state.searchQuery} onInput={(event) => store.setSearchQuery(event.currentTarget.value)} />
      <select aria-label={t('filter.status')} value={state.statusFilter} onChange={({ currentTarget }) => {
        const filter = statusFilters.find((value) => value === currentTarget.value);
        if (filter) store.setStatusFilter(filter);
      }}>
        {statusFilters.map((filter) => (
          <option key={filter} value={filter}>
            {filter === 'all' ? t('filter.allStatuses') : filter === 'active' ? t('filter.active')
              : filter === 'waiting' ? t('filter.waiting') : formatStatusLabel(state.language, filter)}
          </option>
        ))}
      </select>
      <select aria-label={t('filter.engine')} value={state.engineFilter} onChange={({ currentTarget }) => {
        const engine = engineFilters.find((value) => value === currentTarget.value);
        if (engine) store.setEngineFilter(engine);
      }}>
        {engineFilters.map((engine) => (
          <option key={engine} value={engine}>
            {engine === 'all' ? t('filter.allEngines') : t(`engine.${engine}`)}
          </option>
        ))}
      </select>
      <button type="button" class="sd-btn" onClick={() => void store.refreshSnapshotNow()}>
        {t('action.refresh')}
      </button>
      {targets.length > 0 && <CancelAll key={JSON.stringify(targets)} {...props} />}
    </div>
  );
}

function durationLabel(ms: number | null | undefined, lang: DashboardState['language'], t: TranslateFn): string {
  if (ms == null || !Number.isFinite(ms)) return t('common.unavailable');
  if (ms < 1_000) return `${Math.max(0, ms)} ${t('time.ms')}`;
  if (ms < 60_000) return `${Math.floor(ms / 100) / 10} ${t('time.seconds')}`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.floor(ms / 1_000) % 60;
  return lang.startsWith('zh')
    ? `${minutes} ${t('time.minutes')} ${seconds} ${t('time.seconds')}`
    : `${minutes}${t('time.minutes')} ${seconds}${t('time.seconds')}`;
}

function JobTitle({ job, state, store }: JobProps): JSX.Element {
  return (
    <button type="button" class="sd-job-title" aria-expanded={state.inspector.jobId === job.job_id}
      onClick={() => void store.selectJob(job.job_id)}>
      {job.name && <strong>{job.name}</strong>}
      <code>{job.job_id}</code>
    </button>
  );
}

function JobPreview({ job }: { job: JobSummaryView }): JSX.Element | null {
  if (isJobTerminal(job.status) || !job.preview_lines?.length) return null;
  return <pre class="sd-preview-lines">{job.preview_lines.slice(-3).join('\n')}</pre>;
}

function JobList(props: ViewProps): JSX.Element {
  const { state, store, t } = props;
  if (!state.snapshot) {
    return (
      <p role="status">
        {state.lastError ? formatRuntimeMessage(state.language, state.lastError) : t('common.loading')}
      </p>
    );
  }
  if (!state.snapshot.jobs.length) {
    return (
      <div class="sd-empty" role="status">
        <h2>{t('monitor.emptyTitle')}</h2>
        <p>{t('monitor.emptyHint')}</p>
      </div>
    );
  }
  const jobs = filterJobs(state);
  if (!jobs.length) {
    return (
      <div class="sd-empty" role="status">
        <p>{t('monitor.noMatches')}</p>
        <button type="button" class="sd-btn" onClick={() => {
          store.setSearchQuery('');
          store.setStatusFilter('all');
          store.setEngineFilter('all');
        }}>{t('monitor.clearFilters')}</button>
      </div>
    );
  }
  return (
    <div class="sd-job-list">
      <table class="sd-table" aria-label={t('job.title')}>
        <thead>
          <tr>
            <th scope="col">{t('job.name')}</th>
            <th scope="col">{t('job.status')}</th>
            <th scope="col">{t('job.attempts')}</th>
            <th scope="col">{t('job.duration')}</th>
            <th scope="col">{t('job.actions')}</th>
          </tr>
        </thead>
        <tbody>
          {jobs.map((job) => (
            <tr key={job.job_id} data-selected={job.job_id === state.inspector.jobId}>
              <td>
                <JobTitle {...props} job={job} />
                <JobRoute {...props} job={job} />
                <JobPreview job={job} />
              </td>
              <td><JobBadges {...props} job={job} /></td>
              <td>{job.attempts_count}</td>
              <td>{durationLabel(job.duration_ms, state.language, t)}</td>
              <td><JobActions {...props} job={job} /></td>
            </tr>
          ))}
        </tbody>
      </table>
      <div class="sd-card-list">
        {jobs.map((job) => (
          <BeamSurface key={job.job_id}
            beam={job.status === 'running' ? 'running' : isWaitingRetryStatus(job.status) ? 'waiting' : 'none'}>
            <article class="sd-job-card" data-selected={job.job_id === state.inspector.jobId}>
              <JobTitle {...props} job={job} />
              <JobBadges {...props} job={job} />
              <JobRoute {...props} job={job} />
              <JobPreview job={job} />
              <div class="sd-job-stats">
                <span>{t('job.attempts')} <strong>{job.attempts_count}</strong></span>
                <span>{t('job.duration')} <strong>{durationLabel(job.duration_ms, state.language, t)}</strong></span>
              </div>
              <JobActions {...props} job={job} />
            </article>
          </BeamSurface>
        ))}
      </div>
    </div>
  );
}

export function MonitorView(props: ViewProps): JSX.Element {
  const { snapshot } = props.state;
  const t = viewTranslator(props);
  return (
    <section class="sd-monitor">
      {snapshot && <MonitorKpis {...props} snapshot={snapshot} t={t} />}
      <MonitorToolbar {...props} t={t} />
      <div class="sd-monitor-workspace">
        <JobList {...props} t={t} />
        <InspectorDrawer {...props} />
      </div>
    </section>
  );
}
