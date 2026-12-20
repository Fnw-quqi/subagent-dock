import * as React from 'react';
import {
  AlertCircle,
  CheckCircle2,
  KeyRound,
  Layers,
  LayoutDashboard,
  PanelRight,
  RefreshCw,
  WifiOff,
} from 'lucide-react';
import {
  Badge,
  Button,
  Card,
  CopyCmdBox,
  Input,
  Tabs,
  TabsList,
  TabsTrigger,
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from './components/ui/index.js';
import { useDashboardState, useDocumentAppearance } from './hooks.js';
import { I18N_DICTIONARY, createTranslator, formatRuntimeMessage } from './i18n.js';
import { cn } from './lib/utils.js';
import type {
  ActiveDashboardTab,
  DashboardLayoutMode,
  DashboardState,
  IDashboardStore,
  TranslateFn,
  UiLanguage,
} from './types.js';
import { ChannelsView } from './views/channels-view.js';
import { CompanionPaneView } from './views/companion-pane-view.js';
import { JobInspectorSheet } from './views/job-inspector-sheet.js';
import { JobsView } from './views/jobs-view.js';
import { OverviewView } from './views/overview-view.js';
import { SettingsView } from './views/settings-view.js';

export interface ViewProps {
  readonly state: DashboardState;
  readonly store: IDashboardStore;
  readonly t: TranslateFn;
}

function formatStopReason(lang: UiLanguage, t: TranslateFn, reason: string): string {
  const key = `conn.reason.${reason}`;
  return I18N_DICTIONARY[lang][key] ? t(key) : reason;
}

function formatActionFeedback(
  lang: UiLanguage,
  t: TranslateFn,
  feedback: NonNullable<DashboardState['actionFeedback']>,
): string {
  if (feedback.ok) {
    const doneKey = `action.done.${feedback.message}`;
    if (I18N_DICTIONARY[lang][doneKey]) return t(doneKey);
  }
  return formatRuntimeMessage(lang, feedback.message);
}

export function DashboardApp({ store }: { store: IDashboardStore }): React.JSX.Element {
  const state = useDashboardState(store);
  const t = React.useMemo(() => createTranslator(state.language), [state.language]);
  const [refreshing, setRefreshing] = React.useState(false);
  const [autoLayoutMode, setAutoLayoutMode] = React.useState<Exclude<DashboardLayoutMode, 'auto'>>('full');
  const [companionSheetOpen, setCompanionSheetOpen] = React.useState(false);
  const rootRef = React.useRef<HTMLDivElement>(null);

  React.useEffect(() => {
    if (state.layoutMode !== 'auto') return;
    const root = rootRef.current;
    if (!root || typeof ResizeObserver === 'undefined') {
      setAutoLayoutMode('full');
      return;
    }
    const updateFromWidth = (width: number) => setAutoLayoutMode(width < 640 ? 'companion' : 'full');
    updateFromWidth(root.getBoundingClientRect().width || root.clientWidth || 640);
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width ?? root.getBoundingClientRect().width;
      updateFromWidth(width);
    });
    observer.observe(root);
    return () => observer.disconnect();
  }, [state.layoutMode]);

  const effectiveLayoutMode: Exclude<DashboardLayoutMode, 'auto'> =
    state.layoutMode === 'auto' ? autoLayoutMode : state.layoutMode;

  React.useEffect(() => {
    if (effectiveLayoutMode !== 'companion') setCompanionSheetOpen(false);
  }, [effectiveLayoutMode]);

  useDocumentAppearance(state.language, state.theme);

  const hostLabel = state.mode === 'agy-mcp' ? t('host.agy') : t('host.web');
  const needsCode = state.mode === 'web' && state.authState !== 'authenticated';
  const activeCount = (state.snapshot?.slots.active ?? 0) + (state.snapshot?.slots.queued ?? 0);
  const openBreakers = (state.snapshot?.channels ?? []).filter((ch) => ch.state !== 'closed').length;

  const connDotClass =
    state.connectionState === 'live_sse' || state.connectionState === 'polling'
      ? 'bg-emerald-500'
      : state.connectionState === 'connecting'
        ? 'bg-amber-500 animate-pulse'
        : 'bg-red-500';

  const handleManualRefresh = async () => {
    setRefreshing(true);
    try {
      await store.refreshSnapshotNow();
    } finally {
      window.setTimeout(() => setRefreshing(false), 320);
    }
  };

  return (
    <TooltipProvider delayDuration={180}>
      <div ref={rootRef} className="sd-container-root min-h-screen bg-background text-foreground">
        {/* Powertools-style centered minimalist header */}
        <header className="sticky top-0 z-30 border-b border-border/70 bg-background/88 backdrop-blur-md">
          <div className="mx-auto flex max-w-[1040px] flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-6">
            <div className="flex items-center gap-2.5 min-w-0">
              <button
                type="button"
                onClick={() => store.setTab('overview')}
                className="group inline-flex items-center gap-2.5 text-left focus:outline-none cursor-pointer"
              >
                <span className="inline-flex h-7 w-7 items-center justify-center rounded-lg bg-primary/10 text-primary border border-primary/15 transition-transform group-hover:scale-105">
                  <Layers className="h-4 w-4" />
                </span>
                <span className="text-[15px] font-semibold tracking-tight text-foreground">
                  {t('app.title')}
                </span>
              </button>

              <Tooltip>
                <TooltipTrigger asChild>
                  <span
                    className="inline-flex items-center gap-1.5 rounded-full bg-secondary/70 px-2 py-0.5 text-[11px] text-muted-foreground cursor-default"
                    data-state={state.connectionState}
                  >
                    <span className={cn('h-1.5 w-1.5 rounded-full', connDotClass)} aria-hidden="true" />
                    <span className="hidden sm:inline">{t(`conn.${state.connectionState}`)}</span>
                  </span>
                </TooltipTrigger>
                <TooltipContent>
                  <div className="space-y-0.5">
                    <div className="font-medium">{hostLabel}</div>
                    <div className="text-muted-foreground">
                      {t(`conn.${state.connectionState}`)}
                      {state.snapshot ? ` · v${state.snapshot.snapshot_version}` : ''}
                    </div>
                  </div>
                </TooltipContent>
              </Tooltip>
            </div>

            {!needsCode && (
              <div className="flex max-w-full items-center gap-1.5 overflow-x-auto">
                {effectiveLayoutMode !== 'companion' && (
                  <Tabs
                    value={state.activeTab}
                    onValueChange={(next) => store.setTab(next as ActiveDashboardTab)}
                  >
                    <TabsList aria-label={t('app.navigation')}>
                      <TabsTrigger value="overview">{t('tab.overview')}</TabsTrigger>
                      <TabsTrigger value="jobs">
                        <span>{t('tab.jobs')}</span>
                        {activeCount > 0 && (
                          <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-primary/15 px-1 text-[10px] font-semibold text-primary">
                            {activeCount}
                          </span>
                        )}
                      </TabsTrigger>
                      <TabsTrigger value="channels">
                        <span>{t('tab.channels')}</span>
                        {openBreakers > 0 && (
                          <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-red-500/15 px-1 text-[10px] font-semibold text-red-600 dark:text-red-400">
                            {openBreakers}
                          </span>
                        )}
                      </TabsTrigger>
                      <TabsTrigger value="settings">
                        <span>{t('tab.settings')}</span>
                        {state.autoSaveStatus === 'saving' && (
                          <span className="h-1.5 w-1.5 rounded-full bg-primary animate-pulse" />
                        )}
                      </TabsTrigger>
                    </TabsList>
                  </Tabs>
                )}

                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={t('app.layoutToggle')}
                      onClick={() => store.setLayoutMode(effectiveLayoutMode === 'companion' ? 'full' : 'companion')}
                    >
                      {effectiveLayoutMode === 'companion' ? <LayoutDashboard className="h-3.5 w-3.5" /> : <PanelRight className="h-3.5 w-3.5" />}
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>{t(effectiveLayoutMode === 'companion' ? 'app.layoutFull' : 'app.layoutCompanion')}</TooltipContent>
                </Tooltip>

                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={t('app.refresh')}
                      onClick={() => void handleManualRefresh()}
                    >
                      <RefreshCw className={cn('h-3.5 w-3.5', refreshing && 'animate-spin')} />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>{t('app.refresh')}</TooltipContent>
                </Tooltip>
              </div>
            )}
          </div>
        </header>

        {/* Main 1040px centered workspace */}
        <main className="mx-auto max-w-[1040px] px-4 py-5 pb-12 sm:px-6 space-y-4">
          {state.connectionState === 'daemon_stopped' && (
            <Card className="border-amber-500/35 bg-amber-500/8 px-4 py-3.5">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-start gap-2.5 min-w-0">
                  <WifiOff className="h-4 w-4 text-amber-600 dark:text-amber-400 mt-0.5 shrink-0" />
                  <div className="space-y-0.5 text-xs">
                    <div className="font-semibold text-foreground">{t('offline.title')}</div>
                    {state.daemonStopReason && (
                      <p className="text-muted-foreground m-0">
                        {t('conn.stopReason', {
                          reason: formatStopReason(state.language, t, state.daemonStopReason),
                        })}
                      </p>
                    )}
                    <p className="text-muted-foreground m-0">{t('offline.hint')}</p>
                  </div>
                </div>
                <CopyCmdBox
                  command="sadock ui"
                  copyLabel={t('common.copy')}
                  copiedLabel={t('common.copied')}
                />
              </div>
            </Card>
          )}

          {needsCode ? (
            <LaunchCodeCard state={state} store={store} t={t} />
          ) : (
            <>
              {state.actionFeedback && (
                <div
                  role="status"
                  className={cn(
                    'flex items-center gap-2 rounded-xl border px-3.5 py-2.5 text-xs',
                    state.actionFeedback.ok
                      ? 'border-emerald-500/25 bg-emerald-500/8 text-emerald-700 dark:text-emerald-300'
                      : 'border-red-500/25 bg-red-500/8 text-red-700 dark:text-red-300',
                  )}
                >
                  {state.actionFeedback.ok ? (
                    <CheckCircle2 className="h-4 w-4 shrink-0" />
                  ) : (
                    <AlertCircle className="h-4 w-4 shrink-0" />
                  )}
                  <span className="font-medium">{t('feedback.title')}：</span>
                  <span>
                    {t('feedback.message', {
                      message: formatActionFeedback(state.language, t, state.actionFeedback),
                    })}
                  </span>
                </div>
              )}

              {state.lastError && !state.configConflict && (
                <div
                  role="alert"
                  className="flex items-center gap-2 rounded-xl border border-red-500/25 bg-red-500/8 px-3.5 py-2.5 text-xs text-red-700 dark:text-red-300"
                >
                  <AlertCircle className="h-4 w-4 shrink-0" />
                  <span className="font-medium">{t('common.error')}：</span>
                  <span>
                    {t('error.message', {
                      message: formatRuntimeMessage(state.language, state.lastError),
                    })}
                  </span>
                </div>
              )}

              {effectiveLayoutMode === 'companion' ? (
                <CompanionPaneView
                  state={state}
                  store={store}
                  t={t}
                  onOpenInspector={() => setCompanionSheetOpen(true)}
                />
              ) : (
                <>
                  {state.activeTab === 'overview' && <OverviewView state={state} store={store} t={t} />}
                  {state.activeTab === 'jobs' && <JobsView state={state} store={store} t={t} />}
                  {state.activeTab === 'channels' && <ChannelsView state={state} store={store} t={t} />}
                  {state.activeTab === 'settings' && <SettingsView state={state} store={store} t={t} />}
                </>
              )}

              {/* Global slide-over Inspector Sheet works seamlessly from Overview or Jobs */}
              <JobInspectorSheet
                state={state}
                store={store}
                t={t}
                inline={effectiveLayoutMode === 'companion'}
                forceOpen={companionSheetOpen}
                onClose={() => setCompanionSheetOpen(false)}
              />
            </>
          )}
        </main>
      </div>
    </TooltipProvider>
  );
}

function LaunchCodeCard({ state, store, t }: ViewProps): React.JSX.Element {
  const [code, setCode] = React.useState('');
  return (
    <div className="mx-auto my-12 max-w-md">
      <Card className="p-6 space-y-4">
        <div className="flex items-center gap-3">
          <span className="inline-flex h-9 w-9 items-center justify-center rounded-xl bg-primary/10 text-primary">
            <KeyRound className="h-4.5 w-4.5" />
          </span>
          <div>
            <h1 className="text-base font-semibold text-foreground m-0">{t('auth.title')}</h1>
            <Badge tone="neutral" className="mt-1">
              127.0.0.1
            </Badge>
          </div>
        </div>
        <p className="text-xs leading-relaxed text-muted-foreground m-0">{t('auth.description')}</p>
        <p className="text-[11px] leading-relaxed text-muted-foreground m-0">{t('auth.expiryHint')}</p>

        <form
          className="space-y-3 pt-1"
          onSubmit={(event) => {
            event.preventDefault();
            void store.submitLaunchCode(code);
          }}
        >
          <div className="space-y-1.5">
            <label className="text-xs font-medium text-foreground" htmlFor="sd-launch-code">
              {t('auth.launchCode')}
            </label>
            <Input
              id="sd-launch-code"
              type="password"
              autoComplete="off"
              spellCheck={false}
              value={code}
              placeholder={t('auth.placeholder')}
              onChange={(event) => setCode(event.currentTarget.value)}
              className="h-9 font-mono tracking-widest"
            />
          </div>

          {state.authError && (
            <p role="alert" className="text-xs text-destructive m-0">
              {t('auth.errorMessage', {
                message: formatRuntimeMessage(state.language, state.authError),
              })}
            </p>
          )}

          <Button
            type="submit"
            variant="default"
            size="lg"
            className="w-full"
            disabled={state.authState === 'exchanging' || !code.trim()}
          >
            {state.authState === 'exchanging' ? t('auth.exchanging') : t('auth.submit')}
          </Button>
        </form>
      </Card>
    </div>
  );
}
