import * as React from 'react';
import {
  Check,
  ChevronRight,
  Copy,
  MessageSquare,
  Paperclip,
  RefreshCw,
  Wrench,
} from 'lucide-react';
import {
  Badge,
  Button,
  Card,
  TierBadge,
} from '../components/ui/index.js';
import { formatErrorExplanation, formatStatusLabel } from '../i18n.js';
import { cn, formatCompactNumber, formatDurationMs } from '../lib/utils.js';
import type {
  DashboardState,
  IDashboardStore,
  JobSummaryView,
  ThreadTurnView,
  TranscriptStep,
  TranslateFn,
} from '../types.js';

export interface ThreadTranscriptProps {
  readonly state: DashboardState;
  readonly store: IDashboardStore;
  readonly t: TranslateFn;
  readonly job?: JobSummaryView | null;
  readonly compact?: boolean;
}

async function copyText(value: string): Promise<boolean> {
  if (!value || typeof navigator === 'undefined') return false;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value);
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

function pathBase(path: string): string {
  const normalized = path.replace(/\\/g, '/');
  return normalized.slice(normalized.lastIndexOf('/') + 1) || normalized;
}

function stepTone(status: TranscriptStep['status']): 'neutral' | 'primary' | 'success' | 'warning' | 'danger' {
  if (status === 'completed') return 'success';
  if (status === 'running') return 'primary';
  if (status === 'failed') return 'danger';
  if (status === 'info') return 'warning';
  return 'neutral';
}

function StepRow({ step, t }: { readonly step: TranscriptStep; readonly t: TranslateFn }): React.JSX.Element {
  if (step.kind === 'attempt_switch') {
    return (
      <div className="flex items-center gap-2 py-1.5 text-[11px] text-amber-700 dark:text-amber-300">
        <span className="h-px flex-1 bg-amber-500/25" />
        <RefreshCw className="h-3 w-3 shrink-0" />
        <span>{step.title || t('transcript.retry')}</span>
        {step.attempt !== undefined && <span className="font-mono">#{step.attempt}</span>}
        <span className="h-px flex-1 bg-amber-500/25" />
      </div>
    );
  }

  if (step.kind === 'thinking') {
    return (
      <blockquote className="m-0 rounded-lg border-l-2 border-primary/30 bg-primary/[0.04] px-3 py-2 text-[11px] leading-relaxed text-muted-foreground">
        <div className="mb-0.5 flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wide text-primary/75">
          <MessageSquare className="h-3 w-3" />
          <span>{step.title}</span>
        </div>
        <p className="m-0 whitespace-pre-wrap break-words">{step.summary || step.tool_output || t('common.empty')}</p>
      </blockquote>
    );
  }

  return (
    <div className="rounded-lg border border-border/80 bg-background/70 px-3 py-2.5">
      <div className="flex flex-wrap items-center gap-1.5">
        <Wrench className="h-3.5 w-3.5 text-primary" />
        <span className="text-[11px] font-semibold text-foreground">{step.tool_name || step.title}</span>
        <Badge tone={stepTone(step.status)} className="px-1.5 py-0 text-[10px]">
          {step.status || 'info'}
        </Badge>
      </div>
      {step.summary && <p className="mt-1.5 mb-0 text-[11px] leading-relaxed text-muted-foreground">{step.summary}</p>}
      {(step.tool_input || step.tool_output) && (
        <div className="mt-2 grid gap-1.5 text-[10px]">
          {step.tool_input && (
            <div>
              <div className="mb-0.5 font-sans font-semibold text-muted-foreground">{t('transcript.toolInput')}</div>
              <pre className="m-0 max-h-24 overflow-auto whitespace-pre-wrap break-words rounded-md bg-secondary/65 p-2 font-mono text-foreground">{step.tool_input}</pre>
            </div>
          )}
          {step.tool_output && (
            <div>
              <div className="mb-0.5 font-sans font-semibold text-muted-foreground">{t('transcript.toolOutput')}</div>
              <pre className="m-0 max-h-24 overflow-auto whitespace-pre-wrap break-words rounded-md bg-secondary/65 p-2 font-mono text-foreground">{step.tool_output}</pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function TurnView({
  turn,
  state,
  store,
  t,
  compact,
}: {
  readonly turn: ThreadTurnView;
  readonly state: DashboardState;
  readonly store: IDashboardStore;
  readonly t: TranslateFn;
  readonly compact: boolean;
}): React.JSX.Element {
  const [promptExpanded, setPromptExpanded] = React.useState(false);
  const [promptCopied, setPromptCopied] = React.useState(false);
  const [replyCopied, setReplyCopied] = React.useState(false);
  const promptIsLong = turn.prompt.length > 360;
  const visiblePrompt = promptIsLong && !promptExpanded ? `${turn.prompt.slice(0, 360)}…` : turn.prompt;
  const thinkingCount = turn.steps.filter((step) => step.kind === 'thinking').length;
  const toolCount = turn.steps.filter((step) => step.kind === 'tool_call').length;
  const retryCount = turn.steps.filter((step) => step.kind === 'attempt_switch').length;
  const answer = turn.final_answer || '';
  const replyText = answer || turn.error_message || '';
  const canAttach = store.canAttachHostContext();
  const duration = formatDurationMs(turn.duration_ms, state.language, t);
  const inputTokens = formatCompactNumber(turn.usage?.input_tokens, state.language, t('common.unavailable'));
  const outputTokens = formatCompactNumber(turn.usage?.output_tokens, state.language, t('common.unavailable'));

  const copyPrompt = async () => {
    if (await copyText(turn.prompt)) {
      setPromptCopied(true);
      window.setTimeout(() => setPromptCopied(false), 1500);
    }
  };

  const copyReply = async () => {
    if (await copyText(replyText)) {
      setReplyCopied(true);
      window.setTimeout(() => setReplyCopied(false), 1500);
    }
  };

  const attachReply = () => {
    void store.attachToHostContext(
      `${turn.name} (#${turn.turn_index})`,
      turn.final_answer || turn.error_message || turn.prompt,
    );
  };

  return (
    <section className={cn('space-y-2.5', compact && 'space-y-2')}>
      <Card className={cn('border-primary/15 bg-primary/[0.025]', compact ? 'p-3' : 'p-4')}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <MessageSquare className="h-4 w-4 shrink-0 text-primary" />
            <h3 className="m-0 text-xs font-semibold text-foreground">{t('transcript.mainSent')}</h3>
            <Badge tone="primary" className="px-1.5 py-0 text-[10px]">#{turn.turn_index}</Badge>
          </div>
          <Button
            variant="outline"
            size="sm"
            className="h-7 px-2"
            onClick={() => void copyPrompt()}
            title={t('transcript.copyPrompt')}
          >
            {promptCopied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
            <span>{promptCopied ? t('common.copied') : t('common.copy')}</span>
          </Button>
        </div>
        <div className="mt-2 rounded-xl border border-border/75 bg-background/70 p-3">
          <div className="mb-1 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">{t('transcript.prompt')}</div>
          <p className="m-0 whitespace-pre-wrap break-words text-xs leading-relaxed text-foreground">{visiblePrompt}</p>
          {promptIsLong && (
            <button
              type="button"
              className="mt-2 text-[11px] font-medium text-primary hover:underline cursor-pointer"
              onClick={() => setPromptExpanded((value) => !value)}
            >
              {promptExpanded ? t('transcript.collapse') : t('transcript.expand')}
            </button>
          )}
        </div>
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          <span className="mr-0.5 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">{t('transcript.constraints')}</span>
          <Badge tone="neutral" className="max-w-full truncate px-2 py-0 text-[10px]" title={turn.cwd}>
            {t('transcript.cwd')}: {pathBase(turn.cwd)}
          </Badge>
          <TierBadge tier={turn.readonly_tier} mode={turn.permission_mode} label={t(`tier.${turn.readonly_tier}`)} />
          {turn.reasoning_effort && <Badge tone="neutral" className="px-2 py-0 text-[10px]">{t('transcript.reasoning', { value: turn.reasoning_effort })}</Badge>}
          <Badge tone="neutral" className="px-2 py-0 text-[10px]">{t('transcript.writePaths', { count: turn.write_paths.length })}</Badge>
        </div>
      </Card>

      <details className="group rounded-2xl border border-border bg-card">
        <summary className="flex cursor-pointer list-none items-center gap-2 px-3.5 py-2.5 text-xs font-semibold text-foreground [&::-webkit-details-marker]:hidden">
          <ChevronRight className="h-3.5 w-3.5 shrink-0 transition-transform group-open:rotate-90" />
          <span>{t('transcript.steps')}</span>
          <span className="min-w-0 truncate text-[10px] font-normal text-muted-foreground">
            {t('transcript.stepSummary', { thinking: thinkingCount, tools: toolCount, retries: retryCount })}
          </span>
        </summary>
        <div className="space-y-2 border-t border-border/75 px-3.5 py-3">
          {turn.steps.length === 0 ? (
            <p className="m-0 text-[11px] text-muted-foreground">{t('transcript.stepsEmpty')}</p>
          ) : (
            turn.steps.map((step) => <StepRow key={step.id} step={step} t={t} />)
          )}
        </div>
      </details>

      <Card className={cn('border-emerald-500/15 bg-emerald-500/[0.025]', compact ? 'p-3' : 'p-4')}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <Paperclip className="h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
            <h3 className="m-0 text-xs font-semibold text-foreground">{t('transcript.reply')}</h3>
            <Badge tone={turn.error_code ? 'danger' : turn.final_answer ? 'success' : 'neutral'} className="px-1.5 py-0 text-[10px]">
              {formatStatusLabel(state.language, turn.status)}
            </Badge>
          </div>
          <div className="flex items-center gap-1.5">
            {replyText && (
              <Button variant="outline" size="sm" className="h-7 px-2" onClick={() => void copyReply()} title={t('transcript.copyReply')}>
                {replyCopied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                <span>{replyCopied ? t('common.copied') : t('common.copy')}</span>
              </Button>
            )}
            {canAttach && (
              <Button variant="default" size="sm" className="h-7 px-2" onClick={attachReply}>
                <Paperclip className="h-3.5 w-3.5" />
                <span>{t('transcript.attach')}</span>
              </Button>
            )}
          </div>
        </div>

        {turn.error_code || turn.error_message ? (
          <div className="mt-2 rounded-xl border border-red-500/25 bg-red-500/[0.05] p-3">
            <div className="flex flex-wrap items-center gap-2">
              <Badge tone="danger" className="font-mono text-[10px]">{turn.error_code || t('common.error')}</Badge>
              {turn.error_code && <span className="text-[11px] text-muted-foreground">{formatErrorExplanation(state.language, turn.error_code)}</span>}
            </div>
            {turn.error_message && <pre className="m-0 mt-2 whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed text-red-700 dark:text-red-300">{turn.error_message}</pre>}
          </div>
        ) : answer ? (
          <div className="mt-2 whitespace-pre-wrap break-words rounded-xl border border-border/75 bg-background/70 p-3 text-xs leading-relaxed text-foreground">{answer}</div>
        ) : (
          <div className="mt-2 rounded-xl border border-border/75 bg-background/70 p-3">
            <div className="mb-1 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">{t('transcript.preview')}</div>
            {state.snapshot?.jobs.find((job) => job.job_id === turn.job_id)?.preview_lines?.length ? (
              <pre className="m-0 whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed text-foreground">{state.snapshot.jobs.find((job) => job.job_id === turn.job_id)?.preview_lines?.join('\n')}</pre>
            ) : (
              <p className="m-0 text-xs text-muted-foreground">{t('transcript.noAnswer')}</p>
            )}
          </div>
        )}

        <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-border/70 pt-2 text-[10px] text-muted-foreground">
          <span>{t('transcript.tokens', { input: inputTokens, output: outputTokens })}</span>
          <span>{t('transcript.duration', { duration })}</span>
        </div>
      </Card>
    </section>
  );
}

export function ThreadTranscript({ state, store, t, job, compact = false }: ThreadTranscriptProps): React.JSX.Element {
  const selectedJob = job ?? (state.inspector.jobId
    ? state.snapshot?.jobs.find((item) => item.job_id === state.inspector.jobId) ?? null
    : null);
  const turns = state.threadDetail.data?.turns ?? [];
  const [focusedTurn, setFocusedTurn] = React.useState<number | null>(null);

  React.useEffect(() => {
    setFocusedTurn(null);
  }, [state.threadDetail.jobId, turns.length]);

  const visibleTurns = focusedTurn === null ? turns : turns.filter((turn) => turn.turn_index === focusedTurn);

  if (turns.length === 0) {
    return (
      <div className={cn('space-y-3', compact ? 'text-xs' : 'text-sm')}>
        {state.threadDetail.loading && (
          <div className="flex items-center gap-2 rounded-xl border border-border bg-card px-3 py-2.5 text-xs text-muted-foreground">
            <RefreshCw className="h-3.5 w-3.5 animate-spin" />
            <span>{t('transcript.loading')}</span>
          </div>
        )}
        {state.threadDetail.error && (
          <div role="alert" className="rounded-xl border border-red-500/25 bg-red-500/[0.05] px-3 py-2.5 text-xs text-red-700 dark:text-red-300">
            {state.threadDetail.error}
          </div>
        )}
        {selectedJob && (
          <Card className={cn('bg-secondary/25', compact ? 'p-3' : 'p-4')}>
            <div className="mb-2 flex items-center gap-2 text-xs font-semibold text-foreground">
              <MessageSquare className="h-4 w-4 text-primary" />
              <span>{t('transcript.noDetail')}</span>
            </div>
            {selectedJob.final_answer ? (
              <div className="whitespace-pre-wrap break-words text-xs leading-relaxed text-foreground">{selectedJob.final_answer}</div>
            ) : selectedJob.preview_lines?.length ? (
              <pre className="m-0 whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed text-foreground">{selectedJob.preview_lines.join('\n')}</pre>
            ) : (
              <p className="m-0 text-xs text-muted-foreground">{t('transcript.noAnswer')}</p>
            )}
          </Card>
        )}
      </div>
    );
  }

  return (
    <div className={cn('space-y-3', compact ? 'space-y-2.5' : 'space-y-3')}>
      {turns.length > 1 && (
        <div className="flex max-w-full items-center gap-1 overflow-x-auto rounded-full bg-secondary/70 p-1">
          <button
            type="button"
            className={cn('shrink-0 rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors cursor-pointer', focusedTurn === null ? 'bg-card text-foreground shadow-xs' : 'text-muted-foreground hover:text-foreground')}
            onClick={() => setFocusedTurn(null)}
          >
            {t('transcript.navAll')}
          </button>
          {turns.map((turn) => (
            <button
              key={turn.turn_index}
              type="button"
              className={cn('shrink-0 rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors cursor-pointer', focusedTurn === turn.turn_index ? 'bg-card text-foreground shadow-xs' : 'text-muted-foreground hover:text-foreground')}
              onClick={() => setFocusedTurn(turn.turn_index)}
            >
              {t('transcript.navTurn', { turn: turn.turn_index })}
            </button>
          ))}
        </div>
      )}
      {visibleTurns.map((turn) => (
        <TurnView key={`${turn.job_id}:${turn.turn_index}`} turn={turn} state={state} store={store} t={t} compact={compact} />
      ))}
    </div>
  );
}
