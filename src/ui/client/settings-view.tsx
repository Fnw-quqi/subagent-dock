import type { JSX } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { I18N_DICTIONARY, t as i18nTranslate } from './i18n.js';
import { BeamSurface, CopyCmdBox, TierBadge } from './primitives.js';
import type {
  ChannelRule,
  DashboardState,
  IDashboardStore,
  ModelAllowlistEntry,
  ReadonlyTier,
  TranslateFn,
  UiSafeConfig,
} from './types.js';

type RecordValue = Record<string, unknown>;

const RESERVED_CHANNELS = new Set(['__proto__', 'constructor', 'prototype']);

function isRecord(value: unknown): value is RecordValue {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function textValue(value: unknown, fallback = ''): string {
  return typeof value === 'string' && value.length > 0 ? value : fallback;
}

function resolveTranslator(lang: DashboardState['language'], t: TranslateFn): TranslateFn {
  return (key, params) => {
    const value = t(key, params);
    return value && value !== key ? value : i18nTranslate(lang, key, params);
  };
}

function configRecord(config: UiSafeConfig): RecordValue {
  return config as unknown as RecordValue;
}

function updateConfig(
  store: IDashboardStore,
  mutate: (draft: RecordValue) => RecordValue,
): void {
  store.updateConfigDraft((draft) => mutate(configRecord(draft)) as unknown as UiSafeConfig);
}

function setNumber(store: IDashboardStore, key: string, value: number): void {
  updateConfig(store, (draft) => ({ ...draft, [key]: value }));
}

function setNestedValue(store: IDashboardStore, parentKey: string, key: string, value: unknown): void {
  updateConfig(store, (draft) => {
    const current = isRecord(draft[parentKey]) ? draft[parentKey] : {};
    return { ...draft, [parentKey]: { ...current, [key]: value } };
  });
}

function getModelKey(config: RecordValue): string {
  for (const key of ['model_allowlist', 'models', 'allowlist', 'modelAllowlist']) {
    if (Array.isArray(config[key])) return key;
  }
  return 'model_allowlist';
}

function getConfigVersion(state: DashboardState, unavailable: string): string {
  const view = state.configView as unknown as RecordValue | null;
  const nestedConfig = view && isRecord(view.config) ? view.config : null;
  const value = view?.config_version ?? nestedConfig?.config_version ?? view?.version;
  return typeof value === 'number' || typeof value === 'string' ? String(value) : unavailable;
}

function getLatestConfigVersion(state: DashboardState, unavailable: string): string {
  const conflict = state.configConflict;
  if (!conflict) return unavailable;
  const candidates: unknown[] = [
    (conflict as unknown as RecordValue).config_version,
    (conflict as unknown as RecordValue).latest_config_version,
    (conflict as unknown as RecordValue).latestConfigVersion,
    (conflict as unknown as RecordValue).current_config_version,
    (conflict.serverConfig as unknown as RecordValue).config_version,
    (conflict.serverConfig as unknown as RecordValue).version,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'number' || typeof candidate === 'string') return String(candidate);
  }
  const match = conflict.message.match(/(?:config_version|latest\s+version|current\s+version)\s*[:=]?\s*(\d+)/i);
  return match?.[1] ?? unavailable;
}

function mergeChangedValues(base: unknown, changed: unknown, latest: unknown): unknown {
  if (JSON.stringify(base) === JSON.stringify(changed)) return latest;
  if (!isRecord(base) || !isRecord(changed) || !isRecord(latest)) return changed;
  const result: RecordValue = { ...latest };
  for (const key of Object.keys(base)) {
    if (RESERVED_CHANNELS.has(key)) continue;
    if (!Object.prototype.hasOwnProperty.call(changed, key)) {
      delete result[key];
    } else if (!Object.prototype.hasOwnProperty.call(base, key) ||
      JSON.stringify(base[key]) !== JSON.stringify(changed[key])) {
      result[key] = mergeChangedValues(base[key], changed[key], latest[key]);
    }
  }
  for (const key of Object.keys(changed)) {
    if (RESERVED_CHANNELS.has(key) || Object.prototype.hasOwnProperty.call(base, key)) continue;
    result[key] = changed[key];
  }
  return result;
}

function readEngineInfo(state: DashboardState, engine: 'dsh' | 'codex'): RecordValue {
  const view = state.configView as unknown as RecordValue | null;
  if (!view) return {};
  const nestedConfig = isRecord(view.config) ? view.config : {};
  for (const groupRecord of [view, nestedConfig]) {
    for (const key of ['engine_probes', 'engines', 'probes', 'engine_status', 'probe_results']) {
      const group = groupRecord[key];
      if (isRecord(group) && isRecord(group[engine])) return group[engine];
      if (Array.isArray(group)) {
        const match = group.find((item) => isRecord(item) &&
          (item.engine === engine || item.kind === engine || item.id === engine));
        if (isRecord(match)) return match;
      }
    }
    if (isRecord(groupRecord[engine])) return groupRecord[engine] as RecordValue;
  }
  return {};
}

function formatProbeSource(
  lang: DashboardState['language'],
  tr: TranslateFn,
  rawSource: unknown,
  unavailable: string,
): string {
  const source = textValue(rawSource);
  if (!source) return unavailable;
  const key = `settings.source.${source}`;
  return I18N_DICTIONARY[lang][key] ? tr(key) : source;
}

function shellArgument(path: string): string {
  if (/^[A-Za-z0-9_./-]+$/.test(path)) return path;
  return `'${path.replace(/'/g, `'\\''`)}'`;
}

function numberField(props: {
  label: string;
  value: unknown;
  min?: number;
  max?: number;
  onChange: (value: number) => void;
}): JSX.Element {
  const value = typeof props.value === 'number' ? props.value : 0;
  return (
    <label class="sd-setting-field">
      <span>{props.label}</span>
      <input type="number" value={value}
        {...(props.min !== undefined ? { min: props.min } : {})}
        {...(props.max !== undefined ? { max: props.max } : {})}
        onInput={(event) => {
          const next = Number(event.currentTarget.value);
          if (Number.isFinite(next)) props.onChange(next);
        }} />
    </label>
  );
}

export function SettingsView({ state, store, t }: {
  state: DashboardState;
  store: IDashboardStore;
  t: TranslateFn;
}): JSX.Element {
  const [newChannel, setNewChannel] = useState('');
  const [channelError, setChannelError] = useState('');
  const tr = resolveTranslator(state.language, t);
  const unavailable = tr('common.unavailable');

  useEffect(() => {
    if (state.configView === null) void store.loadConfig();
  }, [state.configView, store]);

  const draft = state.configDraft ? configRecord(state.configDraft) : null;
  const query = state.settingsSearch.trim().toLocaleLowerCase();
  const matches = (text: string) => !query || text.toLocaleLowerCase().includes(query);
  const channels = draft && isRecord(draft.channels) ? draft.channels as Record<string, ChannelRule> : {};
  const channelEntries = Object.entries(channels).filter(([name]) => !RESERVED_CHANNELS.has(name));
  const modelKey = draft ? getModelKey(draft) : 'model_allowlist';
  const models = draft && Array.isArray(draft[modelKey]) ? draft[modelKey] as ModelAllowlistEntry[] : [];
  const version = getConfigVersion(state, unavailable);

  function updateChannel(name: string, field: string, value: unknown): void {
    if (RESERVED_CHANNELS.has(name)) return;
    updateConfig(store, (current) => {
      const existing = isRecord(current.channels) ? current.channels : {};
      const rule = isRecord(existing[name]) ? existing[name] : {};
      return { ...current, channels: { ...existing, [name]: { ...rule, [field]: value } } };
    });
  }

  function addChannel(name: string, maxConcurrent?: number): void {
    const key = name.trim();
    if (!key) return;
    if (RESERVED_CHANNELS.has(key)) {
      setChannelError(tr('settings.reservedChannel'));
      return;
    }
    if (Object.prototype.hasOwnProperty.call(channels, key) && maxConcurrent === undefined) {
      setChannelError(tr('settings.channelExists'));
      return;
    }
    setChannelError('');
    updateConfig(store, (current) => {
      const existing = isRecord(current.channels) ? current.channels : {};
      const oldRule = isRecord(existing[key]) ? existing[key] : {};
      const defaultRule = {
        max_concurrent: 4,
        stream_idle_timeout_sec: 120,
        breaker_threshold: 3,
        breaker_window_sec: 60,
        breaker_cooldown_sec: 60,
        fallback_models: [],
      } as unknown as ChannelRule;
      return {
        ...current,
        channels: {
          ...existing,
          [key]: {
            ...defaultRule,
            ...oldRule,
            ...(maxConcurrent === undefined ? {} : { max_concurrent: maxConcurrent }),
          },
        },
      };
    });
    if (maxConcurrent === undefined) setNewChannel('');
  }

  function removeChannel(name: string): void {
    if (RESERVED_CHANNELS.has(name)) return;
    updateConfig(store, (current) => {
      if (!isRecord(current.channels)) return current;
      const nextChannels = { ...current.channels };
      delete nextChannels[name];
      return { ...current, channels: nextChannels };
    });
  }

  function updateModel(index: number, field: string, value: unknown): void {
    updateConfig(store, (current) => {
      const rows = Array.isArray(current[modelKey]) ? [...current[modelKey] as unknown[]] : [];
      const row = rows[index];
      if (!isRecord(row)) return current;
      const nextRow: RecordValue = { ...row };
      if (
        typeof value === 'string' &&
        value.trim().length === 0 &&
        field !== 'model' &&
        field !== 'engine'
      ) {
        delete nextRow[field];
      } else {
        nextRow[field] = value;
      }
      rows[index] = nextRow;
      return { ...current, [modelKey]: rows };
    });
  }

  function addModel(): void {
    updateConfig(store, (current) => {
      const rows = Array.isArray(current[modelKey]) ? [...current[modelKey] as unknown[]] : [];
      const template = isRecord(rows[0]) ? rows[0] : {};
      const engine = template.engine === 'codex' ? 'codex' : 'dsh';
      const entry: ModelAllowlistEntry = {
        engine,
        model: 'auto/gpt-6.3-astra',
        enabled: true,
        max_effort: 'max',
      };
      return { ...current, [modelKey]: [...rows, entry] };
    });
  }

  function removeModel(index: number): void {
    updateConfig(store, (current) => {
      const rows = Array.isArray(current[modelKey]) ? current[modelKey] as unknown[] : [];
      return { ...current, [modelKey]: rows.filter((_, rowIndex) => rowIndex !== index) };
    });
  }

  async function rebaseAndSave(): Promise<void> {
    const conflict = state.configConflict;
    const editedDraft = state.configDraft;
    const ancestorConfig = state.configView?.config;
    if (!conflict || !editedDraft) return;
    await store.resolveConfigConflictReload();
    const latestDraft = store.getState().configDraft;
    if (!latestDraft) return;
    const baseForMerge = ancestorConfig ?? latestDraft;
    const mergedRaw = mergeChangedValues(baseForMerge, editedDraft, latestDraft) as UiSafeConfig;
    const merged: UiSafeConfig = {
      ...mergedRaw,
      config_version: latestDraft.config_version,
    };
    store.updateConfigDraft(() => merged);
    await store.saveConfigDraft();
  }

  const enginesSectionMatches = matches([
    'dsh codex engines probe allowlist model whitelist 引擎 探测 白名单 模型 推理强度',
    tr('settings.enginesAllowlist'), tr('settings.engines'), tr('settings.allowlist'),
    tr('settings.maxEffort'), tr('settings.displayName'),
    ...models.map((entry) => JSON.stringify(entry)),
    JSON.stringify(readEngineInfo(state, 'dsh')), JSON.stringify(readEngineInfo(state, 'codex')),
  ].join(' '));
  const channelsSectionMatches = matches([
    'channels circuit breakers max concurrent fallback models fragile-relay 通道 熔断 并发 备用模型 超时',
    tr('settings.channelsBreakers'), tr('settings.channels'), JSON.stringify(channels),
  ].join(' '));
  const resilienceSectionMatches = matches([
    'global concurrency nesting sandbox ledger auto resume codex daemon port shutdown 全局并发 嵌套 沙箱 账本 保留 自动续跑 守护进程 端口 休眠',
    tr('settings.resilienceDaemon'),
    tr('settings.globalMaxConcurrent'),
    tr('settings.maxNestingDepth'),
    tr('settings.strictHardSandbox'),
    tr('settings.ledgerRetentionDays'),
    tr('settings.autoResume'), tr('settings.codex'),
    tr('settings.daemon'), JSON.stringify(draft ?? {}),
  ].join(' '));

  return (
    <section class="sd-settings" aria-label={tr('settings.title')}>
      <header class="sd-settings-header">
        <div>
          <h1>{tr('settings.title')}</h1>
          <p>{tr('settings.subtitle')}</p>
        </div>
        <label class="sd-settings-search">
          <span>{tr('settings.search')}</span>
          <input type="search" value={state.settingsSearch}
            placeholder={tr('settings.searchPlaceholder')}
            onInput={(event) => store.setSettingsSearch(event.currentTarget.value)} />
        </label>
      </header>

      {state.configConflict !== null && (
        <div class="sd-conflict-banner" role="alert">
          <div>
            <strong>{tr('conflict.title')}</strong>
            <code>{tr('conflict.code')}</code>
            <p>{tr('conflict.message')}</p>
            <span>{tr('conflict.latestVersion', {
              version: getLatestConfigVersion(state, unavailable),
            })}</span>
          </div>
          <div class="sd-conflict-actions">
            <button type="button" class="sd-btn" onClick={() => void store.resolveConfigConflictReload()}>
              {tr('conflict.reloadLatest')}
            </button>
            <button type="button" class="sd-btn sd-btn-primary" onClick={() => void rebaseAndSave()}>
              {tr('conflict.rebaseSave')}
            </button>
          </div>
        </div>
      )}

      {!draft ? (
        <p class="sd-muted" role="status">{tr('common.loading')}</p>
      ) : (
        <div class="sd-settings-sections">
          {enginesSectionMatches && (
            <BeamSurface className="sd-settings-card sd-settings-engines">
              <section>
                <header class="sd-settings-card-heading">
                  <div>
                    <h2>{tr('settings.enginesAllowlist')}</h2>
                    <p>{tr('settings.engineDetectionDescription')}</p>
                  </div>
                  <button type="button" class="sd-btn" disabled={state.probingEngines}
                    onClick={() => void store.probeEnginesNow()}>
                    {state.probingEngines ? tr('settings.probing') : tr('settings.probe')}
                  </button>
                </header>
                <div class="sd-engine-grid">
                  {(['dsh', 'codex'] as const).map((engine) => {
                    const info = readEngineInfo(state, engine);
                    const resolvedBin = textValue(info.resolved_bin);
                    const isAvailable = typeof info.available === 'boolean'
                      ? info.available
                      : typeof info.ok === 'boolean' ? info.ok : Boolean(resolvedBin);
                    const tier = (info.readonly_tier ?? info.tier ?? 1) as ReadonlyTier;
                    const path = resolvedBin || `/abs/path/to/${engine}`;
                    const engineLabel = engine === 'dsh' ? tr('engine.dsh') : tr('engine.codex');
                    return (
                      <article class="sd-engine-card" key={engine}>
                        <div class="sd-engine-title">
                          <h3>{engineLabel}</h3>
                          <span class="sd-badge" data-tone={isAvailable ? 'ok' : 'warn'}>
                            {isAvailable ? tr('settings.available') : tr('settings.unavailable')}
                          </span>
                        </div>
                        <div class="sd-engine-meta">
                          <span>{tr('settings.version')}: {textValue(info.version, unavailable)}</span>
                          <span>{tr('settings.source')}: {formatProbeSource(state.language, tr, info.source, unavailable)}</span>
                          <TierBadge tier={tier} label={tr(`tier.${tier}`)} />
                        </div>
                        <label class="sd-setting-field sd-readonly-path">
                          <span>{tr('settings.resolvedBin')}</span>
                          <code dir="ltr">{resolvedBin || tr('settings.notDetected')}</code>
                        </label>
                        <CopyCmdBox command={`sadock config set-bin ${engine} ${shellArgument(path)}`}
                          copyLabel={tr('common.copy')}
                          copiedLabel={tr('common.copied')} />
                      </article>
                    );
                  })}
                </div>

                {(matches([
                  'model allowlist whitelist 模型 白名单',
                  tr('settings.allowlist'),
                  tr('settings.maxEffort'),
                  tr('settings.displayName'),
                  tr('settings.channel'),
                ].join(' ')) || models.some((entry) => matches(JSON.stringify(entry)))) && (
                  <section class="sd-settings-subsection">
                    <header class="sd-settings-card-heading">
                      <h3>{tr('settings.allowlist')}</h3>
                      <button type="button" class="sd-btn" onClick={addModel}>{tr('settings.addModel')}</button>
                    </header>
                    <div class="sd-model-list">
                      {models.map((entry, index) => {
                        const row = entry as unknown as RecordValue;
                        const modelName = textValue(row.model ?? row.name ?? row.id);
                        const rowMatch = matches([
                          modelName, textValue(row.provider), textValue(row.channel),
                          textValue(row.display_name), textValue(row.max_effort), String(row.enabled ?? ''),
                          tr('settings.channel'), tr('settings.maxEffort'), tr('settings.displayName'),
                        ].join(' '));
                        if (!rowMatch) return null;
                        return (
                          <article class="sd-model-row" key={`${modelName}-${index}`}>
                            <label class="sd-setting-field sd-setting-toggle">
                              <span>{tr('settings.enabled')}</span>
                              <input type="checkbox" checked={row.enabled !== false}
                                onChange={(event) => updateModel(index, 'enabled', event.currentTarget.checked)} />
                            </label>
                            <label class="sd-setting-field">
                              <span>{tr('settings.model')}</span>
                              <input type="text" value={modelName}
                                onInput={(event) => updateModel(index, 'model', event.currentTarget.value)} />
                            </label>
                            <label class="sd-setting-field">
                              <span>{tr('settings.channel')}</span>
                              <input type="text" value={textValue(row.channel)}
                                onInput={(event) => updateModel(index, 'channel', event.currentTarget.value)} />
                            </label>
                            <label class="sd-setting-field">
                              <span>{tr('settings.maxEffort')}</span>
                              <input type="text" value={textValue(row.max_effort)}
                                onInput={(event) => updateModel(index, 'max_effort', event.currentTarget.value)} />
                            </label>
                            <label class="sd-setting-field">
                              <span>{tr('settings.displayName')}</span>
                              <input type="text" value={textValue(row.display_name)}
                                onInput={(event) => updateModel(index, 'display_name', event.currentTarget.value)} />
                            </label>
                            <button type="button" class="sd-btn sd-btn-danger" onClick={() => removeModel(index)}>
                              {tr('common.remove')}
                            </button>
                          </article>
                        );
                      })}
                      {models.length === 0 && <p class="sd-muted">{tr('settings.noModels')}</p>}
                    </div>
                  </section>
                )}
              </section>
            </BeamSurface>
          )}

          {channelsSectionMatches && (
            <BeamSurface className="sd-settings-card sd-settings-channels">
              <section>
                <header class="sd-settings-card-heading">
                  <div>
                    <h2>{tr('settings.channelsBreakers')}</h2>
                    <p>{tr('settings.channelDescription')}</p>
                  </div>
                  <button type="button" class="sd-btn" onClick={() => addChannel('fragile-relay/*', 2)}>
                    {tr('settings.fragileRelayPreset')}
                  </button>
                </header>
                <div class="sd-add-channel">
                  <label class="sd-setting-field">
                    <span>{tr('settings.channelGlob')}</span>
                    <input type="text" value={newChannel}
                      placeholder={tr('settings.channelGlobPlaceholder')}
                      onInput={(event) => setNewChannel(event.currentTarget.value)} />
                  </label>
                  <button type="button" class="sd-btn" onClick={() => addChannel(newChannel)}>
                    {tr('settings.addChannel')}
                  </button>
                  {channelError && <span class="sd-field-error" role="alert">{channelError}</span>}
                </div>
                <div class="sd-channel-list">
                  {channelEntries.filter(([name]) => matches([
                    name,
                    JSON.stringify(channels[name]),
                    tr('settings.maxConcurrent'),
                    tr('settings.streamIdleTimeoutSec'),
                    tr('settings.breakerThreshold'),
                    tr('settings.breakerWindowSec'),
                    tr('settings.breakerCooldownSec'),
                    tr('settings.fallbackModels'),
                  ].join(' '))).map(([name, rawRule]) => {
                    const rule = rawRule as unknown as RecordValue;
                    const fallback = Array.isArray(rule.fallback_models)
                      ? rule.fallback_models.filter((item): item is string => typeof item === 'string').join(', ')
                      : textValue(rule.fallback_models);
                    return (
                      <article class="sd-channel-rule" key={name}>
                        <header>
                          <h3><code>{name}</code></h3>
                          <button type="button" class="sd-btn sd-btn-danger" onClick={() => removeChannel(name)}>
                            {tr('common.remove')}
                          </button>
                        </header>
                        <div class="sd-settings-field-grid">
                          {([
                            ['max_concurrent', 'settings.maxConcurrent', 1],
                            ['stream_idle_timeout_sec', 'settings.streamIdleTimeoutSec', 1],
                            ['breaker_threshold', 'settings.breakerThreshold', 1],
                            ['breaker_window_sec', 'settings.breakerWindowSec', 1],
                            ['breaker_cooldown_sec', 'settings.breakerCooldownSec', 1],
                          ] as const).map(([field, key, min]) => (
                            <label class="sd-setting-field" key={field}>
                              <span>{tr(key)}</span>
                              <input type="number" min={min}
                                value={typeof rule[field] === 'number' ? rule[field] as number : 0}
                                onInput={(event) => {
                                  const value = Number(event.currentTarget.value);
                                  if (Number.isFinite(value)) updateChannel(name, field, value);
                                }} />
                            </label>
                          ))}
                          <label class="sd-setting-field sd-setting-wide">
                            <span>{tr('settings.fallbackModels')}</span>
                            <input type="text" value={fallback}
                              onInput={(event) => updateChannel(name, 'fallback_models', event.currentTarget.value
                                .split(',').map((item) => item.trim()).filter(Boolean))} />
                          </label>
                        </div>
                      </article>
                    );
                  })}
                  {channelEntries.length === 0 && <p class="sd-muted">{tr('settings.noChannels')}</p>}
                </div>
              </section>
            </BeamSurface>
          )}

          {resilienceSectionMatches && (
            <BeamSurface className="sd-settings-card sd-settings-resilience">
              <section>
                <header class="sd-settings-card-heading">
                  <div>
                    <h2>{tr('settings.resilienceDaemon')}</h2>
                    <p>{tr('settings.resilienceDescription')}</p>
                  </div>
                </header>
                <div class="sd-settings-field-grid">
                  {numberField({ label: tr('settings.globalMaxConcurrent'),
                    value: draft.global_max_concurrent, min: 1, max: 64,
                    onChange: (value) => setNumber(store, 'global_max_concurrent', Math.max(1, Math.min(64, value))) })}
                  {numberField({ label: tr('settings.maxNestingDepth'),
                    value: draft.max_nesting_depth, min: 0,
                    onChange: (value) => setNumber(store, 'max_nesting_depth', Math.max(0, value)) })}
                  <label class="sd-setting-field sd-setting-toggle">
                    <span>{tr('settings.strictHardSandbox')}</span>
                    <input type="checkbox" checked={draft.strict_hard_sandbox === true}
                      onChange={(event) => updateConfig(store, (current) => ({
                        ...current, strict_hard_sandbox: event.currentTarget.checked,
                      }))} />
                  </label>
                  {numberField({ label: tr('settings.ledgerRetentionDays'),
                    value: draft.ledger_retention_days, min: 0,
                    onChange: (value) => setNumber(store, 'ledger_retention_days', Math.max(0, value)) })}
                </div>

                <section class="sd-settings-subsection">
                  <h3>{tr('settings.autoResume')}</h3>
                  {(() => {
                    const autoResume = isRecord(draft.auto_resume) ? draft.auto_resume : {};
                    return (
                      <div class="sd-settings-field-grid">
                        <label class="sd-setting-field sd-setting-toggle">
                          <span>{tr('settings.enabled')}</span>
                          <input type="checkbox" checked={autoResume.enabled === true}
                            onChange={(event) => setNestedValue(store, 'auto_resume', 'enabled', event.currentTarget.checked)} />
                        </label>
                        {numberField({ label: tr('settings.maxTrackARounds'),
                          value: autoResume.max_track_a_rounds, min: 0,
                          onChange: (value) => setNestedValue(store, 'auto_resume', 'max_track_a_rounds', Math.max(0, value)) })}
                        {numberField({ label: tr('settings.maxTrackBRetries'),
                          value: autoResume.max_track_b_retries, min: 0,
                          onChange: (value) => setNestedValue(store, 'auto_resume', 'max_track_b_retries', Math.max(0, value)) })}
                      </div>
                    );
                  })()}
                </section>

                <section class="sd-settings-subsection">
                  <h3>{tr('settings.codex')}</h3>
                  {(() => {
                    const codex = isRecord(draft.codex) ? draft.codex : {};
                    const mode = codex.default_mode === 'app-server' ? 'app-server' : 'exec';
                    return (
                      <label class="sd-setting-field">
                        <span>{tr('settings.defaultMode')}</span>
                        <select value={mode}
                          onChange={(event) => setNestedValue(store, 'codex', 'default_mode', event.currentTarget.value)}>
                          <option value="exec">{tr('settings.modeExec')}</option>
                          <option value="app-server">{tr('settings.modeAppServer')}</option>
                        </select>
                      </label>
                    );
                  })()}
                </section>

                <section class="sd-settings-subsection">
                  <h3>{tr('settings.daemon')}</h3>
                  {(() => {
                    const daemon = isRecord(draft.daemon) ? draft.daemon : {};
                    return (
                      <div class="sd-settings-field-grid">
                        {numberField({ label: tr('settings.preferredPort'),
                          value: daemon.preferred_port, min: 0, max: 65535,
                          onChange: (value) => setNestedValue(store, 'daemon', 'preferred_port', Math.max(0, Math.min(65535, value))) })}
                        {numberField({ label: tr('settings.idleShutdownMs'),
                          value: daemon.idle_shutdown_ms, min: 0,
                          onChange: (value) => setNestedValue(store, 'daemon', 'idle_shutdown_ms', Math.max(0, value)) })}
                      </div>
                    );
                  })()}
                </section>
              </section>
            </BeamSurface>
          )}
          {!enginesSectionMatches && !channelsSectionMatches && !resilienceSectionMatches && (
            <p class="sd-muted">{tr('settings.noMatches')}</p>
          )}
        </div>
      )}

      <footer class="sd-settings-savebar" style={{ position: 'sticky', bottom: 0, zIndex: 20 }}>
        <div class="sd-save-status">
          <span>{tr('settings.configVersionValue', { version })}</span>
          <span data-dirty={state.configDirty ? 'true' : 'false'}>
            {state.configDirty ? tr('settings.dirty') : tr('settings.saved')}
          </span>
        </div>
        <div class="sd-settings-save-actions">
          <button type="button" class="sd-btn" disabled={!state.configDirty || state.configSaving}
            onClick={() => store.resetConfigDraft()}>{tr('common.reset')}</button>
          <button type="button" class="sd-btn sd-btn-primary" disabled={!state.configDirty || state.configSaving}
            onClick={() => void store.saveConfigDraft()}>
            {state.configSaving ? tr('settings.saving') : tr('common.save')}
          </button>
        </div>
      </footer>
    </section>
  );
}
