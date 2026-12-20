import * as React from 'react';
import {
  AlertTriangle,
  ArrowDownToLine,
  Check,
  Copy,
  ExternalLink,
  FileCode2,
  Play,
  RefreshCw,
  RotateCcw,
  Terminal,
  XCircle,
} from 'lucide-react';
import type { ViewProps } from '../app.js';
import {
  AttemptTrail,
  Badge,
  Button,
  Card,
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  StatusDotBadge,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  TierBadge,
} from '../components/ui/index.js';
import {
  formatErrorExplanation,
  formatRuntimeMessage,
  formatStatusLabel,
} from '../i18n.js';
import {
  cn,
  formatCompactNumber,
  formatDurationMs,
  formatTimestamp,
} from '../lib/utils.js';
import {
  isJobTerminal,
  type InspectorSubTab,
  type JobLogEntry,
} from '../types.js';
import { ThreadTranscript } from './thread-transcript.js';

type LogStreamFilter = 'all' | JobLogEntry['stream'];

async function copyTextSafe(value: string): Promise<boolean> {
  if (!value) return false;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value);
      return true;
    }
  } catch {
    // Host iframe may restrict clipboard write.
  }
  return false;
}

function splitFilePath(filePath: string): { base: string; dir: string } {
  const normalized = filePath.replace(/\\/g, '/');
  const idx = normalized.lastIndexOf('/');
  if (idx < 0) return { base: filePath, dir: '' };
  return {
    base: normalized.slice(idx + 1) || filePath,
    dir: normalized.slice(0, idx),
  };
}

function CopyableIdChip({
  label,
  value,
  copiedLabel,
}: {
  label: string;
  value: string;
  copiedLabel: string;
}): React.JSX.Element {
  const [copied, setCopied] = React.useState(false);
  const timerRef = React.useRef<number>(0);

  React.useEffect(() => () => window.clearTimeout(timerRef.current), []);

  const handleCopy = async () => {
    const ok = await copyTextSafe(value);
    if (ok) {
      setCopied(true);
      window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => setCopied(false), 1500);
    }
  };

  return (
    <button
      type="button"
      onClick={() => void handleCopy()}
      title={`${label}: ${value}`}
      className={cn(
        'inline-flex max-w-full items-center gap-1.5 rounded-md border border-border/80 bg-secondary/65 px-2 py-0.5 font-mono text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground cursor-pointer',
        copied && 'border-emerald-500/40 text-emerald-600 dark:text-emerald-400',
      )}
    >
      <span className="font-sans text-[10px] text-muted-foreground/80">{label}</span>
      <span className="truncate max-w-[160px] text-foreground">{value}</span>
      {copied ? (
        <span className="inline-flex items-center gap-0.5 font-sans text-[10px]">
          <Check className="h-3 w-3 shrink-0" />
          {copiedLabel}
        </span>
      ) : (
        <Copy className="h-3 w-3 shrink-0 opacity-70" />
      )}
    </button>
  );
}

export function JobInspectorSheet({
  state,
  store,
  t,
  inline = false,
  forceOpen = false,
  onClose,
}: ViewProps & {
  readonly inline?: boolean;
  readonly forceOpen?: boolean;
  readonly onClose?: () => void;
}): React.JSX.Element | null {
  const jobId = state.inspector.jobId;
  const open = Boolean(jobId) && (!inline || forceOpen);

  const [streamFilter, setStreamFilter] = React.useState<LogStreamFilter>('all');
  const [autoFollow, setAutoFollow] = React.useState(true);
  const [answerCopied, setAnswerCopied] = React.useState(false);
  const [fileFeedback, setFileFeedback] = React.useState<{
    path: string;
    kind: 'opened' | 'copied';
  } | null>(null);

  const logViewportRef = React.useRef<HTMLDivElement>(null);
  const answerTimerRef = React.useRef<number>(0);
  const fileTimerRef = React.useRef<number>(0);

  React.useEffect(
    () => () => {
      window.clearTimeout(answerTimerRef.current);
      window.clearTimeout(fileTimerRef.current);
    },
    [],
  );

  React.useEffect(() => {
    setStreamFilter('all');
    setAutoFollow(true);
    setAnswerCopied(false);
    setFileFeedback(null);
  }, [jobId]);

  const job = React.useMemo(
    () => (jobId ? state.snapshot?.jobs.find((item) => item.job_id === jobId) ?? null : null),
    [jobId, state.snapshot?.jobs],
  );

  const entries = state.inspector.entries;
  const filteredEntries = React.useMemo(
    () => (streamFilter === 'all' ? entries : entries.filter((entry) => entry.stream === streamFilter)),
    [entries, streamFilter],
  );

  const streamCounts = React.useMemo(() => {
    let stdout = 0;
    let stderr = 0;
    let event = 0;
    for (const entry of entries) {
      if (entry.stream === 'stdout') stdout += 1;
      else if (entry.stream === 'stderr') stderr += 1;
      else if (entry.stream === 'event') event += 1;
    }
    return { all: entries.length, stdout, stderr, event };
  }, [entries]);

  React.useEffect(() => {
    if (!open || state.inspectorTab !== 'logs' || !autoFollow) return;
    const viewport = logViewportRef.current;
    if (viewport) {
      viewport.scrollTop = viewport.scrollHeight;
    }
  }, [open, state.inspectorTab, autoFollow, filteredEntries.length, jobId]);

  const sessionId = React.useMemo(() => {
    if (job?.session_id) return job.session_id;
    for (let i = state.inspector.attempts.length - 1; i >= 0; i -= 1) {
      const candidate = state.inspector.attempts[i]?.session_id;
      if (candidate) return candidate;
    }
    return undefined;
  }, [job?.session_id, state.inspector.attempts]);

  const handleCopyFinalAnswer = async () => {
    if (!job?.final_answer) return;
    const ok = await copyTextSafe(job.final_answer);
    if (ok) {
      setAnswerCopied(true);
      window.clearTimeout(answerTimerRef.current);
      answerTimerRef.current = window.setTimeout(() => setAnswerCopied(false), 1600);
    }
  };

  const showFileFeedback = (path: string, kind: 'opened' | 'copied') => {
    setFileFeedback({ path, kind });
    window.clearTimeout(fileTimerRef.current);
    fileTimerRef.current = window.setTimeout(() => setFileFeedback(null), 1800);
  };

  const handleFileRowClick = async (filePath: string) => {
    const opened = await store.openModifiedFile(filePath);
    if (opened) {
      showFileFeedback(filePath, 'opened');
      return;
    }
    const copied = await copyTextSafe(filePath);
    if (copied) {
      showFileFeedback(filePath, 'copied');
    }
  };

  const handleExplicitCopyPath = async (event: React.MouseEvent, filePath: string) => {
    event.stopPropagation();
    const copied = await copyTextSafe(filePath);
    if (copied) {
      showFileFeedback(filePath, 'copied');
    }
  };

  const nonTerminal = job ? !isJobTerminal(job.status) : false;
  const canRetry = job ? job.status === 'failed' || job.status === 'frozen_by_breaker' : false;
  const anyActionBusy = state.actionInFlight !== null;
  const errorExplanation = job?.error_code
    ? formatErrorExplanation(state.language, job.error_code)
    : '';

  return (
    <Sheet
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) {
          onClose?.();
          void store.selectJob(null);
        }
      }}
    >
      <SheetContent closeLabel={t('inspector.close')} className="overflow-hidden">
        <SheetHeader className="space-y-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <SheetTitle className="truncate max-w-[340px]">
              {job?.name ?? jobId ?? t('inspector.title')}
            </SheetTitle>
            {job && (
              <>
                <StatusDotBadge
                  status={job.status}
                  label={formatStatusLabel(state.language, job.status)}
                  pill
                />
                <TierBadge
                  tier={job.readonly_tier}
                  mode={job.permission_mode}
                  label={t(`tier.${job.readonly_tier}`)}
                />
                {job.replayed_from_idempotency && (
                  <Badge tone="primary">{t('job.replayed')}</Badge>
                )}
              </>
            )}
          </div>

          <SheetDescription asChild>
            <div className="space-y-2">
              <div className="flex flex-wrap items-center gap-1.5">
                {jobId && (
                  <CopyableIdChip
                    label={t('job.id')}
                    value={jobId}
                    copiedLabel={t('common.copied')}
                  />
                )}
                {job?.batch_id && (
                  <CopyableIdChip
                    label={t('job.batchId')}
                    value={job.batch_id}
                    copiedLabel={t('common.copied')}
                  />
                )}
                {sessionId && (
                  <CopyableIdChip
                    label={t('job.sessionId')}
                    value={sessionId}
                    copiedLabel={t('common.copied')}
                  />
                )}
              </div>

              {job && (
                <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground tabular-nums">
                  <Badge tone="neutral" className="px-2 py-0 text-[10px] font-semibold">
                    {t(`engine.${job.engine}`)}
                  </Badge>
                  <code className="rounded bg-secondary/75 px-1.5 py-0.5 font-mono text-[11px] text-foreground">
                    {job.model}
                  </code>
                  <span>·</span>
                  <span className="font-mono">{job.channel}</span>
                  <span>·</span>
                  <span>{formatDurationMs(job.duration_ms, state.language, t)}</span>
                  {job.usage && (
                    <>
                      <span>·</span>
                      <span>
                        {formatCompactNumber(job.usage.input_tokens, state.language, t('common.unavailable'))}
                        {' / '}
                        {formatCompactNumber(job.usage.output_tokens, state.language, t('common.unavailable'))} tok
                      </span>
                    </>
                  )}
                </div>
              )}

              <div className="flex flex-wrap items-center gap-2 pt-0.5">
                <Button
                  variant="outline"
                  size="sm"
                  disabled={state.inspector.loading}
                  onClick={() => void store.refreshInspectorLogs()}
                >
                  <RefreshCw className={cn('h-3.5 w-3.5', state.inspector.loading && 'animate-spin')} />
                  <span>{t('inspector.refreshLogs')}</span>
                </Button>

                {job && nonTerminal && (
                  <Button
                    variant="destructive"
                    size="sm"
                    disabled={anyActionBusy}
                    onClick={() => void store.runJobAction('cancel', job.job_id)}
                  >
                    <XCircle className="h-3.5 w-3.5" />
                    <span>
                      {state.actionInFlight === `cancel:${job.job_id}`
                        ? t('action.pending')
                        : t('action.cancel')}
                    </span>
                  </Button>
                )}

                {job && canRetry && (
                  <Button
                    variant="default"
                    size="sm"
                    disabled={anyActionBusy}
                    onClick={() => void store.runJobAction('retry', job.job_id)}
                  >
                    {job.status === 'frozen_by_breaker' ? (
                      <Play className="h-3.5 w-3.5" />
                    ) : (
                      <RotateCcw className="h-3.5 w-3.5" />
                    )}
                    <span>
                      {state.actionInFlight === `retry:${job.job_id}`
                        ? t('action.pending')
                        : job.status === 'frozen_by_breaker'
                          ? t('action.resume')
                          : t('action.retry')}
                    </span>
                  </Button>
                )}
              </div>
            </div>
          </SheetDescription>
        </SheetHeader>

        {state.inspector.error && (
          <div
            role="alert"
            className="mx-5 mt-3 rounded-xl border border-red-500/25 bg-red-500/8 px-3 py-2 text-xs text-red-700 dark:text-red-300"
          >
            {formatRuntimeMessage(state.language, state.inspector.error)}
          </div>
        )}

        <Tabs
          value={state.inspectorTab}
          onValueChange={(next) => store.setInspectorTab(next as InspectorSubTab)}
          className="flex min-h-0 flex-1 flex-col"
        >
          <div className="border-b border-border/70 px-5 py-2.5 overflow-x-auto">
            <TabsList>
              <TabsTrigger value="transcript">{t('inspector.tab.transcript')}</TabsTrigger>
              <TabsTrigger value="output">{t('inspector.tab.output')}</TabsTrigger>
              <TabsTrigger value="logs">
                <span>{t('inspector.tab.logs')}</span>
                {entries.length > 0 && (
                  <span className="rounded-full bg-secondary px-1.5 text-[10px] tabular-nums text-muted-foreground">
                    {entries.length}
                  </span>
                )}
              </TabsTrigger>
              <TabsTrigger value="attempts">
                <span>{t('inspector.tab.attempts')}</span>
                {state.inspector.attempts.length > 0 && (
                  <span className="rounded-full bg-secondary px-1.5 text-[10px] tabular-nums text-muted-foreground">
                    {state.inspector.attempts.length}
                  </span>
                )}
              </TabsTrigger>
              <TabsTrigger value="files">
                <span>{t('inspector.tab.files')}</span>
                {state.inspector.modifiedFiles.length > 0 && (
                  <span className="rounded-full bg-primary/15 px-1.5 text-[10px] font-semibold tabular-nums text-primary">
                    {state.inspector.modifiedFiles.length}
                  </span>
                )}
              </TabsTrigger>
            </TabsList>
          </div>

          <TabsContent value="transcript" className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
            <ThreadTranscript state={state} store={store} t={t} job={job} />
          </TabsContent>

          {/* 1. Output & Diagnostics */}
          <TabsContent value="output" className="min-h-0 flex-1 overflow-y-auto px-5 py-4 space-y-4">
            {job && (job.error_code || job.error_message) && (
              <div
                role="alert"
                className="rounded-2xl border border-red-500/30 bg-red-500/[0.06] p-4 space-y-2"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <AlertTriangle className="h-4 w-4 text-red-600 dark:text-red-400 shrink-0" />
                  <span className="text-xs font-semibold text-red-700 dark:text-red-300">
                    {t('inspector.error')}
                  </span>
                  {job.error_code && (
                    <Badge tone="danger" className="font-mono text-[10px]">
                      {job.error_code}
                    </Badge>
                  )}
                </div>
                {errorExplanation && (
                  <p className="text-xs leading-relaxed text-foreground m-0">
                    {errorExplanation}
                  </p>
                )}
                {job.error_message && (
                  <pre className="m-0 max-h-48 overflow-auto rounded-xl border border-red-500/20 bg-background/80 p-3 font-mono text-[11px] leading-relaxed text-red-700 dark:text-red-300 whitespace-pre-wrap break-words">
                    {job.error_message}
                  </pre>
                )}
              </div>
            )}

            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <h4 className="text-xs font-semibold text-foreground m-0">
                  {t('inspector.finalAnswer')}
                </h4>
                {job?.final_answer && (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => void handleCopyFinalAnswer()}
                    className={cn(
                      'h-7 px-2.5',
                      answerCopied && 'border-emerald-500/40 text-emerald-600 dark:text-emerald-400',
                    )}
                  >
                    {answerCopied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                    <span>{answerCopied ? t('common.copied') : t('common.copy')}</span>
                  </Button>
                )}
              </div>

              {job?.final_answer ? (
                <Card className="bg-secondary/25 p-4">
                  <div className="whitespace-pre-wrap break-words text-xs leading-relaxed text-foreground">
                    {job.final_answer}
                  </div>
                </Card>
              ) : (
                <Card className="bg-secondary/25 p-4 space-y-2.5">
                  <p className="text-xs text-muted-foreground m-0">{t('inspector.noOutputYet')}</p>
                  {job?.preview_lines && job.preview_lines.length > 0 && (
                    <div className="space-y-1">
                      <div className="text-[11px] font-medium text-muted-foreground">
                        {t('job.preview')}
                      </div>
                      <pre className="m-0 overflow-x-auto rounded-xl border border-border bg-card p-3 font-mono text-[11px] leading-relaxed text-foreground whitespace-pre-wrap break-words">
                        {job.preview_lines.join('\n')}
                      </pre>
                    </div>
                  )}
                </Card>
              )}
            </div>
          </TabsContent>

          {/* 2. Live Logs */}
          <TabsContent value="logs" className="flex min-h-0 flex-1 flex-col px-5 py-3.5 gap-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="inline-flex flex-wrap items-center gap-1 rounded-full bg-secondary/75 p-1">
                {(['all', 'stdout', 'stderr', 'event'] as const).map((stream) => {
                  const active = streamFilter === stream;
                  const label = stream === 'all' ? t('common.all') : t(`log.${stream}`);
                  const count = streamCounts[stream];
                  return (
                    <button
                      key={stream}
                      type="button"
                      onClick={() => setStreamFilter(stream)}
                      className={cn(
                        'inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-medium transition-colors cursor-pointer',
                        active
                          ? 'bg-card text-foreground shadow-2xs'
                          : 'text-muted-foreground hover:text-foreground',
                      )}
                    >
                      <span>{label}</span>
                      <span className="tabular-nums opacity-70">{count}</span>
                    </button>
                  );
                })}
              </div>

              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  aria-pressed={autoFollow}
                  onClick={() => setAutoFollow((prev) => !prev)}
                  className={cn(
                    'inline-flex h-7 items-center gap-1.5 rounded-full border px-2.5 text-[11px] font-medium transition-colors cursor-pointer',
                    autoFollow
                      ? 'border-primary/30 bg-primary/10 text-primary'
                      : 'border-border bg-card text-muted-foreground hover:text-foreground',
                  )}
                >
                  <ArrowDownToLine className="h-3 w-3" />
                  <span>{t('inspector.autoFollow')}</span>
                </button>
              </div>
            </div>

            <div
              ref={logViewportRef}
              role="log"
              aria-live="polite"
              aria-label={t('inspector.logs')}
              onScroll={(event) => {
                const el = event.currentTarget;
                const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 28;
                if (!nearBottom && autoFollow) {
                  setAutoFollow(false);
                } else if (nearBottom && !autoFollow) {
                  setAutoFollow(true);
                }
              }}
              className="min-h-0 flex-1 overflow-y-auto rounded-2xl border border-zinc-800/80 bg-zinc-950 p-3 font-mono text-[11px] leading-relaxed text-zinc-100"
            >
              {filteredEntries.length === 0 ? (
                <div className="flex h-full min-h-[160px] flex-col items-center justify-center gap-2 text-zinc-400">
                  <Terminal className="h-4 w-4 opacity-70" />
                  <span className="font-sans text-xs">
                    {state.inspector.loading ? t('common.loading') : t('inspector.noLogs')}
                  </span>
                </div>
              ) : (
                <div className="space-y-1">
                  {filteredEntries.map((entry) => {
                    const streamTone =
                      entry.stream === 'stderr'
                        ? 'bg-red-500/20 text-red-300 border-red-500/30'
                        : entry.stream === 'event'
                          ? 'bg-blue-500/20 text-blue-300 border-blue-500/30'
                          : 'bg-zinc-800 text-zinc-300 border-zinc-700';
                    const textTone =
                      entry.stream === 'stderr'
                        ? 'text-red-200'
                        : entry.stream === 'event'
                          ? 'text-blue-200'
                          : 'text-zinc-100';
                    return (
                      <div
                        key={entry.seq}
                        className="flex items-start gap-2 rounded-md px-1.5 py-0.5 hover:bg-white/[0.04]"
                      >
                        <span className="shrink-0 select-none text-[10px] text-zinc-500 tabular-nums">
                          {formatTimestamp(entry.ts, 'short', '') || `#${entry.seq}`}
                        </span>
                        <span
                          className={cn(
                            'shrink-0 select-none rounded border px-1.5 py-0 text-[10px] leading-4',
                            streamTone,
                          )}
                        >
                          {entry.stream}
                        </span>
                        <span className={cn('min-w-0 flex-1 whitespace-pre-wrap break-all', textTone)}>
                          {entry.text}
                        </span>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {state.inspector.hasMore && (
              <div className="flex justify-center pt-0.5">
                <Button
                  variant="outline"
                  size="pill"
                  disabled={state.inspector.loading}
                  onClick={() => void store.loadMoreJobLogs()}
                >
                  {state.inspector.loading ? t('common.loading') : t('inspector.loadMore')}
                </Button>
              </div>
            )}
          </TabsContent>

          {/* 3. Attempt Trail */}
          <TabsContent value="attempts" className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
            <AttemptTrail
              attempts={state.inspector.attempts}
              lang={state.language}
              t={t}
            />
          </TabsContent>

          {/* 4. Modified Files */}
          <TabsContent value="files" className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
            {state.inspector.modifiedFiles.length === 0 ? (
              <Card className="bg-secondary/25 px-4 py-8 text-center">
                <p className="text-xs text-muted-foreground m-0">{t('inspector.noFiles')}</p>
              </Card>
            ) : (
              <Card className="divide-y divide-border/75 overflow-hidden">
                {state.inspector.modifiedFiles.map((filePath) => {
                  const { base, dir } = splitFilePath(filePath);
                  const activeFeedback =
                    fileFeedback?.path === filePath ? fileFeedback.kind : null;

                  return (
                    <div
                      key={filePath}
                      role="button"
                      tabIndex={0}
                      title={
                        state.mode === 'agy-mcp'
                          ? `${t('inspector.openInHost')}: ${filePath}`
                          : `${t('inspector.copyPath')}: ${filePath}`
                      }
                      onClick={() => void handleFileRowClick(filePath)}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter' || event.key === ' ') {
                          event.preventDefault();
                          void handleFileRowClick(filePath);
                        }
                      }}
                      className="group flex items-center justify-between gap-3 px-4 py-2.5 transition-colors hover:bg-accent/45 cursor-pointer focus-visible:outline-none focus-visible:bg-accent/55"
                    >
                      <div className="flex min-w-0 flex-1 items-center gap-2.5">
                        <FileCode2 className="h-4 w-4 shrink-0 text-primary" />
                        <div className="min-w-0 flex-1">
                          <div className="truncate font-mono text-xs font-medium text-foreground">
                            {base}
                          </div>
                          {dir && (
                            <div className="truncate font-mono text-[11px] text-muted-foreground">
                              {dir}
                            </div>
                          )}
                        </div>
                      </div>

                      <div className="flex shrink-0 items-center gap-1.5">
                        {activeFeedback === 'opened' && (
                          <Badge tone="primary" className="text-[10px]">
                            <ExternalLink className="h-3 w-3" />
                            <span>{t('inspector.openInHost')}</span>
                          </Badge>
                        )}
                        {activeFeedback === 'copied' && (
                          <Badge tone="success" className="text-[10px]">
                            <Check className="h-3 w-3" />
                            <span>{t('common.copied')}</span>
                          </Badge>
                        )}
                        {!activeFeedback && state.mode === 'agy-mcp' && (
                          <span className="hidden sm:inline-flex items-center gap-1 text-[11px] text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100">
                            <ExternalLink className="h-3 w-3" />
                            <span>{t('inspector.openInHost')}</span>
                          </span>
                        )}
                        <Button
                          variant="ghost"
                          size="iconSm"
                          aria-label={t('inspector.copyPath')}
                          title={t('inspector.copyPath')}
                          onClick={(event) => void handleExplicitCopyPath(event, filePath)}
                        >
                          <Copy className="h-3.5 w-3.5" />
                        </Button>
                      </div>
                    </div>
                  );
                })}
              </Card>
            )}
          </TabsContent>
        </Tabs>
      </SheetContent>
    </Sheet>
  );
}
