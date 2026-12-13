import type { ComponentChildren, HTMLAttributes, JSX } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { t as i18nTranslate } from './i18n.js';
import { ALL_JOB_STATUSES, isWaitingRetryStatus } from './types.js';
import type {
  BreakerState,
  JobAttemptRecord,
  JobStatus,
  PermissionMode,
  ReadonlyTier,
  SideEffectEvidence,
  TranslateFn,
  UiLanguage,
} from './types.js';

function activeDocLanguage(): UiLanguage {
  if (typeof document !== 'undefined' && document.documentElement.lang.toLowerCase().startsWith('en')) {
    return 'en';
  }
  return 'zh-CN';
}

function tr(
  t: TranslateFn,
  lang: UiLanguage,
  key: string,
  params?: Readonly<Record<string, string | number>>,
): string {
  const value = t(key, params);
  if (value && value !== key) return value;
  return i18nTranslate(lang, key, params);
}

export function BeamSurface(props: {
  beam?: 'none' | 'running' | 'waiting';
  className?: string;
  selected?: boolean;
  onClick?: () => void;
  children?: ComponentChildren;
}): JSX.Element {
  const { beam = 'none', className, selected = false, onClick, children } = props;
  const interaction: HTMLAttributes<HTMLDivElement> = onClick ? {
    role: 'button',
    tabIndex: 0,
    'aria-pressed': selected,
    onClick(event: MouseEvent) {
      // A card may also contain independent controls, e.g. a copy button.
      const control = event.target instanceof Element && event.target.closest(
        'button, a, input, select, textarea, label, summary, [contenteditable], [role="button"], [role="tab"]',
      );
      if (!event.defaultPrevented && (!control || control === event.currentTarget)) onClick();
    },
    onKeyDown(event: KeyboardEvent) {
      if (event.target !== event.currentTarget || (event.key !== 'Enter' && event.key !== ' ')) return;
      event.preventDefault();
      if (!event.repeat) onClick();
    },
  } : {};

  return (
    <div
      class={className ? `sd-beam-surface ${className}` : 'sd-beam-surface'}
      data-beam={beam}
      data-selected={selected ? 'true' : 'false'}
      {...interaction}
    >
      {children}
      {beam !== 'none' && <span class="sd-beam" aria-hidden="true" />}
    </div>
  );
}

function count(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;
}

export function SlotDotProgress(props: {
  active: number;
  queued: number;
  max: number;
  label?: string;
  valueText?: string;
}): JSX.Element {
  const { active, queued, max = 12, label, valueText } = props;
  const capacity = count(max) || 12;
  const used = Math.min(capacity, count(active));
  const pending = count(queued);
  const lang = activeDocLanguage();
  const resolvedLabel = label ?? i18nTranslate(lang, 'kpi.slots');
  const resolvedValueText = valueText ?? i18nTranslate(lang, 'kpi.slotProgress', {
    active: used,
    max: capacity,
    queued: pending,
  });
  return (
    <div
      class="sd-slot-dots"
      role="progressbar"
      aria-label={resolvedLabel}
      aria-valuemin={0}
      aria-valuemax={capacity}
      aria-valuenow={used}
      aria-valuetext={resolvedValueText}
      style={{ gridTemplateColumns: `repeat(${Math.min(capacity, 12)}, minmax(0, 8px))` }}
    >
      {Array.from({ length: capacity }, (_, index) => (
        <span
          key={index}
          class="sd-slot-dot"
          aria-hidden="true"
          data-state={index < used ? 'active' : index < used + pending ? 'queued' : 'idle'}
        />
      ))}
    </div>
  );
}

export function CapsuleTabs(props: {
  items: ReadonlyArray<{ id: string; label: string; badge?: string | number }>;
  activeId: string;
  onSelect: (id: string) => void;
  ariaLabel?: string;
}): JSX.Element {
  const { items, activeId, onSelect, ariaLabel } = props;
  const focusIndex = Math.max(0, items.findIndex(item => item.id === activeId));
  const resolvedAriaLabel = ariaLabel ?? i18nTranslate(activeDocLanguage(), 'app.navigation');
  return (
    <div class="sd-capsule-tabs" role="tablist" aria-label={resolvedAriaLabel}>
      {items.map(({ id, label, badge }, index) => (
        <button
          key={id}
          type="button"
          class="sd-capsule-tab"
          role="tab"
          aria-selected={id === activeId}
          tabIndex={index === focusIndex ? 0 : -1}
          onClick={() => onSelect(id)}
          onKeyDown={event => {
            let next: number;
            switch (event.key) {
              case 'ArrowLeft': next = (index + items.length - 1) % items.length; break;
              case 'ArrowRight': next = (index + 1) % items.length; break;
              case 'Home': next = 0; break;
              case 'End': next = items.length - 1; break;
              default: return;
            }
            event.preventDefault();
            const tab = event.currentTarget.parentElement?.querySelectorAll('button')[next];
            tab?.focus();
            tab?.click();
          }}
        >
          {label}
          {badge !== undefined && <span class="sd-tab-badge">{badge}</span>}
        </button>
      ))}
    </div>
  );
}

export function KpiCard(props: {
  title: string;
  value: string | number;
  subtitle?: string;
  tone?: 'default' | 'accent' | 'ok' | 'warn' | 'danger';
  children?: ComponentChildren;
}): JSX.Element {
  const { title, value, subtitle, tone = 'default', children } = props;
  return (
    <section class="sd-kpi-card" data-tone={tone}>
      <span class="sd-kpi-title">{title}</span>
      <strong class="sd-kpi-value">{value}</strong>
      {subtitle && <span class="sd-kpi-subtitle">{subtitle}</span>}
      {children}
    </section>
  );
}

function statusTone(status: JobStatus) {
  if (isWaitingRetryStatus(status)) return 'warn';
  switch (status) {
    case 'running': return 'accent';
    case 'succeeded': return 'ok';
    case 'failed': return 'danger';
    default: return 'default';
  }
}

export function StatusBadge(props: { status: JobStatus; label: string }): JSX.Element {
  const { status, label } = props;
  return (
    <span class="sd-badge sd-status-badge" data-status={status} data-tone={statusTone(status)}>
      {label}
    </span>
  );
}

export function BreakerBadge(props: { state: BreakerState; label: string }): JSX.Element {
  const { state, label } = props;
  const key = String(state).toLowerCase();
  const tone = key === 'closed' ? 'ok' : key === 'open' ? 'danger' : 'warn';
  return (
    <span class="sd-badge sd-breaker-badge" data-state={state} data-tone={tone}>
      {label}
    </span>
  );
}

export function TierBadge(props: {
  tier: ReadonlyTier;
  mode?: PermissionMode;
  label: string;
  title?: string;
}): JSX.Element {
  const { tier, mode, label, title } = props;
  const warning = /^(?:tier[_ -]?)?3(?:$|[_ -])/i.test(String(tier));
  const modeLabel = mode ? i18nTranslate(activeDocLanguage(), `permission.${mode}`) : '';
  return (
    <span
      class="sd-badge sd-tier-badge"
      data-tier={tier}
      data-tone={warning ? 'warn' : 'default'}
      title={title ?? (modeLabel ? `${label} · ${modeLabel}` : label)}
      {...(mode !== undefined ? { 'data-mode': mode } : {})}
    >
      {warning && <span class="sd-tier-alert" aria-hidden="true">!</span>}
      {label}
    </span>
  );
}

// Optional telemetry can be absent on partial attempts. Preserve zero and false.
function metric(source: object, ...keys: string[]): unknown {
  const fields = source as Record<string, unknown>;
  for (const key of keys) {
    if (fields[key] != null) return fields[key];
  }
  return undefined;
}

function timestamp(value: unknown): number {
  if (typeof value === 'number') return value;
  return typeof value === 'string' ? Date.parse(value) : NaN;
}

function durationLabel(attempt: JobAttemptRecord, running: boolean, lang: UiLanguage, t: TranslateFn): string {
  const duration = metric(attempt, 'duration_ms', 'elapsed_ms');
  let ms: number;
  if (typeof duration === 'number') {
    ms = duration;
  } else {
    const start = metric(attempt, 'started_at', 'started_at_ms');
    const end = metric(attempt, 'ended_at', 'finished_at', 'ended_at_ms', 'finished_at_ms');
    ms = timestamp(end ?? (running ? Date.now() : undefined)) - timestamp(start);
  }
  if (!Number.isFinite(ms) || ms < 0) return tr(t, lang, 'common.unavailable');
  const msUnit = tr(t, lang, 'time.ms');
  const secUnit = tr(t, lang, 'time.seconds');
  const minUnit = tr(t, lang, 'time.minutes');
  if (ms < 1000) return `${Math.floor(ms)} ${msUnit}`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} ${secUnit}`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.floor(ms / 1000) % 60;
  return lang.startsWith('zh')
    ? `${minutes} ${minUnit} ${seconds} ${secUnit}`
    : `${minutes}${minUnit} ${seconds}${secUnit}`;
}

function hasEvidence(value: unknown): value is SideEffectEvidence {
  return typeof value === 'object' && value !== null && 'kind' in value && typeof value.kind === 'string';
}

export function AttemptTrail(props: {
  attempts: readonly JobAttemptRecord[];
  lang: UiLanguage;
  t: TranslateFn;
}): JSX.Element {
  const { attempts, lang, t } = props;
  return (
    <ol class="sd-attempt-trail">
      {attempts.length === 0 && (
        <li class="sd-muted">{tr(t, lang, 'attempts.empty')}</li>
      )}
      {attempts.map((attempt, index) => {
        const round = metric(attempt, 'attempt_no', 'attempt') ?? index + 1;
        const rawStatus = String(metric(attempt, 'status') ?? tr(t, lang, 'common.unavailable'));
        const status = ALL_JOB_STATUSES.find(value => value === rawStatus);
        const label = status ? tr(t, lang, `status.${status}`) : rawStatus;
        const retry = metric(attempt, 'retry_class');
        const retryText = retry != null ? tr(t, lang, `retry.${String(retry)}`) : null;
        const evidence = metric(attempt, 'side_effect_evidence', 'evidence');
        return (
          <li key={String(round)} class="sd-attempt">
            <span class="sd-attempt-index">#{String(round)}</span>
            <div class="sd-attempt-body">
              <div class="sd-attempt-row">
                {status ? <StatusBadge status={status} label={label} /> : <span class="sd-badge">{label}</span>}
                {retry != null && (
                  <code class="sd-retry-class" title={String(retry)}>{retryText}</code>
                )}
                <span class="sd-attempt-duration">{durationLabel(attempt, status === 'running', lang, t)}</span>
              </div>
              {hasEvidence(evidence) && <EvidenceChip evidence={evidence} lang={lang} t={t} />}
            </div>
          </li>
        );
      })}
    </ol>
  );
}

export function EvidenceChip(props: {
  evidence: SideEffectEvidence;
  lang: UiLanguage;
  t: TranslateFn;
}): JSX.Element {
  const { evidence, lang, t } = props;
  const calls = metric(evidence, 'tool_call_count');
  const archive = metric(evidence, 'archive_check', 'zstd');
  const frameInfo = archive && typeof archive === 'object' ? archive : evidence;
  const frames = typeof archive === 'number'
    ? archive
    : metric(frameInfo, 'zstd_frame_count', 'frame_count', 'zstd_frames', 'frames');
  const verified = metric(evidence, 'checksum_verified') ?? metric(frameInfo, 'checksum_verified');
  const kindLabel = tr(t, lang, `evidence.${evidence.kind}`);
  return (
    <span class="sd-evidence-chip">
      <code title={evidence.kind}>{kindLabel}</code>
      {typeof calls === 'number' && (
        <span>{tr(t, lang, 'evidence.tool_calls')} {calls}</span>
      )}
      {typeof frames === 'number' && (
        <span>.zstd {frames} {tr(t, lang, 'evidence.frames')}</span>
      )}
      {typeof verified === 'boolean' && (
        <span data-tone={verified ? 'ok' : 'warn'}>
          XXH64 {verified
            ? tr(t, lang, 'evidence.verified')
            : tr(t, lang, 'evidence.unverified')}
        </span>
      )}
    </span>
  );
}

export function CopyCmdBox(props: {
  command: string;
  copyLabel: string;
  copiedLabel: string;
}): JSX.Element {
  const { command, copyLabel, copiedLabel } = props;
  const code = useRef<HTMLElement>(null);
  const timer = useRef(0);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    setCopied(false);
    return () => window.clearTimeout(timer.current);
  }, [command]);

  async function copy() {
    try {
      const write = navigator.clipboard?.writeText(command);
      if (write) {
        await write;
        if (code.current?.textContent !== command) return;
        setCopied(true);
        window.clearTimeout(timer.current);
        timer.current = window.setTimeout(() => setCopied(false), 1600);
        return;
      }
    } catch {
      // A host may disallow clipboard writes. Select the command for manual copying instead.
    }
    if (code.current) window.getSelection()?.selectAllChildren(code.current);
  }

  return (
    <div class="sd-cmd-box">
      <code ref={code} dir="ltr">{command}</code>
      <button type="button" class="sd-copy-cmd" data-copied={copied ? 'true' : 'false'} onClick={copy}>
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true">
          {copied ? <path d="m3 8 3.2 3.2L13 4.5" /> : <path d="M6 5.5h8V14H6zM10 4V2H2v8h2" />}
        </svg>
        <span aria-live="polite">{copied ? copiedLabel : copyLabel}</span>
      </button>
    </div>
  );
}
