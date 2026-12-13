/** @jsxRuntime classic */
/** @jsx h */
import { h, type JSX } from 'preact';
import { useEffect, useRef } from 'preact/hooks';
import {
  formatErrorExplanation,
  formatRuntimeMessage,
  formatStatusLabel,
  t as i18nTranslate,
} from './i18n.js';
import { AttemptTrail, StatusBadge, TierBadge } from './primitives.js';
import {
  isJobTerminal,
  type DashboardState,
  type IDashboardStore,
  type JobLogEntry,
  type JobSummaryView,
  type ReadonlyTier,
  type TranslateFn,
} from './types.js';

interface DrawerProps {
  state: DashboardState;
  store: IDashboardStore;
  t: TranslateFn;
}

interface DrawerJobProps extends DrawerProps {
  job: JobSummaryView;
}

function translator({ state, t }: DrawerProps): TranslateFn {
  return (key, params) => {
    const value = t(key, params);
    return value && value !== key ? value : i18nTranslate(state.language, key, params);
  };
}

function JobRoute({ job, t }: DrawerJobProps): JSX.Element {
  const engineLabel = t(`engine.${job.engine}`);
  return (
    <div class="sd-job-route">
      <span title={t('job.engine')}>{engineLabel !== `engine.${job.engine}` ? engineLabel : job.engine}</span>
      <span title={t('job.channel')}>{job.channel}</span>
      <span title={t('job.model')}>{job.model}</span>
    </div>
  );
}

function JobBadges({ job, state, t }: DrawerJobProps): JSX.Element {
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

function JobActions({ job, state, store, t }: DrawerJobProps): JSX.Element | null {
  const cancellable = !isJobTerminal(job.status);
  const retryable = job.status === 'failed' || job.status === 'frozen_by_breaker';
  if (!cancellable && !retryable) return null;
  const disabled = state.actionInFlight !== null;
  return (
    <div class="sd-job-actions">
      {cancellable && (
        <button type="button" class="sd-btn sd-btn-danger" disabled={disabled}
          onClick={() => void store.runJobAction('cancel', job.job_id)}>{t('action.cancel')}</button>
      )}
      {retryable && (
        <button type="button" class="sd-btn" disabled={disabled}
          onClick={() => void store.runJobAction('retry', job.job_id)}>
          {job.status === 'failed' ? t('action.retry') : t('action.resume')}
        </button>
      )}
    </div>
  );
}

function LogLine({ entry, t }: { entry: JobLogEntry; t: TranslateFn }): JSX.Element {
  const stream = entry.stream === 'stdout' || entry.stream === 'stderr' ? entry.stream : 'event';
  return (
    <div class={`sd-log-line sd-log-${stream}`} data-stream={stream}>
      <span class="sd-log-tag">{t(`log.${stream}`)}</span>
      <code>{entry.text}</code>
    </div>
  );
}

function LogStream({ state, store, t }: DrawerProps & { t: TranslateFn }): JSX.Element {
  const { inspector } = state;
  const viewport = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  useEffect(() => {
    const node = viewport.current;
    if (node && following.current) node.scrollTop = node.scrollHeight;
  }, [inspector.entries]);
  return (
    <section aria-busy={inspector.loading}>
      <h3>{t('inspector.logs')}</h3>
      {inspector.error && <p role="alert">{formatRuntimeMessage(state.language, inspector.error)}</p>}
      <div class="sd-log-stream" ref={viewport} role="log" aria-label={t('inspector.logs')}
        tabIndex={0} onScroll={({ currentTarget: node }) => {
          following.current = node.scrollHeight - node.scrollTop - node.clientHeight <= 8;
        }}>
        {inspector.entries.map((entry, index) => <LogLine key={index} entry={entry} t={t} />)}
        {!inspector.entries.length && !inspector.error && (
          <p class="sd-muted">{inspector.loading ? t('common.loading') : t('inspector.noLogs')}</p>
        )}
      </div>
      {inspector.hasMore && (
        <button type="button" class="sd-btn" disabled={inspector.loading}
          onClick={() => void store.loadMoreJobLogs()}>
          {inspector.loading ? t('common.loading') : t('inspector.loadMore')}
        </button>
      )}
    </section>
  );
}

export function InspectorDrawer(props: {
  state: DashboardState;
  store: IDashboardStore;
  t: TranslateFn;
}): JSX.Element | null {
  const { state, store } = props;
  const { jobId, modifiedFiles, loading } = state.inspector;
  if (!jobId) return null;
  const t = translator(props);
  const job = state.snapshot?.jobs.find((item) => item.job_id === jobId);
  const close = () => void store.selectJob(null);
  return (
    <aside key={jobId} id="sd-inspector" class="sd-inspector sd-drawer" aria-label={t('inspector.title')}
      onKeyDown={(event) => { if (event.key === 'Escape') close(); }}>
      <header>
        <div class="sd-inspector-controls">
          <button type="button" class="sd-btn" disabled={loading}
            onClick={() => void store.refreshInspectorLogs()}>{t('inspector.refreshLogs')}</button>
          <button type="button" class="sd-btn" aria-label={t('inspector.close')} onClick={close}>{t('action.close')}</button>
        </div>
        <h2>{job?.name || t('inspector.title')}</h2>
        <code>{jobId}</code>
        {job && (
          <div class="sd-inspector-meta">
            <JobRoute {...props} job={job} t={t} />
            <JobBadges {...props} job={job} t={t} />
            <JobActions {...props} job={job} t={t} />
          </div>
        )}
      </header>
      {job && (job.error_code || job.error_message) && (
        <section class="sd-job-error">
          <h3>{t('inspector.error')}</h3>
          {job.error_code && (
            <div>
              <code>{job.error_code}</code>
              <p>{formatErrorExplanation(state.language, job.error_code)}</p>
            </div>
          )}
          {job.error_message && <pre>{job.error_message}</pre>}
        </section>
      )}
      {job?.final_answer && (
        <section class="sd-final-answer">
          <h3>{t('inspector.finalAnswer')}</h3>
          <pre>{job.final_answer}</pre>
        </section>
      )}
      <section>
        <h3>{t('inspector.attempts')}</h3>
        <AttemptTrail attempts={state.inspector.attempts} lang={state.language} t={t} />
      </section>
      <section>
        <h3>{t('inspector.modifiedFiles')}</h3>
        {modifiedFiles.length ? (
          <ul class="sd-modified-files">
            {modifiedFiles.map((path) => <li key={path}><code>{path}</code></li>)}
          </ul>
        ) : <p class="sd-muted">{loading ? t('common.loading') : t('inspector.noFiles')}</p>}
      </section>
      <LogStream state={state} store={store} t={t} />
    </aside>
  );
}
