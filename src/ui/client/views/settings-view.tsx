import * as React from 'react';
import { AlertTriangle, Check, LoaderCircle, Plus, Search, Trash2 } from 'lucide-react';
import { MAX_BREAKER_COOLDOWN_MS } from '../../../shared/constants.js';
import type { ViewProps } from '../app.js';
import {
  Badge, BeamSurface, Button, Card, Input, PillSelect, SearchPillInput, SettingRow,
  SettingSection, Slider, StatusDotBadge, Switch, Tabs, TabsList, TabsTrigger,
} from '../components/ui/index.js';
import { BEAM_PALETTE_SWATCHES, cn } from '../lib/utils.js';
import {
  ALL_BEAM_PALETTES,
  type ChannelRule,
  type ModelAllowlistEntry,
  type SettingsSubTab,
  type UiPreferences,
  type UiSafeConfig,
} from '../types.js';

const TABS: readonly SettingsSubTab[] = ['general', 'allowlist', 'channels', 'resilience'];
const MODEL_FIELDS = ['model', 'channel', 'max_effort', 'display_name'] as const;
const RULE_FIELDS = [
  'max_concurrent', 'stream_idle_timeout_sec', 'breaker_threshold', 'breaker_window_sec',
  'breaker_cooldown_sec',
] as const;
const PRESET = 'fragile-relay/*';
type EditorProps = Pick<ViewProps, 'store' | 't'> & { draft: UiSafeConfig };

// Rebase only changed leaves. In particular, editing one rule must not replace
// unrelated channels or the other fields of that rule on the server.
function mergeFields<T extends object>(base: T, local: T, latest: T): T {
  const result = { ...latest };
  const keys = new Set([...Object.keys(base), ...Object.keys(local)] as (keyof T)[]);
  for (const key of keys) {
    const before = base[key];
    const after = local[key];
    if (before === after || JSON.stringify(before) === JSON.stringify(after)) continue;
    if (after === undefined) delete result[key];
    else if (before && after && latest[key] && typeof after === 'object' && !Array.isArray(after)) {
      result[key] = mergeFields(before as T[keyof T] & object, after, latest[key] as T[keyof T] & object);
    } else result[key] = after;
  }
  return result;
}

function mergeConfig(base: UiSafeConfig, local: UiSafeConfig, latest: UiSafeConfig): UiSafeConfig {
  const merged = mergeFields(base, local, latest);
  merged.config_version = latest.config_version;
  // Match model routes rather than array indexes: another window may have
  // inserted or removed rows while this draft was open.
  const remaining = [...local.allowlist];
  const models = [...latest.allowlist];
  for (const original of base.allowlist) {
    const matches = (entry: ModelAllowlistEntry) => entry.engine === original.engine
      && entry.model === original.model && entry.provider === original.provider;
    const index = remaining.findIndex(matches);
    const serverIndex = models.findIndex(matches);
    if (index < 0) {
      if (serverIndex >= 0) models.splice(serverIndex, 1);
      continue;
    }
    const [edited] = remaining.splice(index, 1);
    if (!edited) continue;
    const server = models[serverIndex];
    if (server) models[serverIndex] = mergeFields(original, edited, server);
    else if (JSON.stringify(original) !== JSON.stringify(edited)) models.push(edited);
  }
  return { ...merged, allowlist: [...models, ...remaining] };
}

export function SettingsView({ state, store, t }: ViewProps): React.JSX.Element {
  React.useEffect(() => {
    if (state.configView === null) void store.loadConfig();
  }, [state.configView, store]);

  const base = state.configView?.config;
  const draft = state.configDraft;
  const conflict = state.configConflict;
  const failed = state.autoSaveStatus === 'error' || conflict !== null;
  const saving = state.configSaving || state.autoSaveStatus === 'saving' || state.configDirty;

  async function mergeAndSave() {
    if (!base || !draft || !conflict) return;
    await store.resolveConfigConflictReload();
    store.updateConfigDraft((latest) => mergeConfig(base, draft, latest));
    await store.saveConfigDraft();
  }

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Tabs
          className="max-w-full overflow-x-auto"
          value={state.settingsTab}
          onValueChange={(v) => store.setSettingsTab(v as SettingsSubTab)}
        >
          <TabsList aria-label={t('settings.title')}>
            {TABS.map((tab) => (
              <TabsTrigger key={tab} value={tab} className="px-2.5 text-[11px]">
                {t(`settings.tab.${tab}`)}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
        <div className="ml-auto flex min-w-0 flex-auto flex-wrap items-center justify-end gap-2 sm:flex-initial">
          {base && (
            <div className="flex items-center gap-2" role="status">
              <Badge tone={failed ? 'warning' : saving ? 'primary' : 'success'}>
                {failed ? <AlertTriangle className="size-3" /> : saving
                  ? <LoaderCircle className="size-3 animate-spin" /> : <Check className="size-3" />}
                {t(failed ? 'settings.dirty' : saving ? 'settings.autoSaving' : 'settings.autoSaved')}
              </Badge>
              <span className="text-[11px] tabular-nums text-muted-foreground">
                {t('settings.configVersionValue', { version: base.config_version })}
              </span>
              {failed && !conflict && (
                <Button size="sm" onClick={() => void store.saveConfigDraft()}>{t('common.retry')}</Button>
              )}
            </div>
          )}
          <SearchPillInput
            containerClassName="min-w-0 flex-1 basis-44 sm:w-48 sm:flex-none"
            icon={<Search className="size-3.5" />}
            aria-label={t('settings.search')}
            placeholder={t('settings.searchPlaceholder')}
            value={state.settingsSearch}
            onChange={(event) => store.setSettingsSearch(event.currentTarget.value)}
          />
        </div>
      </div>

      {conflict !== null && (
        <Card role="alert" className="flex items-start gap-3 border-amber-500/35 bg-amber-500/10 p-4 text-xs">
          <AlertTriangle className="size-4 shrink-0 text-amber-600 dark:text-amber-400" />
          <div className="min-w-0 space-y-2">
            <div className="flex flex-wrap items-center gap-2 font-semibold">
              {t('conflict.title')} <Badge tone="warning">{t('conflict.code')}</Badge>
            </div>
            <p className="m-0 leading-relaxed">{t('conflict.message')}</p>
            <div className="text-muted-foreground tabular-nums">
              {t('conflict.latestVersion', { version: conflict.serverConfig.config_version })}
            </div>
            <div className="flex flex-wrap gap-2 pt-1">
              <Button size="sm" onClick={() => void store.resolveConfigConflictReload()}>
                {t('conflict.reloadLatest')}
              </Button>
              <Button size="sm" variant="default" disabled={!base || !draft} onClick={() => void mergeAndSave()}>
                {t('conflict.rebaseSave')}
              </Button>
            </div>
          </div>
        </Card>
      )}

      {draft ? <SettingsSections state={state} store={store} t={t} draft={draft} /> : (
        <Card className="p-6 text-center text-xs text-muted-foreground" role="status">
          {state.lastError
            ? <Button onClick={() => void store.loadConfig()}>{t('settings.reload')}</Button>
            : t('common.loading')}
        </Card>
      )}
    </div>
  );
}

function SettingsSections({ state, store, t, draft }: ViewProps & EditorProps): React.JSX.Element {
  const query = state.settingsSearch.trim().toLowerCase();
  function matches(tab: SettingsSubTab, fields: string[], values: string[] = []) {
    if (!query) return tab === state.settingsTab;
    return [tab, t(`settings.tab.${tab}`), ...values, ...fields.flatMap((field) => [
      field, t(`settings.${field}`), t(`settings.${field}Desc`),
    ])].some((text) => text.toLowerCase().includes(query));
  }

  const appearance = matches('general', ['appearance', 'language', 'theme', 'system', 'light', 'dark'],
    [t('language.zhCN'), t('language.en'), 'zh-CN']);
  const glow = matches('general', ['beamSection', 'beam_enabled', 'beam_palette', 'beam_speed',
    'beamPreviewTitle', 'beamPreviewDesc', 'beamTrialBtn', 'beamPreviewJob',
    ...ALL_BEAM_PALETTES.map((p) => `palette.${p}`)]);
  const allowlist = matches('allowlist', ['allowlist', 'addModel', 'enabled', 'engine', ...MODEL_FIELDS],
    ['dsh', 'codex', ...draft.allowlist.flatMap((entry) => Object.values(entry).map(String))]);
  const channels = matches('channels', ['channelsBreakers', 'channelDescription', 'channelGlob', 'fragileRelayPreset',
    ...RULE_FIELDS, 'fallback_models'], Object.entries(draft.channels).flatMap(([key, rule]) => [key, ...rule.fallback_models ?? []]));
  const concurrency = matches('resilience', ['concurrency', 'global_max_concurrent', 'max_nesting_depth',
    'strict_hard_sandbox', 'ledger_retention_days', 'defaultTimeoutSec', 'defaultStreamIdleTimeoutSec',
    'default_timeout_sec', 'default_stream_idle_timeout_sec']);
  const resume = matches('resilience', ['auto_resume', 'enabled', 'autoResumeEnabledDesc',
    'max_track_a_rounds', 'max_track_b_retries']);
  const codex = matches(
    'resilience',
    ['codex', 'default_mode', 'codexModeDesc', 'modeExec', 'modeAppServer', 'codexProbeModel', 'probe_model'],
    [draft.codex.probe_model ?? ''],
  );
  const daemon = matches('resilience', ['daemon', 'preferred_port', 'idle_shutdown_ms']);

  function numericRow(field: string, value: number, patch: (config: UiSafeConfig, n: number) => UiSafeConfig,
    min = 1, max = Number.MAX_SAFE_INTEGER) {
    const label = t(`settings.${field}`);
    return (
      <SettingRow title={label} description={t(`settings.${field}Desc`)} control={
        <NumberInput label={label} value={value} min={min} max={max}
          onChange={(n) => store.patchConfigImmediate((config) => patch(config, n))} />
      } />
    );
  }

  return (
    <>
      {appearance && (
        <SettingSection title={t('settings.appearance')}>
          <SettingRow title={t('settings.language')} description={t('settings.languageDesc')} control={
            <PillSelect ariaLabel={t('settings.language')} value={state.language}
              onValueChange={(value) => store.setLanguage(value)}
              options={[
                { value: 'zh-CN', label: t('language.zhCN') },
                { value: 'en', label: t('language.en') },
              ]} />
          } />
          <SettingRow title={t('settings.theme')} description={t('settings.themeDesc')} control={
            <PillSelect ariaLabel={t('settings.theme')} value={state.theme}
              onValueChange={(value) => store.setTheme(value)}
              options={[
                { value: 'system', label: t('settings.system') },
                { value: 'light', label: t('settings.light') },
                { value: 'dark', label: t('settings.dark') },
              ]} />
          } />
        </SettingSection>
      )}
      {glow && <BeamSettings state={state} store={store} t={t} />}
      {allowlist && <AllowlistSettings draft={draft} store={store} t={t} />}
      {channels && <ChannelSettings draft={draft} store={store} t={t} />}
      {concurrency && (
        <SettingSection title={t('settings.concurrency')}>
          {numericRow('globalMaxConcurrent', draft.global_max_concurrent,
            (d, n) => ({ ...d, global_max_concurrent: n }), 1, 64)}
          {numericRow('maxNestingDepth', draft.max_nesting_depth,
            (d, n) => ({ ...d, max_nesting_depth: n }), 0)}
          <SettingRow title={t('settings.strictHardSandbox')} description={t('settings.strictHardSandboxDesc')} control={
            <Switch aria-label={t('settings.strictHardSandbox')} checked={draft.strict_hard_sandbox}
              onCheckedChange={(checked) => store.patchConfigImmediate((d) => ({ ...d, strict_hard_sandbox: checked }))} />
          } />
          {numericRow('ledgerRetentionDays', draft.ledger_retention_days,
            (d, n) => ({ ...d, ledger_retention_days: n }))}
          {numericRow('defaultTimeoutSec', draft.default_timeout_sec ?? 1200,
            (d, n) => ({ ...d, default_timeout_sec: n }), 10, 86400)}
          {numericRow('defaultStreamIdleTimeoutSec', draft.default_stream_idle_timeout_sec ?? 300,
            (d, n) => ({ ...d, default_stream_idle_timeout_sec: n }), 10, 3600)}
        </SettingSection>
      )}
      {resume && (
        <SettingSection title={t('settings.autoResume')}>
          <SettingRow title={t('settings.enabled')} description={t('settings.autoResumeEnabledDesc')} control={
            <Switch aria-label={t('settings.autoResume')} checked={draft.auto_resume.enabled}
              onCheckedChange={(enabled) => store.patchConfigImmediate((d) => ({
                ...d, auto_resume: { ...d.auto_resume, enabled },
              }))} />
          } />
          {numericRow('maxTrackARounds', draft.auto_resume.max_track_a_rounds,
            (d, n) => ({ ...d, auto_resume: { ...d.auto_resume, max_track_a_rounds: n } }), 0)}
          {numericRow('maxTrackBRetries', draft.auto_resume.max_track_b_retries,
            (d, n) => ({ ...d, auto_resume: { ...d.auto_resume, max_track_b_retries: n } }), 0)}
        </SettingSection>
      )}
      {codex && (
        <SettingSection title={t('settings.codex')}>
          <SettingRow title={t('settings.defaultMode')} description={t('settings.codexModeDesc')}
            className="[&>div>div:first-child]:min-w-36" control={
              <PillSelect ariaLabel={t('settings.defaultMode')} value={draft.codex.default_mode}
                onValueChange={(default_mode) => store.patchConfigImmediate((d) => ({
                  ...d, codex: { ...d.codex, default_mode },
                }))}
                options={[
                  { value: 'exec', label: t('settings.modeExec') },
                  { value: 'app-server', label: t('settings.modeAppServer') },
                ]} />
            } />
          <SettingRow
            title={t('settings.codexProbeModel')}
            description={t('settings.codexProbeModelDesc')}
            className="[&>div>div:first-child]:min-w-44"
            control={
              <Input
                aria-label={t('settings.codexProbeModel')}
                className="h-8 w-44 font-mono sm:w-56"
                spellCheck={false}
                placeholder={t('settings.codexProbeModelPlaceholder')}
                value={draft.codex.probe_model ?? ''}
                onChange={(event) => {
                  const raw = event.currentTarget.value;
                  store.patchConfigImmediate((d) => {
                    const nextCodex = { ...d.codex };
                    if (raw.trim().length > 0) {
                      nextCodex.probe_model = raw;
                    } else {
                      delete nextCodex.probe_model;
                    }
                    return { ...d, codex: nextCodex };
                  }, 450);
                }}
              />
            }
          />
        </SettingSection>
      )}
      {daemon && (
        <SettingSection title={t('settings.daemon')}>
          {numericRow('preferredPort', draft.daemon.preferred_port,
            (d, n) => ({ ...d, daemon: { ...d.daemon, preferred_port: n } }), 1, 65535)}
          {numericRow('idleShutdownMs', draft.daemon.idle_shutdown_ms,
            (d, n) => ({ ...d, daemon: { ...d.daemon, idle_shutdown_ms: n } }))}
        </SettingSection>
      )}
      {![appearance, glow, allowlist, channels, concurrency, resume, codex, daemon].some(Boolean) && (
        <Card role="status" className="p-8 text-center text-xs text-muted-foreground">{t('settings.noMatches')}</Card>
      )}
    </>
  );
}

function BeamSettings({ state, store, t }: ViewProps): React.JSX.Element {
  const [trialActive, setTrialActive] = React.useState(false);
  function patch(changes: Partial<UiPreferences>) {
    store.patchConfigImmediate((d) => ({
      ...d,
      ui: {
        theme: state.theme, beam_enabled: state.beamEnabled, beam_palette: state.beamPalette,
        beam_speed: state.beamSpeed, ...d.ui, ...changes,
      },
    }));
  }

  return (
    <SettingSection title={t('settings.beamSection')}>
      <SettingRow title={t('settings.beamEnabled')} description={t('settings.beamEnabledDesc')} control={
        <Switch aria-label={t('settings.beamEnabled')} checked={state.beamEnabled}
          onCheckedChange={(beam_enabled) => patch({ beam_enabled })} />
      } />
      <SettingRow title={t('settings.beamPalette')} description={t('settings.beamPaletteDesc')}
        className="[&>div>div:first-child]:min-w-48 [&>div>div:last-child]:max-w-full" control={
          <div className="flex flex-wrap gap-1.5" role="group" aria-label={t('settings.beamPalette')}>
            {ALL_BEAM_PALETTES.map((p) => (
              <Button key={p} size="sm" aria-pressed={state.beamPalette === p}
                className={cn('rounded-full px-2', state.beamPalette === p && 'border-primary/50 bg-primary/10 text-primary')}
                onClick={() => patch({ beam_palette: p })}>
                <span aria-hidden="true" className="size-3 rounded-full" style={{ background: BEAM_PALETTE_SWATCHES[p] }} />
                {t(`settings.palette.${p}`)}
              </Button>
            ))}
          </div>
        } />
      <SettingRow title={t('settings.beamSpeed')} description={t('settings.beamSpeedDesc')}
        className="[&>div>div:first-child]:min-w-36" control={
          <>
            <Slider className="w-36 sm:w-48" aria-label={t('settings.beamSpeed')}
              min={0.5} max={2} step={0.1} value={[state.beamSpeed]}
              onValueChange={([speed]) => { if (speed !== undefined) patch({ beam_speed: speed }); }} />
            <span className="w-9 text-right text-xs font-medium tabular-nums">{state.beamSpeed.toFixed(1)}x</span>
          </>
        } />
      <SettingRow title={t('settings.beamPreviewTitle')} description={t('settings.beamPreviewDesc')} control={
        <Button size="pill" aria-pressed={trialActive} onClick={() => setTrialActive((active) => !active)}>
          <span aria-hidden="true">{trialActive ? '■' : '▶'}</span>
          {t(trialActive ? 'settings.beamTrialStop' : 'settings.beamTrialBtn')}
        </Button>
      }>
        <BeamSurface beam="running" enabled={trialActive || state.beamEnabled}
          palette={state.beamPalette} speed={state.beamSpeed} className="rounded-xl">
          <Card className="flex flex-wrap items-center justify-between gap-2 rounded-xl px-4 py-3.5">
            <span className="text-xs font-medium">{t('settings.beamPreviewJob')}</span>
            <StatusDotBadge status="running" label={t('status.running')} />
          </Card>
        </BeamSurface>
      </SettingRow>
    </SettingSection>
  );
}

function NumberInput({ label, value, min = 1, max = Number.MAX_SAFE_INTEGER, onChange, onClear }: {
  label: string;
  value: number | undefined;
  min?: number;
  max?: number;
  onChange: (value: number) => void;
  onClear?: () => void;
}): React.JSX.Element {
  // Keep the field editable while blank or out of range, but never save an invalid number.
  const [text, setText] = React.useState<string | null>(null);
  return (
    <Input type="number" aria-label={label} min={min} max={max} step={1} required={!onClear}
      className={cn('h-8 px-2 tabular-nums invalid:border-destructive', !onClear && 'w-28 text-right')}
      placeholder="—" value={text ?? value ?? ''} onBlur={() => setText(null)}
      onChange={(event) => {
        const input = event.currentTarget;
        setText(input.value);
        if (input.value === '' && !input.validity.badInput) onClear?.();
        else if (input.validity.valid && Number.isSafeInteger(input.valueAsNumber)) onChange(input.valueAsNumber);
      }} />
  );
}

function AllowlistSettings({ draft, store, t }: EditorProps): React.JSX.Element {
  function edit(update: (entries: ModelAllowlistEntry[]) => ModelAllowlistEntry[]) {
    store.patchConfigImmediate((d) => ({ ...d, allowlist: update(d.allowlist) }), 450);
  }

  return (
    <SettingSection title={t('settings.allowlist')} action={
      <Button size="sm" variant="default" onClick={() => edit((entries) => [
        ...entries, { engine: 'dsh', enabled: false, model: 'default' },
      ])}>
        <Plus className="size-3.5" /> {t('settings.addModel')}
      </Button>
    }>
      {draft.allowlist.length === 0 && (
        <p className="m-0 p-5 text-xs text-muted-foreground">{t('settings.noModels')}</p>
      )}
      {draft.allowlist.map((entry, index) => {
        const patch = (change: Partial<ModelAllowlistEntry>) => edit((entries) =>
          entries.map((item, i) => i === index ? { ...item, ...change } : item));
        return (
          <div key={index} role="group" aria-label={`${entry.model} · ${index + 1}`}
            className="flex flex-wrap items-center gap-3 px-4 py-3.5">
            <Switch aria-label={t('settings.enabled')} checked={entry.enabled}
              onCheckedChange={(enabled) => patch({ enabled })} />
            <PillSelect ariaLabel={t('settings.engine')} value={entry.engine} className="h-8 min-w-24"
              onValueChange={(engine) => patch({ engine })}
              options={[
                { value: 'dsh', label: t('engine.dsh') },
                { value: 'codex', label: t('engine.codex') },
              ]} />
            <div className="order-last grid w-full min-w-0 grid-cols-2 gap-2 md:order-none md:flex-1 md:grid-cols-4">
              {MODEL_FIELDS.map((field) => (
                <label key={field} className="min-w-0 space-y-1 text-[11px] text-muted-foreground">
                  <span>{t(`settings.${field}`)}</span>
                  <Input value={entry[field] ?? ''} className="h-8 min-w-0 px-2" spellCheck={false}
                    placeholder={field === 'model' ? 'default' : '—'}
                    onChange={(event) => patch({ [field]: event.currentTarget.value })} />
                </label>
              ))}
            </div>
            <Button className="ml-auto hover:text-destructive" size="iconSm" variant="ghost"
              aria-label={`${t('common.remove')} ${entry.model}`} title={t('common.remove')}
              onClick={() => edit((entries) => entries.filter((_, i) => i !== index))}>
              <Trash2 className="size-3.5" />
            </Button>
          </div>
        );
      })}
    </SettingSection>
  );
}

function ChannelSettings({ draft, store, t }: EditorProps): React.JSX.Element {
  const [pattern, setPattern] = React.useState('');
  const name = pattern.trim();
  const error = ['__proto__', 'constructor', 'prototype'].includes(name)
    ? t('settings.reservedChannel') : Object.hasOwn(draft.channels, name) ? t('settings.channelExists') : null;

  function edit(key: string, change: ChannelRule | null) {
    store.patchConfigImmediate((d) => {
      const channels = { ...d.channels };
      if (change === null) delete channels[key];
      else channels[key] = { ...channels[key], ...change };
      return { ...d, channels };
    }, 450);
  }

  return (
    <div className="space-y-3">
      <SettingSection title={t('settings.channelsBreakers')} description={t('settings.channelDescription')}>
        <div className="flex flex-wrap items-end gap-3 p-4">
          <form className="flex min-w-0 flex-1 basis-72 items-end gap-2" onSubmit={(event) => {
            event.preventDefault();
            if (!name || error) return;
            edit(name, {});
            setPattern('');
          }}>
            <label className="min-w-0 flex-1 space-y-1.5 text-xs font-medium">
              <span>{t('settings.channelGlob')}</span>
              <Input value={pattern} placeholder={t('settings.channelGlobPlaceholder')}
                spellCheck={false} aria-invalid={!!error} onChange={(event) => setPattern(event.currentTarget.value)} />
            </label>
            <Button type="submit" variant="default" disabled={!name || !!error} title={t('settings.addChannel')}>
              <Plus className="size-3.5" /> {t('common.add')}
            </Button>
          </form>
          <Button className="h-auto min-h-8 whitespace-normal text-left" disabled={Object.hasOwn(draft.channels, PRESET)}
            onClick={() => edit(PRESET, { max_concurrent: 2 })}>
            {t('settings.fragileRelayPreset')}
          </Button>
          {error && <span role="alert" className="w-full text-xs text-destructive">{error}</span>}
        </div>
        {!Object.keys(draft.channels).length && (
          <p className="m-0 p-4 text-xs text-muted-foreground">{t('settings.noChannels')}</p>
        )}
      </SettingSection>
      {Object.entries(draft.channels).map(([key, rule]) => (
        <Card key={key} role="group" aria-label={key} className="space-y-3 p-4">
          <div className="flex items-center justify-between gap-3">
            <code className="break-all text-xs font-semibold">{key}</code>
            <Button variant="ghost" size="sm" className="hover:text-destructive" onClick={() => edit(key, null)}>
              <Trash2 className="size-3.5" /> {t('common.remove')}
            </Button>
          </div>
          <div className="grid grid-cols-2 items-end gap-3 sm:grid-cols-3 lg:grid-cols-5">
            {RULE_FIELDS.map((field) => (
              <label key={field} className="min-w-0 space-y-1 text-[11px] text-muted-foreground">
                <span>{t(`settings.${field}`)}</span>
                <NumberInput label={t(`settings.${field}`)} value={rule[field]}
                  max={field === 'breaker_cooldown_sec' ? MAX_BREAKER_COOLDOWN_MS / 1000 : Number.MAX_SAFE_INTEGER}
                  onChange={(n) => edit(key, { [field]: n })} onClear={() => edit(key, { [field]: undefined })} />
              </label>
            ))}
            <FallbackModels label={t('settings.fallbackModels')} models={rule.fallback_models}
              onChange={(fallback_models) => edit(key, { fallback_models })} />
          </div>
        </Card>
      ))}
    </div>
  );
}

function FallbackModels({ label, models, onChange }: {
  label: string;
  models: ChannelRule['fallback_models'];
  onChange: (models: string[]) => void;
}): React.JSX.Element {
  // Retain a trailing comma while typing the next model, even across autosaves.
  const [text, setText] = React.useState<string | null>(null);
  return (
    <label className="col-span-full space-y-1 text-[11px] text-muted-foreground">
      <span>{label}</span>
      <Input value={text ?? models?.join(', ') ?? ''} spellCheck={false} onBlur={() => setText(null)}
        onChange={(event) => {
          const value = event.currentTarget.value;
          setText(value);
          onChange(value.split(',').map((item) => item.trim()).filter(Boolean));
        }} />
    </label>
  );
}
