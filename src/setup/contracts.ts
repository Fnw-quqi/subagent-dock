export const SETUP_TARGET_HOSTS = ['agy', 'codex', 'dsh'] as const;
export type SetupTargetHost = (typeof SETUP_TARGET_HOSTS)[number];

export const MCP_HOST_TOOL_TIMEOUT_SEC = 180;
export const MCP_HOST_TOOL_TIMEOUT_MS = 180_000;

export interface HostPathsConfig {
  readonly agyConfigDir: string;
  readonly codexHomeDir: string;
  readonly dshHomeDir: string;
  readonly sadockHomeDir: string;
  readonly nodeExecPath: string;
  readonly cliEntryPath: string;
  readonly skillSourcePath: string;
  readonly version: string;
}

export type FileActionKind = 'create' | 'update' | 'remove' | 'noop';

export interface FilePlanAction {
  readonly host: SetupTargetHost;
  readonly kind: FileActionKind;
  readonly path: string;
  readonly previewDiff: string;
  readonly nextContent?: string | undefined;
  readonly preserveMode?: number | undefined;
  readonly removeDirIfEmpty?: string | undefined;
}

export interface HostSetupInstaller {
  readonly host: SetupTargetHost;
  planInstall(
    paths: HostPathsConfig,
    options?: { readonly syncOnly?: boolean | undefined },
  ): Promise<readonly FilePlanAction[]>;
  planUninstall(paths: HostPathsConfig): Promise<readonly FilePlanAction[]>;
}

export interface BackupRecordEntry {
  readonly originalPath: string;
  readonly existed: boolean;
  readonly backupFile?: string | undefined;
  readonly mode?: number | undefined;
}

export interface BackupManifest {
  readonly operation: 'setup' | 'uninstall';
  readonly createdAt: string;
  readonly hosts: readonly SetupTargetHost[];
  readonly backupDir: string;
  readonly entries: readonly BackupRecordEntry[];
}

export interface SetupRunOptions {
  readonly hosts?: readonly SetupTargetHost[] | undefined;
  readonly dryRun?: boolean | undefined;
  readonly sync?: boolean | undefined;
  readonly paths?: Partial<HostPathsConfig> | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
}

export interface UninstallRunOptions {
  readonly hosts?: readonly SetupTargetHost[] | undefined;
  readonly dryRun?: boolean | undefined;
  readonly paths?: Partial<HostPathsConfig> | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
}

export interface SetupRunResult {
  readonly operation: 'setup' | 'uninstall';
  readonly dryRun: boolean;
  readonly hosts: readonly SetupTargetHost[];
  readonly paths: HostPathsConfig;
  readonly actions: readonly FilePlanAction[];
  readonly backupDir?: string | undefined;
  readonly summaryLines: readonly string[];
}
