import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import {
  DEFAULT_DAEMON_PORT,
  DEFAULT_IDLE_SHUTDOWN_MS,
  DEFAULT_JOB_TIMEOUT_SEC,
  DEFAULT_LEDGER_RETENTION_DAYS,
  DEFAULT_MAX_NESTING_DEPTH,
  DEFAULT_GLOBAL_MAX_CONCURRENT,
  DEFAULT_STREAM_IDLE_TIMEOUT_SEC,
} from '../shared/constants.js';
import type { IConfigStore } from '../shared/contracts.js';
import { SadockError } from '../shared/errors.js';
import {
  DEFAULT_UI_PREFERENCES,
  parseUiSafeConfigPatch,
  SadockConfigSchema,
  UiSafeConfigSchema,
} from '../shared/schemas/index.js';
import type { AppConfigView, EngineProbeInfo, HomePaths, SadockConfig } from '../shared/types.js';
import { atomicWriteFile } from './fs-atomic.js';
import { ensureHomeDirs } from './home.js';

export function createDefaultConfig(): SadockConfig {
  return SadockConfigSchema.parse({
    config_version: 1,
    language: 'zh-CN',
    global_max_concurrent: DEFAULT_GLOBAL_MAX_CONCURRENT,
    max_nesting_depth: DEFAULT_MAX_NESTING_DEPTH,
    strict_hard_sandbox: false,
    ledger_retention_days: DEFAULT_LEDGER_RETENTION_DAYS,
    default_timeout_sec: DEFAULT_JOB_TIMEOUT_SEC,
    default_stream_idle_timeout_sec: DEFAULT_STREAM_IDLE_TIMEOUT_SEC,
    daemon: {
      preferred_port: DEFAULT_DAEMON_PORT,
      idle_shutdown_ms: DEFAULT_IDLE_SHUTDOWN_MS,
    },
    codex: { default_mode: 'exec' },
    auto_resume: {
      enabled: true,
      max_track_a_rounds: 1,
      max_track_b_retries: 1,
    },
    channels: {},
    allowlist: [],
    ui: { ...DEFAULT_UI_PREFERENCES },
    engines_bin: {},
  });
}

function serializeConfig(config: SadockConfig): string {
  return stringifyYaml(config, { lineWidth: 0 });
}

function backupTimestamp(): string {
  return new Date().toISOString().replaceAll(':', '-').replaceAll('.', '-');
}

export class YamlConfigStore implements IConfigStore {
  public readonly configPath: string;
  private mutex: Promise<void> = Promise.resolve();

  constructor(private readonly homePaths: HomePaths) {
    this.configPath = homePaths.configPath;
  }

  private async withMutex<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.mutex;
    let release!: () => void;
    this.mutex = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  }

  private async loadOrCreate(): Promise<{ config: SadockConfig; raw: string }> {
    await ensureHomeDirs(this.homePaths);
    try {
      const raw = await readFile(this.configPath, 'utf8');
      const parsedRaw = parseYaml(raw);
      const withUiDefaults =
        typeof parsedRaw === 'object' && parsedRaw !== null && !Array.isArray(parsedRaw)
          ? {
              default_timeout_sec: DEFAULT_JOB_TIMEOUT_SEC,
              default_stream_idle_timeout_sec: DEFAULT_STREAM_IDLE_TIMEOUT_SEC,
              ...parsedRaw,
              ui: {
                ...DEFAULT_UI_PREFERENCES,
                ...(typeof (parsedRaw as Record<string, unknown>).ui === 'object' &&
                (parsedRaw as Record<string, unknown>).ui !== null
                  ? ((parsedRaw as Record<string, unknown>).ui as Record<string, unknown>)
                  : {}),
              },
            }
          : parsedRaw;
      const config = SadockConfigSchema.parse(withUiDefaults);
      return { config, raw };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const config = createDefaultConfig();
    const raw = serializeConfig(config);
    await atomicWriteFile(this.configPath, raw);
    return { config, raw };
  }

  public async load(): Promise<SadockConfig> {
    return this.withMutex(async () => (await this.loadOrCreate()).config);
  }

  private async backupCurrent(config: SadockConfig, raw: string): Promise<string> {
    await ensureHomeDirs(this.homePaths);
    const backupPath = join(
      this.homePaths.backupsDir,
      `config.v${config.config_version}.${backupTimestamp()}.yaml`,
    );
    await atomicWriteFile(backupPath, raw);
    return backupPath;
  }

  public async saveUiPatch(
    expectedVersion: number,
    rawPatch: unknown,
  ): Promise<{ config: SadockConfig; backupPath: string }> {
    // Parse before any disk mutation so executable overrides fail closed immediately.
    const patch = parseUiSafeConfigPatch(rawPatch);
    return this.withMutex(async () => {
      const { config: current, raw } = await this.loadOrCreate();
      if (current.config_version !== expectedVersion) {
        throw new SadockError(
          'CONFIG_VERSION_CONFLICT',
          `Config version mismatch: expected ${expectedVersion}, current ${current.config_version}.`,
          { details: { expected_version: expectedVersion, current_version: current.config_version } },
        );
      }
      const backupPath = await this.backupCurrent(current, raw);
      const codex = { ...current.codex, ...patch.codex };
      if (codex.probe_model === null) delete codex.probe_model;
      const next = SadockConfigSchema.parse({
        ...current,
        ...patch,
        config_version: current.config_version + 1,
        default_timeout_sec: patch.default_timeout_sec ?? current.default_timeout_sec ?? DEFAULT_JOB_TIMEOUT_SEC,
        default_stream_idle_timeout_sec:
          patch.default_stream_idle_timeout_sec ??
          current.default_stream_idle_timeout_sec ??
          DEFAULT_STREAM_IDLE_TIMEOUT_SEC,
        daemon: { ...current.daemon, ...(patch.daemon ?? {}) },
        codex,
        auto_resume: { ...current.auto_resume, ...(patch.auto_resume ?? {}) },
        ui: { ...DEFAULT_UI_PREFERENCES, ...(current.ui ?? {}), ...(patch.ui ?? {}) },
        engines_bin: current.engines_bin,
      });
      await atomicWriteFile(this.configPath, serializeConfig(next));
      return { config: next, backupPath };
    });
  }

  public async setEngineBin(engine: 'dsh' | 'codex', binaryPath: string | null): Promise<SadockConfig> {
    return this.withMutex(async () => {
      const { config: current, raw } = await this.loadOrCreate();
      await this.backupCurrent(current, raw);
      const enginesBin = { ...current.engines_bin };
      if (binaryPath === null) delete enginesBin[engine];
      else enginesBin[engine] = binaryPath;
      const next = SadockConfigSchema.parse({
        ...current,
        config_version: current.config_version + 1,
        engines_bin: enginesBin,
      });
      await atomicWriteFile(this.configPath, serializeConfig(next));
      return next;
    });
  }

  public toUiView(config: SadockConfig, engines: EngineProbeInfo[]): AppConfigView {
    const { engines_bin: _enginesBin, ...uiConfig } = config;
    return {
      config: UiSafeConfigSchema.parse(uiConfig),
      engines,
    };
  }
}
