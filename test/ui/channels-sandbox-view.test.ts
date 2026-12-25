import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as esbuild from 'esbuild';
import { I18N_DICTIONARY, createTranslator } from '../../src/ui/client/i18n.js';
import type {
  AppConfigView,
  DashboardState,
  EngineProbeInfo,
  IDashboardStore,
  TranslateFn,
  UiSafeConfig,
} from '../../src/ui/client/types.js';

type ViewName = 'ChannelsView' | 'SettingsView';
type RenderViewFn = (
  name: ViewName,
  props: {
    readonly state: DashboardState;
    readonly store: IDashboardStore;
    readonly t: TranslateFn;
  },
) => string;

function locateRepoRoot(): string {
  let current = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 4; i += 1) {
    if (existsSync(join(current, 'package.json'))) return current;
    current = resolve(current, '..');
  }
  return process.cwd();
}

function baseConfig(probeModel?: string): UiSafeConfig {
  return {
    config_version: 3,
    language: 'zh-CN',
    global_max_concurrent: 12,
    max_nesting_depth: 1,
    strict_hard_sandbox: false,
    ledger_retention_days: 14,
    default_timeout_sec: 1200,
    default_stream_idle_timeout_sec: 300,
    daemon: { preferred_port: 47621, idle_shutdown_ms: 1_800_000 },
    codex: {
      default_mode: 'exec',
      ...(probeModel ? { probe_model: probeModel } : {}),
    },
    auto_resume: { enabled: true, max_track_a_rounds: 2, max_track_b_retries: 2 },
    channels: {},
    allowlist: [],
  };
}

function makeState(codexProbe: EngineProbeInfo, overrides: Partial<DashboardState> = {}): DashboardState {
  const config = baseConfig(overrides.configDraft?.codex.probe_model);
  const dshProbe: EngineProbeInfo = {
    engine: 'dsh',
    available: true,
    version: '1.2.0',
    resolved_bin: '/usr/local/bin/dsh',
    source: 'path',
    readonly_tier: 1,
  };
  const configView: AppConfigView = {
    config,
    engines: [dshProbe, codexProbe],
  };
  return {
    mode: 'web',
    authState: 'authenticated',
    authError: null,
    connectionState: 'live_sse',
    daemonStopReason: null,
    activeTab: 'channels',
    language: 'zh-CN',
    theme: 'system',
    beamEnabled: true,
    beamPalette: 'gemini',
    beamSpeed: 1,
    timeWindow: '24h',
    heatmapMetric: 'jobs',
    snapshot: null,
    lastError: null,
    searchQuery: '',
    statusFilter: 'all',
    engineFilter: 'all',
    channelFilter: 'all',
    batchFilter: 'all',
    actionInFlight: null,
    actionFeedback: null,
    inspector: {
      jobId: null,
      entries: [],
      hasMore: false,
      modifiedFiles: [],
      attempts: [],
      loading: false,
      error: null,
    },
    inspectorTab: 'transcript',
    layoutMode: 'full',
    threadDetail: { jobId: null, data: null, loading: false, error: null },
    configView,
    configDraft: config,
    configDirty: false,
    configSaving: false,
    autoSaveStatus: 'idle',
    probingEngines: false,
    verifyingSandbox: false,
    configConflict: null,
    settingsTab: 'resilience',
    settingsSearch: '',
    ...overrides,
  };
}

function noopStore(): IDashboardStore {
  return new Proxy({}, {
    get: () => () => Promise.resolve(false),
  }) as unknown as IDashboardStore;
}

describe('ChannelsView & SettingsView sandbox verification rendering and i18n parity', () => {
  const repoRoot = locateRepoRoot();
  let scratchDir = '';
  let renderView!: RenderViewFn;
  let resolveCodexSandboxStatus!: (probe: EngineProbeInfo | undefined) => string;

  before(async () => {
    scratchDir = mkdtempSync(join(tmpdir(), 'sadock-ui-view-test-'));
    const entry = join(scratchDir, 'entry.ts');
    const outFile = join(scratchDir, 'views.mjs');
    writeFileSync(
      entry,
      [
        `import * as React from 'react';`,
        `import { renderToStaticMarkup } from 'react-dom/server';`,
        `import { ChannelsView, resolveCodexSandboxStatus } from ${JSON.stringify(join(repoRoot, 'src/ui/client/views/channels-view.tsx'))};`,
        `import { SettingsView } from ${JSON.stringify(join(repoRoot, 'src/ui/client/views/settings-view.tsx'))};`,
        `const VIEWS = { ChannelsView, SettingsView };`,
        `export { resolveCodexSandboxStatus };`,
        `export function renderView(name, props) { return renderToStaticMarkup(React.createElement(VIEWS[name], props)); }`,
      ].join('\n'),
      'utf8',
    );
    await esbuild.build({
      absWorkingDir: repoRoot,
      entryPoints: [entry],
      outfile: outFile,
      bundle: true,
      format: 'esm',
      platform: 'node',
      jsx: 'automatic',
      nodePaths: [join(repoRoot, 'node_modules')],
      banner: {
        js: `import { createRequire as __sadockCreateRequire } from 'node:module'; const require = __sadockCreateRequire(import.meta.url);`,
      },
    });
    const mod = await import(pathToFileURL(outFile).href) as {
      renderView: RenderViewFn;
      resolveCodexSandboxStatus: (probe: EngineProbeInfo | undefined) => string;
    };
    renderView = mod.renderView;
    resolveCodexSandboxStatus = mod.resolveCodexSandboxStatus;
  });

  after(() => {
    if (scratchDir) rmSync(scratchDir, { recursive: true, force: true });
  });

  test('renders verified (fresh & cached), unverified, degraded, and in-progress sandbox states in ChannelsView', () => {
    const tZh = createTranslator('zh-CN');
    const tEn = createTranslator('en');
    const store = noopStore();

    // 1. Verified (cached) with probed_at + probe_model
    const cachedVerifiedProbe: EngineProbeInfo = {
      engine: 'codex',
      available: true,
      version: '0.45.0',
      resolved_bin: '/usr/local/bin/codex',
      source: 'path',
      readonly_tier: 1,
      sandbox_verified: true,
      sandbox_cached: true,
      sandbox_probed_at: '2026-01-02T08:15:30.000Z',
      sandbox_probe_model: 'fast-model',
    };
    assert.equal(resolveCodexSandboxStatus(cachedVerifiedProbe), 'verified_cached');
    const cachedHtml = renderView('ChannelsView', {
      state: makeState(cachedVerifiedProbe, { configDraft: baseConfig('model-a') }),
      store,
      t: tZh,
    });
    assert.match(cachedHtml, /data-sandbox-status="verified_cached"/);
    assert.ok(cachedHtml.includes(tZh('channels.sandbox.verifiedCached')));
    assert.ok(cachedHtml.includes('fast-model'));
    assert.ok(cachedHtml.includes(tZh('channels.sandboxVerifyBtn')));
    assert.ok(cachedHtml.includes(tZh('channels.sandboxTempModelUsingSaved', { model: 'model-a' })));

    // 2. Verified (fresh, non-cached)
    const freshVerifiedProbe: EngineProbeInfo = {
      ...cachedVerifiedProbe,
      sandbox_cached: false,
    };
    assert.equal(resolveCodexSandboxStatus(freshVerifiedProbe), 'verified');
    const freshHtml = renderView('ChannelsView', {
      state: makeState(freshVerifiedProbe, { language: 'en' }),
      store,
      t: tEn,
    });
    assert.match(freshHtml, /data-sandbox-status="verified"/);
    assert.ok(freshHtml.includes(tEn('channels.sandbox.verified')));

    // 3. Unverified (cache miss, never probed)
    const unverifiedProbe: EngineProbeInfo = {
      engine: 'codex',
      available: true,
      version: '0.45.0',
      resolved_bin: '/usr/local/bin/codex',
      source: 'path',
      readonly_tier: 3,
      sandbox_verified: false,
      sandbox_cached: false,
    };
    assert.equal(resolveCodexSandboxStatus(unverifiedProbe), 'unverified');
    const unverifiedHtml = renderView('ChannelsView', {
      state: makeState(unverifiedProbe),
      store,
      t: tZh,
    });
    assert.match(unverifiedHtml, /data-sandbox-status="unverified"/);
    assert.ok(unverifiedHtml.includes(tZh('channels.sandbox.unverified')));

    // 4. Degraded with sandbox_warning alert bar
    const degradedProbe: EngineProbeInfo = {
      engine: 'codex',
      available: true,
      version: '0.45.0',
      resolved_bin: '/usr/local/bin/codex',
      source: 'path',
      readonly_tier: 3,
      sandbox_verified: false,
      sandbox_cached: false,
      sandbox_probed_at: '2026-01-02T09:00:00.000Z',
      sandbox_warning: 'Sandbox write refusal was not observed on round 2.',
    };
    assert.equal(resolveCodexSandboxStatus(degradedProbe), 'degraded');
    const degradedHtml = renderView('ChannelsView', {
      state: makeState(degradedProbe),
      store,
      t: tZh,
    });
    assert.match(degradedHtml, /data-sandbox-status="degraded"/);
    assert.ok(degradedHtml.includes(tZh('channels.sandbox.degraded')));
    assert.ok(degradedHtml.includes('role="alert"'));
    assert.ok(degradedHtml.includes('Sandbox write refusal was not observed on round 2.'));

    // 5. Verifying in progress state shows spinner label & async background hint
    const verifyingHtml = renderView('ChannelsView', {
      state: makeState(unverifiedProbe, { verifyingSandbox: true }),
      store,
      t: tZh,
    });
    assert.ok(verifyingHtml.includes(tZh('channels.sandboxVerifying')));
    assert.ok(verifyingHtml.includes(tZh('channels.sandboxVerifyingHint')));
  });

  test('renders Codex probe_model input with neutral placeholder in SettingsView', () => {
    const tEn = createTranslator('en');
    const store = noopStore();
    const codexProbe: EngineProbeInfo = {
      engine: 'codex',
      available: true,
      source: 'path',
      readonly_tier: 1,
      sandbox_verified: true,
    };
    const html = renderView('SettingsView', {
      state: makeState(codexProbe, {
        activeTab: 'settings',
        language: 'en',
        settingsTab: 'resilience',
        configDraft: baseConfig('model-a'),
      }),
      store,
      t: tEn,
    });
    assert.ok(html.includes(tEn('settings.codexProbeModel')));
    assert.ok(html.includes(tEn('settings.codexProbeModelPlaceholder')));
    assert.ok(html.includes('value="model-a"'));
  });

  test('zh-CN and en dictionaries include all sandbox and probe_model keys with matching parameters', () => {
    const requiredKeys = [
      'channels.sandboxTitle',
      'channels.sandbox.verified',
      'channels.sandbox.verifiedCached',
      'channels.sandbox.unverified',
      'channels.sandbox.degraded',
      'channels.sandboxProbedAt',
      'channels.sandboxProbeModel',
      'channels.sandboxVerifyBtn',
      'channels.sandboxVerifying',
      'channels.sandboxVerifyingHint',
      'channels.sandboxTempModelLabel',
      'channels.sandboxTempModelPlaceholder',
      'channels.sandboxTempModelUsingSaved',
      'action.done.verify_sandbox_passed',
      'error.verify_sandbox_degraded',
      'settings.codexProbeModel',
      'settings.codexProbeModelDesc',
      'settings.codexProbeModelPlaceholder',
    ] as const;

    assert.deepEqual(
      Object.keys(I18N_DICTIONARY['zh-CN']).sort(),
      Object.keys(I18N_DICTIONARY.en).sort(),
    );

    for (const key of requiredKeys) {
      const zh = I18N_DICTIONARY['zh-CN'][key];
      const en = I18N_DICTIONARY.en[key];
      assert.ok(typeof zh === 'string' && zh.trim().length > 0, `missing zh-CN key: ${key}`);
      assert.ok(typeof en === 'string' && en.trim().length > 0, `missing en key: ${key}`);
    }

    assert.ok(
      createTranslator('zh-CN')('channels.sandboxTempModelUsingSaved', { model: 'fast-model' }).includes('fast-model'),
    );
    assert.ok(
      createTranslator('en')('channels.sandboxTempModelUsingSaved', { model: 'fast-model' }).includes('fast-model'),
    );
  });
});
