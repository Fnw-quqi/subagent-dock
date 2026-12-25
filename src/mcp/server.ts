import { randomUUID } from 'node:crypto';
import type { Readable, Writable } from 'node:stream';
import { z } from 'zod';
import { McpServer, type ToolCallback } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { registerAppResource, registerAppTool } from '@modelcontextprotocol/ext-apps/server';
import {
  APP_TOOL_SCHEMAS,
  BridgeTrustContextSchema,
  DASHBOARD_RESOURCE_MIME,
  DASHBOARD_RESOURCE_URI,
  DEFAULT_MAX_NESTING_DEPTH,
  ENV_SUBAGENT_CAP_TOKEN,
  ENV_SUBAGENT_DEPTH,
  ENV_SUBAGENT_PARENT_JOB,
  HostKindSchema,
  MCP_TOOL_SCHEMAS,
  PACKAGE_NAME,
  SadockError,
  VERSION,
  createSadockError,
  parseUiSafeConfigPatch,
  toSerializedError,
  type BridgeTrustContext,
  type HostKind,
} from '../shared/index.js';
import {
  DEFAULT_BRIDGE_HEARTBEAT_MS,
  type DashboardHtmlLoader,
  type IDaemonRpcClient,
} from '../daemon/contracts.js';
import {
  formatAppGetConfigResult,
  formatAppJobActionResult,
  formatAppJobLogsResult,
  formatAppProbeEnginesResult,
  formatAppSaveConfigResult,
  formatAppSnapshotResult,
  formatAppThreadDetailResult,
  formatDashboardResult,
  formatDetailResult,
  formatDispatchResult,
  formatListModelsResult,
  formatValidateResult,
  formatWaitResult,
} from './formatters.js';

export const DEFAULT_PROGRESS_HEARTBEAT_MS = 5_000;

const FALLBACK_DASHBOARD_HTML = [
  '<!doctype html>',
  '<html lang="en">',
  '<head><meta charset="utf-8"><title>Subagent Dock</title></head>',
  '<body><main><h1>Subagent Dock</h1><p>Dashboard UI bundle is not loaded.</p></main></body>',
  '</html>',
].join('');

type ToolHandlerExtra = Parameters<ToolCallback<undefined>>[0];
type ExtAppsSchemaInput = Extract<
  NonNullable<Parameters<typeof registerAppTool>[2]['inputSchema']>,
  { readonly '~standard': unknown }
>;

export interface CreateSadockMcpServerOptions {
  readonly host: HostKind;
  readonly client: IDaemonRpcClient;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly loadDashboardHtml?: DashboardHtmlLoader | undefined;
  readonly enableAppTools?: boolean | undefined;
  readonly progressIntervalMs?: number | undefined;
}

export interface BridgeLeaseLoopOptions {
  readonly client: IDaemonRpcClient;
  readonly host: HostKind;
  readonly heartbeatMs?: number | undefined;
  readonly pid?: number | undefined;
}

export interface BridgeLeaseHandle {
  readonly bridgeId: string;
  stop(): Promise<void>;
}

export interface RunSadockMcpStdioOptions extends CreateSadockMcpServerOptions {
  readonly heartbeatMs?: number | undefined;
  readonly pid?: number | undefined;
  readonly stdin?: Readable | undefined;
  readonly stdout?: Writable | undefined;
}

/**
 * Strips top-level ZodEffects wrappers from Zod 3 and input pipes from Zod 4
 * before handing a schema to MCP SDK's `registerTool` / `registerAppTool`.
 * Tool handlers still parse inputs and outputs with the original full schemas.
 */
export function unwrapZodEffects(schema: z.ZodTypeAny): z.ZodTypeAny {
  let current: z.ZodTypeAny = schema;
  for (;;) {
    const definition = (current as unknown as { _def?: Record<string, unknown> })._def;
    if (definition?.typeName === 'ZodEffects' && isZodType(definition.schema)) {
      current = definition.schema;
      continue;
    }
    // Zod 4 represents transforms as pipes. MCP JSON Schema describes the
    // input object, so expose the pipe input when it has a regular shape.
    if (definition?.type === 'pipe' && isZodType(definition.in)) {
      current = definition.in;
      continue;
    }
    break;
  }
  return current;
}

function isZodType(value: unknown): value is z.ZodTypeAny {
  return typeof value === 'object' && value !== null && ('_def' in value || '_zod' in value);
}

function asExtAppsSchema(schema: z.ZodTypeAny): ExtAppsSchemaInput {
  // At runtime registerAppTool delegates directly to McpServer.registerTool,
  // which natively consumes Zod v3 schemas.
  return schema as unknown as ExtAppsSchemaInput;
}

/**
 * Resolves the bridge's recursion trust context strictly from process env.
 * Never reads depth, parent job ID, or capability tokens from MCP tool args.
 * Malformed non-empty `SUBAGENT_DEPTH` values fail closed to `DEFAULT_MAX_NESTING_DEPTH`.
 */
export function resolveBridgeTrustFromEnv(
  host: HostKind,
  env?: NodeJS.ProcessEnv,
): BridgeTrustContext {
  const validHost = HostKindSchema.parse(host);
  const source = env ?? process.env;

  const rawDepth = source[ENV_SUBAGENT_DEPTH];
  let envDepth = 0;
  if (rawDepth !== undefined && rawDepth !== '') {
    if (/^\d+$/.test(rawDepth)) {
      const parsed = Number(rawDepth);
      envDepth =
        Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : DEFAULT_MAX_NESTING_DEPTH;
    } else {
      envDepth = DEFAULT_MAX_NESTING_DEPTH;
    }
  }

  const rawParent = source[ENV_SUBAGENT_PARENT_JOB];
  const parentJobId =
    rawParent !== undefined && rawParent.trim().length > 0 ? rawParent.trim() : undefined;

  const rawCapToken = source[ENV_SUBAGENT_CAP_TOKEN];
  const capabilityToken =
    rawCapToken !== undefined && rawCapToken.trim().length > 0 ? rawCapToken.trim() : undefined;

  return BridgeTrustContextSchema.parse({
    host: validHost,
    env_depth: envDepth,
    ...(parentJobId !== undefined ? { env_parent_job_id: parentJobId } : {}),
    ...(capabilityToken !== undefined ? { capability_token: capabilityToken } : {}),
  });
}

function formatZodErrorMessage(err: z.ZodError): string {
  return err.issues
    .map((issue) => {
      const path = issue.path.length > 0 ? `${issue.path.join('.')}: ` : '';
      return `${path}${issue.message}`;
    })
    .join('; ');
}

function parseToolInput<T>(schema: z.ZodType<T>, rawArgs: unknown): T {
  try {
    return schema.parse(rawArgs ?? {});
  } catch (err) {
    if (err instanceof SadockError) throw err;
    if (err instanceof z.ZodError) {
      const message = formatZodErrorMessage(err);
      const code =
        message.includes('Writable tasks') && message.includes('overlap:')
          ? 'WRITE_SET_CONFLICT'
          : 'INVALID_ARGUMENT';
      throw createSadockError(code, message, {
        details: { issues: err.issues },
        cause: err,
      });
    }
    throw createSadockError(
      'INVALID_ARGUMENT',
      err instanceof Error ? err.message : String(err),
      { cause: err },
    );
  }
}

function parseToolOutput<T>(schema: z.ZodType<T>, rawResult: unknown): T {
  try {
    return schema.parse(rawResult);
  } catch (err) {
    if (err instanceof SadockError) throw err;
    if (err instanceof z.ZodError) {
      throw createSadockError('INTERNAL_ERROR', formatZodErrorMessage(err), {
        details: { issues: err.issues },
        cause: err,
      });
    }
    throw createSadockError(
      'INTERNAL_ERROR',
      err instanceof Error ? err.message : String(err),
      { cause: err },
    );
  }
}

function toToolErrorResult(err: unknown): CallToolResult {
  const normalized =
    err instanceof z.ZodError
      ? createSadockError('INVALID_ARGUMENT', formatZodErrorMessage(err), {
          details: { issues: err.issues },
          cause: err,
        })
      : err;
  return {
    isError: true,
    content: [
      {
        type: 'text',
        text: JSON.stringify(toSerializedError(normalized).error),
      },
    ],
  };
}

async function runToolSafely(
  extra: ToolHandlerExtra,
  fn: () => Promise<CallToolResult>,
): Promise<CallToolResult> {
  try {
    return await fn();
  } catch (err) {
    if (extra.signal?.aborted) {
      throw err;
    }
    return toToolErrorResult(err);
  }
}

async function withProgressHeartbeat<T>(
  extra: ToolHandlerExtra,
  options: {
    startMessage: string;
    tickMessage: (elapsedSec: number) => string;
    intervalMs: number;
  },
  work: () => Promise<T>,
): Promise<T> {
  const progressToken = extra._meta?.progressToken;
  if (progressToken === undefined || extra.signal.aborted) {
    return work();
  }

  let stopped = false;
  let progress = 0;
  const startedAt = Date.now();

  const emit = async (message: string): Promise<void> => {
    if (stopped || extra.signal.aborted) return;
    progress += 1;
    try {
      await extra.sendNotification({
        method: 'notifications/progress',
        params: {
          progressToken,
          progress,
          message,
        },
      });
    } catch {
      // Progress notifications are best-effort and must not disrupt RPC execution.
    }
  };

  const onAbort = (): void => {
    stopped = true;
  };
  extra.signal.addEventListener('abort', onAbort, { once: true });

  await emit(options.startMessage);

  const intervalMs = options.intervalMs > 0 ? options.intervalMs : DEFAULT_PROGRESS_HEARTBEAT_MS;
  const timer = setInterval(() => {
    if (stopped || extra.signal.aborted) return;
    const elapsedSec = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
    void emit(options.tickMessage(elapsedSec));
  }, intervalMs);
  timer.unref();

  try {
    return await work();
  } finally {
    stopped = true;
    clearInterval(timer);
    extra.signal.removeEventListener('abort', onAbort);
  }
}

export function createSadockMcpServer(options: CreateSadockMcpServerOptions): McpServer {
  const trust = resolveBridgeTrustFromEnv(options.host, options.env);
  const enableAppTools = options.enableAppTools ?? options.host === 'agy';
  const progressIntervalMs = options.progressIntervalMs ?? DEFAULT_PROGRESS_HEARTBEAT_MS;
  const loadDashboardHtml: DashboardHtmlLoader =
    options.loadDashboardHtml ?? (async () => FALLBACK_DASHBOARD_HTML);

  const server = new McpServer({
    name: PACKAGE_NAME,
    version: VERSION,
  });

  // 1. sadock_list_models
  server.registerTool(
    'sadock_list_models',
    {
      title: 'List Subagent Models',
      description:
        'Probe and list allowlisted models, engine availability, read-only sandbox tiers, quotas, and channel breaker states.',
      inputSchema: unwrapZodEffects(MCP_TOOL_SCHEMAS.sadock_list_models.input),
      outputSchema: unwrapZodEffects(MCP_TOOL_SCHEMAS.sadock_list_models.output),
    },
    (args, extra) =>
      runToolSafely(extra, async () => {
        const parsed = parseToolInput(MCP_TOOL_SCHEMAS.sadock_list_models.input, args);
        const raw = await options.client.listModels(parsed);
        const validated = parseToolOutput(MCP_TOOL_SCHEMAS.sadock_list_models.output, raw);
        return formatListModelsResult(validated);
      }),
  );

  // 2. sadock_validate
  server.registerTool(
    'sadock_validate',
    {
      title: 'Validate Subagent Batch',
      description:
        'Zero-side-effect preflight validation for batch tasks, write-set exclusivity, and idempotency state.',
      inputSchema: unwrapZodEffects(MCP_TOOL_SCHEMAS.sadock_validate.input),
      outputSchema: unwrapZodEffects(MCP_TOOL_SCHEMAS.sadock_validate.output),
    },
    (args, extra) =>
      runToolSafely(extra, async () => {
        const parsed = parseToolInput(MCP_TOOL_SCHEMAS.sadock_validate.input, args);
        const raw = await options.client.validate(parsed);
        const validated = parseToolOutput(MCP_TOOL_SCHEMAS.sadock_validate.output, raw);
        return formatValidateResult(validated);
      }),
  );

  // 3. sadock_dispatch
  server.registerTool(
    'sadock_dispatch',
    {
      title: 'Dispatch Subagents',
      description:
        'Atomically admit and dispatch 1-12 heterogeneous subagent tasks and wait up to the host-clamped timeout.',
      inputSchema: unwrapZodEffects(MCP_TOOL_SCHEMAS.sadock_dispatch.input),
      outputSchema: unwrapZodEffects(MCP_TOOL_SCHEMAS.sadock_dispatch.output),
    },
    (args, extra) =>
      runToolSafely(extra, async () => {
        const parsed = parseToolInput(MCP_TOOL_SCHEMAS.sadock_dispatch.input, args);
        const raw = await withProgressHeartbeat(
          extra,
          {
            startMessage: `Dispatching ${parsed.tasks.length} subagent task(s)...`,
            tickMessage: (elapsedSec) =>
              `Waiting on ${parsed.tasks.length} dispatched subagent task(s) (${elapsedSec}s elapsed)...`,
            intervalMs: progressIntervalMs,
          },
          () => options.client.dispatchInternal({ ...parsed, trust }, extra.signal),
        );
        const validated = parseToolOutput(MCP_TOOL_SCHEMAS.sadock_dispatch.output, raw);
        return formatDispatchResult(validated);
      }),
  );

  // 4. sadock_wait
  server.registerTool(
    'sadock_wait',
    {
      title: 'Wait or Cancel Subagents',
      description:
        'Incrementally wait for running subagent jobs or explicitly cancel them (cancel: true). Client RPC cancellation never cancels background jobs.',
      inputSchema: unwrapZodEffects(MCP_TOOL_SCHEMAS.sadock_wait.input),
      outputSchema: unwrapZodEffects(MCP_TOOL_SCHEMAS.sadock_wait.output),
    },
    (args, extra) =>
      runToolSafely(extra, async () => {
        const parsed = parseToolInput(MCP_TOOL_SCHEMAS.sadock_wait.input, args);
        const raw = await withProgressHeartbeat(
          extra,
          {
            startMessage: parsed.cancel
              ? `Cancelling ${parsed.job_ids.length} subagent job(s)...`
              : `Waiting on ${parsed.job_ids.length} subagent job(s)...`,
            tickMessage: (elapsedSec) =>
              `Still waiting on ${parsed.job_ids.length} subagent job(s) (${elapsedSec}s elapsed)...`,
            intervalMs: progressIntervalMs,
          },
          () => options.client.waitInternal({ ...parsed, trust }, extra.signal),
        );
        const validated = parseToolOutput(MCP_TOOL_SCHEMAS.sadock_wait.output, raw);
        return formatWaitResult(validated);
      }),
  );

  // 5. sadock_detail
  server.registerTool(
    'sadock_detail',
    {
      title: 'Inspect Subagent Detail',
      description:
        'Fetch cursor-paginated logs, full final answer, attempt trace, and modified files for a subagent job.',
      inputSchema: unwrapZodEffects(MCP_TOOL_SCHEMAS.sadock_detail.input),
      outputSchema: unwrapZodEffects(MCP_TOOL_SCHEMAS.sadock_detail.output),
    },
    (args, extra) =>
      runToolSafely(extra, async () => {
        const parsed = parseToolInput(MCP_TOOL_SCHEMAS.sadock_detail.input, args);
        const raw = await options.client.detail(parsed);
        const validated = parseToolOutput(MCP_TOOL_SCHEMAS.sadock_detail.output, raw);
        return formatDetailResult(validated);
      }),
  );

  // 6. sadock_dashboard (host-adaptive registration)
  const dashboardHandler = (args: unknown, extra: ToolHandlerExtra): Promise<CallToolResult> =>
    runToolSafely(extra, async () => {
      const parsed = parseToolInput(MCP_TOOL_SCHEMAS.sadock_dashboard.input, args);
      const raw = await options.client.dashboard(parsed);
      const validated = parseToolOutput(MCP_TOOL_SCHEMAS.sadock_dashboard.output, raw);
      return formatDashboardResult(validated);
    });

  if (enableAppTools) {
    registerAppTool(
      server,
      'sadock_dashboard',
      {
        title: 'Subagent Dock Dashboard',
        description:
          'Open or inspect the Subagent Dock dashboard summary (bare loopback URL, zero auth tokens).',
        inputSchema: asExtAppsSchema(unwrapZodEffects(MCP_TOOL_SCHEMAS.sadock_dashboard.input)),
        outputSchema: asExtAppsSchema(unwrapZodEffects(MCP_TOOL_SCHEMAS.sadock_dashboard.output)),
        _meta: {
          ui: {
            resourceUri: DASHBOARD_RESOURCE_URI,
          },
          'com.google.antigravity/ui': {
            entrypoints: [
              { type: 'aux_pane', title: 'Subagent Dock', hideFloatingComposer: true },
              { type: 'global', title: 'Subagent Dock' },
            ],
          },
        },
      },
      dashboardHandler,
    );

    registerAppResource(
      server,
      'Subagent Dock Dashboard',
      DASHBOARD_RESOURCE_URI,
      {
        description: 'Subagent Dock interactive monitor and visual settings dashboard.',
        mimeType: DASHBOARD_RESOURCE_MIME,
      },
      async () => {
        const html = await loadDashboardHtml();
        return {
          contents: [
            {
              uri: DASHBOARD_RESOURCE_URI,
              mimeType: DASHBOARD_RESOURCE_MIME,
              text: html,
            },
          ],
        };
      },
    );

    const appOnlyMeta = { ui: { visibility: ['app'] as ('model' | 'app')[] } };

    // App-only tool 1: app_snapshot
    registerAppTool(
      server,
      'app_snapshot',
      {
        title: 'App Snapshot',
        description: 'Incremental dashboard state snapshot (app-only).',
        inputSchema: asExtAppsSchema(unwrapZodEffects(APP_TOOL_SCHEMAS.app_snapshot.input)),
        outputSchema: asExtAppsSchema(unwrapZodEffects(APP_TOOL_SCHEMAS.app_snapshot.output)),
        _meta: appOnlyMeta,
      },
      (args: unknown, extra: ToolHandlerExtra) =>
        runToolSafely(extra, async () => {
          const parsed = parseToolInput(APP_TOOL_SCHEMAS.app_snapshot.input, args);
          const raw = await options.client.appSnapshot(parsed);
          const validated = parseToolOutput(APP_TOOL_SCHEMAS.app_snapshot.output, raw);
          return formatAppSnapshotResult(validated);
        }),
    );

    // App-only tool 2: app_job_logs
    registerAppTool(
      server,
      'app_job_logs',
      {
        title: 'App Job Logs',
        description: 'Cursor-paginated live job logs and attempts (app-only).',
        inputSchema: asExtAppsSchema(unwrapZodEffects(APP_TOOL_SCHEMAS.app_job_logs.input)),
        outputSchema: asExtAppsSchema(unwrapZodEffects(APP_TOOL_SCHEMAS.app_job_logs.output)),
        _meta: appOnlyMeta,
      },
      (args: unknown, extra: ToolHandlerExtra) =>
        runToolSafely(extra, async () => {
          const parsed = parseToolInput(APP_TOOL_SCHEMAS.app_job_logs.input, args);
          const raw = await options.client.appJobLogs(parsed);
          const validated = parseToolOutput(APP_TOOL_SCHEMAS.app_job_logs.output, raw);
          return formatAppJobLogsResult(validated);
        }),
    );

    // App-only tool 3: app_job_action
    registerAppTool(
      server,
      'app_job_action',
      {
        title: 'App Job Action',
        description: 'Cancel, retry, or reset circuit breaker from dashboard UI (app-only).',
        inputSchema: asExtAppsSchema(unwrapZodEffects(APP_TOOL_SCHEMAS.app_job_action.input)),
        outputSchema: asExtAppsSchema(unwrapZodEffects(APP_TOOL_SCHEMAS.app_job_action.output)),
        _meta: appOnlyMeta,
      },
      (args: unknown, extra: ToolHandlerExtra) =>
        runToolSafely(extra, async () => {
          const parsed = parseToolInput(APP_TOOL_SCHEMAS.app_job_action.input, args);
          const raw = await options.client.appJobAction(parsed);
          const validated = parseToolOutput(APP_TOOL_SCHEMAS.app_job_action.output, raw);
          return formatAppJobActionResult(validated);
        }),
    );

    // App-only tool 4: app_get_config
    registerAppTool(
      server,
      'app_get_config',
      {
        title: 'App Get Config',
        description: 'Read UI-safe configuration and engine probe statuses (app-only).',
        inputSchema: asExtAppsSchema(unwrapZodEffects(APP_TOOL_SCHEMAS.app_get_config.input)),
        outputSchema: asExtAppsSchema(unwrapZodEffects(APP_TOOL_SCHEMAS.app_get_config.output)),
        _meta: appOnlyMeta,
      },
      (args: unknown, extra: ToolHandlerExtra) =>
        runToolSafely(extra, async () => {
          parseToolInput(APP_TOOL_SCHEMAS.app_get_config.input, args);
          const raw = await options.client.appGetConfig();
          const validated = parseToolOutput(APP_TOOL_SCHEMAS.app_get_config.output, raw);
          return formatAppGetConfigResult(validated);
        }),
    );

    // App-only tool 5: app_save_config
    registerAppTool(
      server,
      'app_save_config',
      {
        title: 'App Save Config',
        description: 'Version-locked save of UI-safe configuration fields (app-only).',
        inputSchema: asExtAppsSchema(unwrapZodEffects(APP_TOOL_SCHEMAS.app_save_config.input)),
        outputSchema: asExtAppsSchema(unwrapZodEffects(APP_TOOL_SCHEMAS.app_save_config.output)),
        _meta: appOnlyMeta,
      },
      (args: unknown, extra: ToolHandlerExtra) =>
        runToolSafely(extra, async () => {
          if (args !== null && typeof args === 'object' && 'patch' in args) {
            parseUiSafeConfigPatch((args as { patch?: unknown }).patch);
          }
          const parsed = parseToolInput(APP_TOOL_SCHEMAS.app_save_config.input, args);
          const raw = await options.client.appSaveConfig(parsed);
          const validated = parseToolOutput(APP_TOOL_SCHEMAS.app_save_config.output, raw);
          return formatAppSaveConfigResult(validated);
        }),
    );

    // App-only tool 6: app_probe_engines
    registerAppTool(
      server,
      'app_probe_engines',
      {
        title: 'App Probe Engines',
        description: 'Probe installed engines (app-only). Sandbox status is cached unless verify_sandbox runs two Codex turns with the optional codex_model.',
        inputSchema: asExtAppsSchema(unwrapZodEffects(APP_TOOL_SCHEMAS.app_probe_engines.input)),
        outputSchema: asExtAppsSchema(unwrapZodEffects(APP_TOOL_SCHEMAS.app_probe_engines.output)),
        _meta: appOnlyMeta,
      },
      (args: unknown, extra: ToolHandlerExtra) =>
        runToolSafely(extra, async () => {
          const parsed = parseToolInput(APP_TOOL_SCHEMAS.app_probe_engines.input, args);
          const runProbe = () => options.client.appProbeEngines(parsed);
          const raw = parsed.verify_sandbox
            ? await withProgressHeartbeat(
                extra,
                {
                  startMessage: 'Verifying Codex read-only sandbox (two-round conformance probe)...',
                  tickMessage: (elapsedSec) => `Codex sandbox verification still running (${elapsedSec}s)...`,
                  intervalMs: progressIntervalMs,
                },
                runProbe,
              )
            : await runProbe();
          const validated = parseToolOutput(APP_TOOL_SCHEMAS.app_probe_engines.output, raw);
          return formatAppProbeEnginesResult(validated);
        }),
    );

    // App-only tool 7: app_thread_detail
    registerAppTool(
      server,
      'app_thread_detail',
      {
        title: 'App Thread Detail',
        description: 'Inspect the ordered turns, transcript steps, retries, and answers for an app thread (app-only).',
        inputSchema: asExtAppsSchema(unwrapZodEffects(APP_TOOL_SCHEMAS.app_thread_detail.input)),
        outputSchema: asExtAppsSchema(unwrapZodEffects(APP_TOOL_SCHEMAS.app_thread_detail.output)),
        _meta: appOnlyMeta,
      },
      (args: unknown, extra: ToolHandlerExtra) =>
        runToolSafely(extra, async () => {
          const parsed = parseToolInput(APP_TOOL_SCHEMAS.app_thread_detail.input, args);
          const raw = await options.client.appThreadDetail(parsed);
          const validated = parseToolOutput(APP_TOOL_SCHEMAS.app_thread_detail.output, raw);
          return formatAppThreadDetailResult(validated);
        }),
    );
  } else {
    server.registerTool(
      'sadock_dashboard',
      {
        title: 'Subagent Dock Dashboard',
        description:
          'Inspect the Subagent Dock dashboard summary and bare loopback Web GUI URL (zero auth tokens).',
        inputSchema: unwrapZodEffects(MCP_TOOL_SCHEMAS.sadock_dashboard.input),
        outputSchema: unwrapZodEffects(MCP_TOOL_SCHEMAS.sadock_dashboard.output),
      },
      dashboardHandler,
    );
  }

  return server;
}

export async function startBridgeLeaseLoop(
  options: BridgeLeaseLoopOptions,
): Promise<BridgeLeaseHandle> {
  const bridgeId = randomUUID();
  const pid = options.pid ?? process.pid;
  const heartbeatMs =
    options.heartbeatMs !== undefined && options.heartbeatMs > 0
      ? options.heartbeatMs
      : DEFAULT_BRIDGE_HEARTBEAT_MS;

  let stopped = false;
  let stopPromise: Promise<void> | undefined;
  let inFlightRenew: Promise<void> | undefined;

  const renewOnce = (): Promise<void> => {
    if (stopped) return Promise.resolve();
    if (inFlightRenew !== undefined) return inFlightRenew;
    const current = (async () => {
      try {
        await options.client.renewBridgeLease({
          bridge_id: bridgeId,
          host: options.host,
          pid,
        });
      } catch {
        // Best-effort heartbeat; next interval or daemon reconnect will recover.
      }
    })().finally(() => {
      if (inFlightRenew === current) {
        inFlightRenew = undefined;
      }
    });
    inFlightRenew = current;
    return current;
  };

  await renewOnce();

  const timer = setInterval(() => {
    void renewOnce();
  }, heartbeatMs);
  timer.unref();

  const stop = (): Promise<void> => {
    if (stopPromise !== undefined) return stopPromise;
    stopped = true;
    clearInterval(timer);
    stopPromise = (async () => {
      if (inFlightRenew !== undefined) {
        await inFlightRenew.catch(() => undefined);
      }
      await options.client.releaseBridgeLease(bridgeId).catch(() => undefined);
    })();
    return stopPromise;
  };

  return { bridgeId, stop };
}

export async function runSadockMcpStdio(options: RunSadockMcpStdioOptions): Promise<void> {
  const stdin = options.stdin ?? process.stdin;
  const stdout = options.stdout ?? process.stdout;
  const server = createSadockMcpServer(options);
  const lease = await startBridgeLeaseLoop({
    client: options.client,
    host: options.host,
    heartbeatMs: options.heartbeatMs,
    pid: options.pid,
  });

  const transport = new StdioServerTransport(stdin, stdout);

  let shutdownPromise: Promise<void> | undefined;
  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  const onStdinEnd = (): void => {
    void shutdown();
  };
  const onSignal = (): void => {
    void shutdown();
  };

  const cleanupListeners = (): void => {
    stdin.off('end', onStdinEnd);
    stdin.off('close', onStdinEnd);
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  };

  const shutdown = (): Promise<void> => {
    if (shutdownPromise !== undefined) return shutdownPromise;
    shutdownPromise = (async () => {
      cleanupListeners();
      try {
        await server.close();
      } catch {
        // Ignore close errors when transport is already torn down.
      } finally {
        await lease.stop();
        resolveDone();
      }
    })();
    return shutdownPromise;
  };

  server.server.onclose = () => {
    void shutdown();
  };

  stdin.once('end', onStdinEnd);
  stdin.once('close', onStdinEnd);
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  try {
    await server.connect(transport);
  } catch (err) {
    await shutdown();
    throw err;
  }

  if (stdin.readableEnded) {
    await shutdown();
  }

  await done;
}
