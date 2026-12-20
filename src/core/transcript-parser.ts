import type { InternalEngineKind, JobAttemptRecord, JobLogEntry, TranscriptStep } from '../shared/index.js';

const MAX_STEPS = 64;
const MAX_FIELD_CHARS = 1_200;
const CODEX_TOOLS = new Set([
  'command_execution', 'exec_command', 'local_shell', 'local_shell_call', 'patch_apply',
  'file_change', 'file_change_request', 'mcp_tool_call', 'mcp_tool_call_request',
  'web_search', 'web_search_call', 'function_call', 'custom_tool_call', 'tool_call', 'tool_use',
]);

type Fields = Record<string, unknown>;

function record(value: unknown): Fields | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Fields : undefined;
}

function nonBlank(value: unknown): string | undefined {
  return typeof value === 'string' ? value.trim() || undefined : undefined;
}

function serialize(value: unknown): string | undefined {
  if (value == null) return undefined;
  return typeof value === 'string' ? value : JSON.stringify(value);
}

// Some engines return text blocks rather than a single result string.
function contentText(value: unknown): string | undefined {
  const obj = record(value);
  const content = obj?.text ?? obj?.content ?? value;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return undefined;
  return content.map(block => typeof block === 'string' ? block : nonBlank(record(block)?.text))
    .filter(text => text !== undefined).join('\n') || undefined;
}

function setField(step: TranscriptStep, field: 'summary' | 'tool_input' | 'tool_output', text?: string): void {
  if (text === undefined) return;
  if (text.length > MAX_FIELD_CHARS) {
    text = text.slice(0, MAX_FIELD_CHARS).replace(/[\uD800-\uDBFF]$/, '');
    step.truncated = true;
  }
  step[field] = text;
}

function codexInput(item: Fields): string | undefined {
  const command = item.command;
  if (Array.isArray(command) && command.every(part => typeof part === 'string')) return command.join(' ');
  const input = command ?? item.arguments ?? record(item.invocation)?.arguments ?? item.input ?? item.query;
  if (input != null) return serialize(input);
  const changes = item.changes ?? item.files ?? item.paths;
  if (Array.isArray(changes)) {
    const paths = changes.map(change => {
      const file = record(change);
      return nonBlank(file?.path ?? file?.file ?? file?.filename ?? change);
    }).filter(Boolean);
    if (paths.length) return paths.join('\n');
  }
  const byPath = record(changes);
  if (byPath) return Object.keys(byPath).join('\n');
  return serialize(item.path ?? item.patch ?? changes);
}

function updateCodexTool(step: TranscriptStep, item: Fields, phase: string): void {
  const status = nonBlank(item.status)?.toLowerCase();
  const exit = item.exit_code;
  const failed = phase === 'failed' || status === 'failed' || status === 'error' || status === 'declined' ||
    item.success === false || item.isError === true || !!item.error || (typeof exit === 'number' && exit !== 0);
  const complete = phase === 'end' || phase === 'completed' || phase === 'done' || exit != null ||
    status === 'completed' || status === 'success' || status === 'succeeded';
  const running = /^(begin|start|started|updated)$/.test(phase) || status === 'in_progress' || status === 'running';
  step.status = failed ? 'failed' : running && !complete ? 'running' : 'completed';
  setField(step, 'tool_input', codexInput(item));
  const result = item.aggregated_output ?? item.output ?? item.result ?? item.stdout ?? item.stderr ?? item.error;
  let output = contentText(result) ?? serialize(result);
  if (typeof exit === 'number') {
    output ??= step.tool_output;
    output = `${output ? `${output}\n` : ''}exit_code: ${exit}`;
  }
  setField(step, 'tool_output', output);
}

export function extractTranscriptSteps(
  engine: InternalEngineKind,
  entries: readonly JobLogEntry[],
  attempts?: readonly JobAttemptRecord[],
): { steps: TranscriptStep[]; truncated: boolean } {
  const steps: TranscriptStep[] = [];
  const byId = new Map<string, TranscriptStep>();
  let truncated = false;
  let attempt = attempts?.length ? 1 : undefined;

  function add(data: Omit<TranscriptStep, 'id'>): TranscriptStep | undefined {
    // Keep consuming results after the cap: they may finish an earlier visible call.
    if (steps.length >= MAX_STEPS) {
      truncated = true;
      return undefined;
    }
    const step: TranscriptStep = { id: `step-${steps.length + 1}`, ...data };
    if (attempt !== undefined) step.attempt = attempt;
    steps.push(step);
    return step;
  }

  function consume(rawEvent: Fields, ts: string): void {
    const codex = engine === 'codex';
    const msg = codex ? record(rawEvent.msg) : undefined;
    const mergedType = msg?.type ?? rawEvent.type;
    const event: Fields = msg
      ? { ...rawEvent, ...msg, ...(mergedType !== undefined ? { type: mergedType } : {}) }
      : rawEvent;
    const eventType = nonBlank(event.type)?.toLowerCase().replace(/[.-]/g, '_');
    if (!eventType) return;
    const wrapped = codex && /^item_(started|updated|completed|failed)$/.test(eventType);
    const item = wrapped ? record(event.item) : event;
    if (!item) return;
    const rawType = wrapped ? nonBlank(item.type)?.toLowerCase() : eventType;
    const suffix = codex && rawType?.match(/_(begin|start|started|updated|end|completed|done|failed)$/);
    const type = suffix ? rawType?.slice(0, -suffix[0].length) : rawType;
    const phase = wrapped ? eventType.slice(5) : suffix ? suffix[1]! : '';
    const ids = (codex
      ? [item.id, item.call_id, item.item_id, item.tool_call_id, event.call_id, event.item_id]
      : [item.callId ?? item.call_id ?? item.id])
      .map(nonBlank).filter((id): id is string => id !== undefined);
    const prior = ids.map(id => byId.get(id)).find(step => step !== undefined);

    if (!codex && type === 'tool_result') {
      if (prior?.kind !== 'tool_call') return;
      prior.status = item.status === 'error' || item.isError === true ? 'failed' : 'completed';
      const result = item.result ?? item.output;
      setField(prior, 'tool_output', contentText(result) ?? serialize(result));
      return;
    }

    const thinking = type === 'thinking' || type === 'reasoning' || (codex && type === 'agent_reasoning');
    if (thinking) {
      const text = contentText(item.text ?? item.summary ?? item.content ?? item.thinking ?? item.reasoning ?? item.delta);
      const step = codex && prior?.kind === 'thinking' ? prior :
        add({ kind: 'thinking', title: codex ? 'Reasoning' : 'Thinking', ts });
      if (!step) return;
      if (text) setField(step, 'summary', text.replace(/\s+/g, ' ').trim());
      if (codex) for (const id of ids) byId.set(id, step);
      return;
    }

    if (codex ? !CODEX_TOOLS.has(type ?? '') && !(wrapped && !type && prior?.kind === 'tool_call') : type !== 'tool_call') return;
    const name = nonBlank(item.tool) ?? nonBlank(item.name) ?? nonBlank(item.tool_name) ?? nonBlank(record(item.invocation)?.tool);
    const tool = name ?? prior?.tool_name ?? type ?? 'tool_call';
    const step = prior?.kind === 'tool_call' ? prior : add({ kind: 'tool_call', title: tool, ts });
    if (!step) return;
    step.title = step.tool_name = tool;
    for (const id of ids) byId.set(id, step);
    if (codex) updateCodexTool(step, item, phase);
    else {
      step.status = 'running';
      setField(step, 'tool_input', serialize(item.input ?? item.arguments));
    }
  }

  // Stable sorting puts a retry marker before events with the same timestamp.
  const time = (row: JobLogEntry | JobAttemptRecord) => Date.parse('ts' in row ? row.ts : row.started_at);
  const timeline = attempts && attempts.length > 1
    ? [...attempts.filter(a => a.attempt >= 2), ...entries].sort((a, b) => time(a) - time(b))
    : entries;
  for (const row of timeline) {
    if ('attempt' in row) {
      attempt = row.attempt;
      byId.clear(); // Item IDs can be reused by the next process.
      add({ kind: 'attempt_switch', ts: row.started_at, title: `Attempt #${row.attempt} (${row.reason})`, status: 'info' });
      continue;
    }
    for (const line of row.text.split(/\r?\n/)) {
      if (!line.trimStart().startsWith('{')) continue;
      try {
        const event = record(JSON.parse(line));
        if (event) consume(event, row.ts);
      } catch { /* Mixed streams can contain malformed, partial or deeply nested JSON. */ }
    }
  }
  return { steps, truncated };
}
