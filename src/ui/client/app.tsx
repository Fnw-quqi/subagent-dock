/** @jsxRuntime classic */
/** @jsx h */
import { h, type JSX } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { I18N_DICTIONARY, createTranslator, formatRuntimeMessage } from './i18n.js';
import { CopyCmdBox, CapsuleTabs } from './primitives.js';
import { MonitorView } from './monitor-view.js';
import { SettingsView } from './settings-view.js';
import type { DashboardState, IDashboardStore, TranslateFn, UiLanguage } from './types.js';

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

export function DashboardApp(props: { store: IDashboardStore }): JSX.Element {
  const { store } = props;
  const [state, setState] = useState<DashboardState>(() => store.getState());
  const t = createTranslator(state.language);

  useEffect(() => {
    const unsubscribe = store.subscribe((nextState) => setState(nextState));
    setState(store.getState());
    return unsubscribe;
  }, [store]);
  useEffect(() => {
    document.documentElement.lang = state.language;
    document.documentElement.dataset.sdTheme = state.theme;
  }, [state.language, state.theme]);

  const hostLabel = state.mode === 'agy-mcp' ? t('host.agy') : t('host.web');
  const tabs = [
    { id: 'monitor', label: t('tab.monitor') },
    { id: 'settings', label: t('tab.settings'), ...(state.configDirty ? { badge: '•' } : {}) },
  ];
  const needsCode = state.mode === 'web' && state.authState !== 'authenticated';

  return (
    <div class="sd-app-shell">
      <header class="sd-topbar" style={{ position: 'sticky', top: 0, zIndex: 30 }}>
        <a class="sd-brand" href="#monitor" onClick={(event) => {
          event.preventDefault();
          store.setTab('monitor');
        }}>
          <strong>{t('app.title')}</strong>
          <span>{t('app.subtitle')}</span>
        </a>
        <div class="sd-topbar-status">
          <span class="sd-connection-badge" data-state={state.connectionState}>
            {t(`conn.${state.connectionState}`)}
          </span>
          <span class="sd-host-mode">{hostLabel}</span>
        </div>
        <CapsuleTabs items={tabs} activeId={state.activeTab}
          ariaLabel={t('app.navigation')}
          onSelect={(id) => {
            if (id === 'monitor' || id === 'settings') store.setTab(id);
          }} />
        <div class="sd-topbar-controls">
          <label class="sd-select-control">
            <span>{t('app.language')}</span>
            <select aria-label={t('app.language')} value={state.language}
              onChange={(event) => store.setLanguage(event.currentTarget.value as UiLanguage)}>
              <option value="zh-CN">{t('language.zhCN')}</option>
              <option value="en">{t('language.en')}</option>
            </select>
          </label>
          <label class="sd-select-control">
            <span>{t('app.theme')}</span>
            <select aria-label={t('app.theme')} value={state.theme}
              onChange={(event) => store.setTheme(event.currentTarget.value as DashboardState['theme'])}>
              <option value="system">{t('app.system')}</option>
              <option value="light">{t('app.light')}</option>
              <option value="dark">{t('app.dark')}</option>
            </select>
          </label>
        </div>
      </header>

      {state.connectionState === 'daemon_stopped' && (
        <div class="sd-offline-banner" role="status">
          <div>
            <strong>{t('offline.title')}</strong>
            {state.daemonStopReason && (
              <p>{t('conn.stopReason', { reason: formatStopReason(state.language, t, state.daemonStopReason) })}</p>
            )}
            <p>{t('offline.hint')}</p>
          </div>
          <CopyCmdBox command="sadock ui" copyLabel={t('common.copy')} copiedLabel={t('common.copied')} />
        </div>
      )}

      {needsCode ? (
        <LaunchCodeCard state={state} store={store} t={t} />
      ) : (
        <main class="sd-main-content">
          {state.actionFeedback && (
            <div class={`sd-feedback-banner ${state.actionFeedback.ok ? 'is-success' : 'is-error'}`} role="status">
              <strong>{t('feedback.title')}</strong>
              <span>{t('feedback.message', { message: formatActionFeedback(state.language, t, state.actionFeedback) })}</span>
            </div>
          )}
          {state.lastError && (
            <div class="sd-error-hint" role="alert">
              <strong>{t('common.error')}</strong>
              <span>{t('error.message', { message: formatRuntimeMessage(state.language, state.lastError) })}</span>
            </div>
          )}
          {state.activeTab === 'monitor'
            ? <MonitorView state={state} store={store} t={t} />
            : <SettingsView state={state} store={store} t={t} />}
        </main>
      )}
    </div>
  );
}

function LaunchCodeCard(props: {
  state: DashboardState;
  store: IDashboardStore;
  t: TranslateFn;
}): JSX.Element {
  const { state, store, t } = props;
  const [code, setCode] = useState('');
  return (
    <main class="sd-auth-card">
      <form onSubmit={(event) => {
        event.preventDefault();
        void store.submitLaunchCode(code);
      }}>
        <h1>{t('auth.title')}</h1>
        <p>{t('auth.description')}</p>
        <p>{t('auth.expiryHint')}</p>
        <p>{t('auth.hint')}</p>
        <label class="sd-setting-field">
          <span>{t('auth.launchCode')}</span>
          <input type="password" autoComplete="off" spellcheck={false} value={code}
            placeholder={t('auth.placeholder')}
            onInput={(event) => setCode(event.currentTarget.value)} />
        </label>
        {state.authError && (
          <p class="sd-auth-error" role="alert">
            {t('auth.errorMessage', { message: formatRuntimeMessage(state.language, state.authError) })}
          </p>
        )}
        <button type="submit" class="sd-btn sd-btn-primary" disabled={state.authState === 'exchanging' || !code.trim()}>
          {state.authState === 'exchanging' ? t('auth.exchanging') : t('auth.submit')}
        </button>
      </form>
    </main>
  );
}
