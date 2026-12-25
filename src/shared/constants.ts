export const PACKAGE_NAME = 'subagent-dock';
export const CLI_NAME = 'sadock';
export const VERSION = '0.1.1';

export const DEFAULT_HOME_DIRNAME = '.subagent-dock';
export const ENV_SADOCK_HOME = 'SADOCK_HOME';
export const ENV_SUBAGENT_DEPTH = 'SUBAGENT_DEPTH';
export const ENV_SUBAGENT_PARENT_JOB = 'SUBAGENT_PARENT_JOB';
export const ENV_SUBAGENT_CAP_TOKEN = 'SUBAGENT_CAP_TOKEN';
export const ENV_DSH_BIN = 'DSH_BIN';
export const ENV_CODEX_BIN = 'CODEX_BIN';

export const DEFAULT_DAEMON_HOST = '127.0.0.1';
export const DEFAULT_DAEMON_PORT = 47621;
export const DEFAULT_IDLE_SHUTDOWN_MS = 30 * 60 * 1000;
export const DEFAULT_LAUNCH_CODE_TTL_MS = 60_000;

export const MAX_BACKOFF_R_BUDGET_MS = 180_000;
export const DEFAULT_BREAKER_THRESHOLD = 2;
export const DEFAULT_BREAKER_WINDOW_MS = 5 * 60_000;
export const DEFAULT_BREAKER_COOLDOWN_MS = 60_000;
export const MAX_BREAKER_COOLDOWN_MS = 60 * 60_000;
export const DEFAULT_CONTENTION_RETRY_DELAY_MS = 5_000;
export const DEFAULT_JOB_TIMEOUT_SEC = 1_200;
export const DEFAULT_STREAM_IDLE_TIMEOUT_SEC = 300;
export const DEFAULT_LAUNCH_STAGGER_MIN_MS = 150;
export const DEFAULT_LAUNCH_STAGGER_MAX_MS = 250;

export const DEFAULT_GLOBAL_MAX_CONCURRENT = 12;
export const DEFAULT_MAX_BATCH_ITEMS = 12;
export const DEFAULT_MAX_NESTING_DEPTH = 1;
export const DEFAULT_LEDGER_RETENTION_DAYS = 14;

export const MAX_STRUCTURED_CONTENT_BYTES = 128 * 1024;
export const MAX_DASHBOARD_PAYLOAD_BYTES = 32 * 1024;

export const HOST_KINDS = ['agy', 'codex', 'dsh', 'legacy'] as const;
export type HostKind = (typeof HOST_KINDS)[number];

export const HOST_WAIT_CEILINGS_SEC: Readonly<Record<HostKind, number>> = {
  agy: 150,
  codex: 150,
  dsh: 150,
  legacy: 45,
};

export const DAEMON_TOKEN_HEADER = 'x-sadock-token';
export const DASHBOARD_RESOURCE_URI = 'ui://subagent-dock/dashboard.html';
export const DASHBOARD_RESOURCE_MIME = 'text/html;profile=mcp-app';

export const CONFIG_FILENAME = 'config.yaml';
export const DAEMON_STATE_FILENAME = 'daemon.json';
export const DAEMON_LOCK_FILENAME = 'daemon.lock';
export const DAEMON_TOKEN_FILENAME = 'daemon.token';
export const LEDGER_DIRNAME = 'ledger';
export const BACKUPS_DIRNAME = 'backups';
