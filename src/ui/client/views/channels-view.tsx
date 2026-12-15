import * as React from 'react';
import { Cpu, RefreshCw, Terminal } from 'lucide-react';
import { DEFAULT_GLOBAL_MAX_CONCURRENT } from '../../../shared/constants.js';
import type { ViewProps } from '../app.js';
import {
  Badge,
  BreakerBadge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  CopyCmdBox,
  TierBadge,
} from '../components/ui/index.js';
import { cn, extractChannelBreaker } from '../lib/utils.js';
import type { ChannelHealthView, DashboardState } from '../types.js';

const ENGINES = [
  { engine: 'dsh', Icon: Terminal },
  { engine: 'codex', Icon: Cpu },
] as const;
const RESERVED_CHANNELS = new Set(['__proto__', 'constructor', 'prototype']);

function mergeChannels({ snapshot, configDraft }: DashboardState): ChannelHealthView[] {
  const channels = new Map<string, ChannelHealthView>();
  for (const live of snapshot?.channels ?? []) {
    if (!RESERVED_CHANNELS.has(live.channel)) channels.set(live.channel, live);
  }

  const globalCap = configDraft?.global_max_concurrent ?? snapshot?.slots.max ?? DEFAULT_GLOBAL_MAX_CONCURRENT;
  for (const [channel, rule] of Object.entries(configDraft?.channels ?? {})) {
    // Keep the live cap for observed channels; draft rules supply rows for the rest.
    if (RESERVED_CHANNELS.has(channel) || channels.has(channel)) continue;
    channels.set(channel, {
      channel,
      state: 'closed',
      active: 0,
      queued: 0,
      max_concurrent: rule.max_concurrent ?? globalCap,
      recent_hard_errors: 0,
    });
  }
  return [...channels.values()];
}

function quoteShellPath(path: string): string {
  return `'${path.replaceAll("'", "'\\''")}'`;
}

export function ChannelsView({ state, store, t }: ViewProps): React.JSX.Element {
  React.useEffect(() => {
    if (state.configView === null) void store.loadConfig();
  }, [state.configView, store]);

  const channels = mergeChannels(state);
  const loading = state.configView === null && !state.lastError;

  return (
    <section className="space-y-5">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 basis-64">
          <h1 className="m-0 text-lg font-semibold tracking-tight text-foreground">{t('channels.title')}</h1>
          <p className="m-0 mt-1 text-xs leading-relaxed text-muted-foreground">{t('channels.subtitle')}</p>
        </div>
        <Button
          variant="outline"
          className="ml-auto shrink-0"
          disabled={state.probingEngines}
          onClick={() => void store.probeEnginesNow()}
        >
          <RefreshCw
            aria-hidden="true"
            className={cn('h-3.5 w-3.5', state.probingEngines && 'motion-safe:animate-spin')}
          />
          {t(state.probingEngines ? 'settings.probing' : 'settings.probe')}
        </Button>
      </header>

      <section className="space-y-2">
        <div className="space-y-0.5 px-1">
          <h2 className="m-0 text-[13px] font-semibold tracking-tight text-foreground">{t('channels.enginesSection')}</h2>
          <p className="m-0 text-xs text-muted-foreground">{t('settings.engineDetectionDescription')}</p>
        </div>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
          {ENGINES.map(({ engine, Icon }) => {
            const probe = state.configView?.engines.find((entry) => entry.engine === engine);
            const path = probe?.resolved_bin;

            return (
              <Card key={engine} className="min-w-0">
                <CardHeader className="flex-wrap">
                  <div className="flex items-center gap-2.5">
                    <Badge tone="primary" className="rounded-lg p-1.5" aria-hidden="true">
                      <Icon className="h-4 w-4" />
                    </Badge>
                    <CardTitle>{t(`engine.${engine}`)}</CardTitle>
                  </div>
                  <Badge tone={loading ? 'neutral' : probe?.available ? 'success' : 'warning'}>
                    {t(loading ? 'common.loading' : probe?.available ? 'settings.available' : 'settings.unavailable')}
                  </Badge>
                </CardHeader>
                <CardContent className="space-y-3">
                  <dl className="m-0 flex flex-wrap items-center gap-x-4 gap-y-2 text-xs">
                    <div className="flex items-center gap-1.5">
                      <dt className="text-muted-foreground">{t('settings.version')}</dt>
                      <dd className="m-0 font-mono">{probe?.version ?? t('common.unavailable')}</dd>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <dt className="text-muted-foreground">{t('settings.source')}</dt>
                      <dd className="m-0">{probe ? t(`settings.source.${probe.source}`) : t('common.unavailable')}</dd>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <dt className="sr-only">{t('job.readonlyTier')}</dt>
                      <dd className="m-0">
                        {probe ? (
                          <TierBadge tier={probe.readonly_tier} label={t(`tier.${probe.readonly_tier}`)} />
                        ) : t('common.unavailable')}
                      </dd>
                    </div>
                  </dl>
                  <div className="space-y-1">
                    <p className="m-0 text-[11px] font-medium text-muted-foreground">{t('settings.resolvedBin')}</p>
                    <code dir={path ? 'ltr' : undefined} className="block overflow-x-auto whitespace-pre rounded-xl border border-border bg-secondary/35 px-3 py-2 text-[11px]">
                      {path ?? t(loading ? 'common.unavailable' : 'settings.notDetected')}
                    </code>
                  </div>
                  <CopyCmdBox
                    command={`sadock config set-bin ${engine} ${quoteShellPath(path ?? `/absolute/path/to/${engine}`)}`}
                    copyLabel={t('common.copy')}
                    copiedLabel={t('common.copied')}
                  />
                </CardContent>
              </Card>
            );
          })}
        </div>
      </section>

      <section className="space-y-2">
        <h2 className="m-0 px-1 text-[13px] font-semibold tracking-tight text-foreground">{t('channels.matrixSection')}</h2>
        {channels.length === 0 ? (
          <Card className="px-5 py-4 text-xs text-muted-foreground">{t('channels.emptyActive')}</Card>
        ) : (
          <Card>
            <ul className="m-0 list-none divide-y divide-border/75 p-0">
              {channels.map((row) => {
                const { channel, active, max_concurrent: max, queued, recent_hard_errors: errors } = row;
                const breaker = extractChannelBreaker(row);
                const used = Math.min(active, max);
                const resetting = state.actionInFlight === `reset_breaker:${channel}`;

                return (
                  <li key={channel} className="grid gap-3 px-5 py-3.5 md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] md:items-center">
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <code className="min-w-0 break-all text-xs font-medium text-foreground">{channel}</code>
                      <BreakerBadge state={breaker} label={t(`breaker.${breaker}`)} />
                    </div>
                    <div className="space-y-1.5">
                      <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1 text-xs">
                        <span className="font-medium tabular-nums">{`${active} / ${max}`}</span>
                        {queued > 0 && <Badge tone="warning" className="tabular-nums">{t('kpi.queued')}: {queued}</Badge>}
                      </div>
                      <div
                        role="progressbar"
                        aria-label={`${channel}: ${t('settings.maxConcurrent')}`}
                        aria-valuemin={0}
                        aria-valuemax={max}
                        aria-valuenow={used}
                        aria-valuetext={t('channels.utilization', { active, max })}
                        className="h-1.5 overflow-hidden rounded-full bg-secondary"
                      >
                        <div className="h-full rounded-full bg-primary" style={{ width: `${(used / max) * 100}%` }} />
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center gap-2 md:justify-end">
                      <span className={cn('text-xs tabular-nums', errors > 0 ? 'text-destructive' : 'text-muted-foreground')}>
                        {t('breaker.recentErrors', { count: errors })}
                      </span>
                      {(breaker === 'open' || breaker === 'half_open') && (
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={state.actionInFlight !== null}
                          onClick={() => void store.runJobAction('reset_breaker', channel)}
                        >
                          {t(resetting ? 'action.pending' : 'breaker.reset')}
                        </Button>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          </Card>
        )}
      </section>
    </section>
  );
}
