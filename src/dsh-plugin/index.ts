export const DSH_UI_PLUGIN_PACKAGE_NAME = 'dsh-plugin-subagent-dock';
export const DSH_UI_PLUGIN_ENTRY_ID = 'subagent-dock-ui';

export interface BuildDshPluginBundleOptions {
  readonly version: string;
  readonly nodeExecPath: string;
  readonly cliEntryPath: string;
}

// Only the Node half needs to know where sadock is installed. The profile's
// separate MCP connector owns the executable path and the stdio transport.
function hostSource(cliEntryPath: string): string {
  return `import { readFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const name = 'subagent-dock-host';
export const inject = ['connection'];

const entry = ${JSON.stringify(cliEntryPath)};
const cliEntryPath = isAbsolute(entry) ? entry : resolve(dirname(fileURLToPath(import.meta.url)), entry);
const distDir = dirname(cliEntryPath);
const tools = new Map([
  ['app_snapshot', (client, args) => client.appSnapshot(args)],
  ['app_thread_detail', (client, args) => client.appThreadDetail(args)],
  ['app_job_logs', (client, args) => client.appJobLogs(args)],
  ['app_job_action', (client, args) => client.appJobAction(args)],
  ['app_get_config', (client) => client.appGetConfig()],
  ['app_save_config', (client, args) => client.appSaveConfig(args)],
  ['app_probe_engines', (client, args) => client.appProbeEngines(args)],
]);

async function connect() {
  const { ensureDaemonRunning } = await import(pathToFileURL(join(distDir, 'daemon', 'launcher.js')).href);
  return ensureDaemonRunning({ cliEntryPath });
}

export function apply(ctx) {
  // Share the resilient client across polls, but allow retry after a failed launch.
  let clientPromise;
  ctx.effect(() => ctx.connection.rpc.intercept('/api',
    (endpoint) => endpoint === 'subagent-dock/html' || endpoint === 'subagent-dock/tool',
    async (endpoint, payload, signal) => {
      try {
        if (endpoint === 'subagent-dock/html') {
          const html = await readFile(join(distDir, 'ui', 'dashboard.html'), { encoding: 'utf8', signal });
          return { ok: true, value: { html } };
        }
        const invoke = tools.get(payload?.name);
        if (endpoint !== 'subagent-dock/tool' || !invoke) {
          return { ok: false, error: { code: 'INVALID_REQUEST', message: 'Unsupported Subagent Dock tool', details: {} } };
        }
        signal?.throwIfAborted();
        clientPromise ??= connect().catch((err) => {
          clientPromise = undefined;
          throw err;
        });
        const client = await clientPromise;
        signal?.throwIfAborted();
        const result = await invoke(client, payload.arguments ?? {});
        return { ok: true, value: { structuredContent: result } };
      } catch (err) {
        return { ok: false, error: {
          code: err?.code || 'INTERNAL_ERROR', message: err?.message || String(err), details: {},
        } };
      }
    }), '${DSH_UI_PLUGIN_PACKAGE_NAME}.rpc');
}
`;
}

const CLIENT_SOURCE = `window.__ModuleLoader__.load({
  id: '${DSH_UI_PLUGIN_PACKAGE_NAME}',
  factory: (require) => {
    'use strict';
    const React = require('react');
    const exports = {};
    exports.name = 'subagent-dock-client';
    exports.inject = ['connection', 'locale', 'slots', 'sidebarRight', 'sidebarRightTabs'];

    function SubagentDockIcon({ size = 20, className, style }) {
      return React.createElement('svg', {
        width: size, height: size, className, style, viewBox: '0 0 24 24', 'aria-hidden': true,
        fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round',
      }, React.createElement('path', { d: 'M4 5v5h16V5M12 5v10M3 15v5h18v-5' }),
      ...[4, 12, 20].map((cx) => React.createElement('circle', { key: cx, cx, cy: 4, r: 1.5 })));
    }

    function detectTheme() {
      const root = document.documentElement;
      const theme = root.dataset.theme;
      if (theme === 'dark' || theme === 'light') return theme;
      if (root.classList.contains('dark')) return 'dark';
      if (root.classList.contains('light')) return 'light';
      const scheme = root.style.colorScheme;
      if (scheme === 'dark' || scheme === 'light') return scheme;
      return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
    }

    function mountBridge(ctx, iframeRef, signal) {
      // A scripts-only srcDoc has an opaque origin. Bind requests and replies
      // to this exact frame instead of trusting a shared origin string.
      async function onMessage(event) {
        if (!event.source || event.source !== iframeRef.current?.contentWindow) return;
        const { jsonrpc, id, method, params } = event.data ?? {};
        if (jsonrpc !== '2.0' || typeof method !== 'string' ||
            (typeof id !== 'string' && typeof id !== 'number')) return;
        function reply(response) {
          if (!signal.aborted && event.source === iframeRef.current?.contentWindow) {
            event.source.postMessage({ jsonrpc: '2.0', id, ...response }, '*');
          }
        }
        if (method === 'ui/initialize') {
          reply({ result: {
            protocolVersion: params?.protocolVersion || '2025-03-26',
            hostInfo: { name: 'DeepSeek Harness', version: '0.3.0' },
            hostCapabilities: { serverTools: {}, openLinks: {} },
            hostContext: { theme: detectTheme(), platform: 'web', displayMode: 'inline' },
          } });
        } else if (method === 'ping') {
          reply({ result: {} });
        } else if (method === 'tools/call') {
          try {
            const response = await ctx.connection.rpc.call('/api', 'subagent-dock/tool', {
              name: params?.name, arguments: params?.arguments ?? {},
            });
            if (!response.ok) throw response.error;
            const { structuredContent } = response.value;
            reply({ result: { content: [{ type: 'text', text: JSON.stringify(structuredContent) }], structuredContent } });
          } catch (err) {
            const text = JSON.stringify({ code: err?.code || 'INTERNAL_ERROR', message: err?.message || String(err) });
            reply({ result: { isError: true, content: [{ type: 'text', text }] } });
          }
        } else {
          reply({ error: { code: -32601, message: 'Method not found' } });
        }
      }
      const observer = new MutationObserver(() => {
        iframeRef.current?.contentWindow?.postMessage({
          jsonrpc: '2.0', method: 'ui/notifications/host-context-changed', params: { theme: detectTheme() },
        }, '*');
      });
      observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'data-theme', 'style'] });
      window.addEventListener('message', onMessage);
      return () => {
        window.removeEventListener('message', onMessage);
        observer.disconnect();
      };
    }

    exports.apply = function apply(ctx) {
      ctx.effect(() => ctx.locale.register('subagentDock', {
        zh: {
          title: 'Subagent Dock', guideTitle: '子代理看板', guideDesc: '查看实时任务、日志与引擎状态',
          loading: '正在加载子代理看板…', loadError: '无法加载子代理看板', noSession: '请先打开一个会话',
        },
        en: {
          title: 'Subagent Dock', guideTitle: 'Subagent Dock', guideDesc: 'Monitor live jobs, logs and engine health',
          loading: 'Loading Subagent Dock…', loadError: 'Could not load Subagent Dock', noSession: 'Open a session first',
        },
      }), 'subagent-dock.locale');
      const t = ctx.locale.bind('subagentDock');
      ctx.effect(() => ctx.sidebarRightTabs.register({
        id: '${DSH_UI_PLUGIN_PACKAGE_NAME}', kind: 'subagent-dock', multiple: false, priority: 'normal',
        title: () => t('title'),
        guide: [{
          id: 'open', commandId: 'subagentDock.open', order: 45,
          title: () => t('guideTitle'), description: () => t('guideDesc'), icon: SubagentDockIcon,
        }],
      }), 'subagent-dock.tab');
      ctx.inject?.(['shortcuts'], (ctx) => {
        ctx.effect(() => ctx.shortcuts.register({
          id: 'subagentDock.open', label: () => t('guideTitle'), defaults: {},
          regions: ['page', 'editable', 'terminal'], modals: [],
          resolve: ({ target: element }) => {
            const target = ctx.sidebarRight.commandTarget(element);
            if (target === undefined) return { status: 'blocked', reason: t('noSession') };
            return { status: 'handled', run: () => ctx.sidebarRight.openTabFromTarget('subagent-dock', target) };
          },
        }), 'subagent-dock.shortcut');
      });

      function Dashboard() {
        const iframeRef = React.useRef(null);
        const [html, setHtml] = React.useState('');
        const [error, setError] = React.useState('');
        React.useEffect(() => {
          const controller = new AbortController();
          const { signal } = controller;
          // Listen before rendering srcDoc so even an immediate initialize arrives.
          const unmount = mountBridge(ctx, iframeRef, signal);
          ctx.connection.rpc.call('/api', 'subagent-dock/html', {}, signal).then((response) => {
            if (!response.ok) throw response.error;
            if (!signal.aborted) setHtml(response.value.html);
          }).catch((err) => {
            if (!signal.aborted) setError(err?.message || String(err));
          });
          return () => {
            controller.abort();
            unmount();
          };
        }, []);
        if (error) return React.createElement('div', { role: 'alert' }, t('loadError') + ': ' + error);
        if (!html) return React.createElement('div', { role: 'status' }, t('loading'));
        return React.createElement('iframe', {
          ref: iframeRef, srcDoc: html, sandbox: 'allow-scripts', title: 'Subagent Dock',
          style: { width: '100%', height: '100%', border: '0', display: 'block' },
        });
      }

      ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
        name: 'sidebar.right.pane.tab', key: '${DSH_UI_PLUGIN_PACKAGE_NAME}', locale: 'subagentDock',
      }, Dashboard)), 'subagent-dock.body');
      ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register({
        name: 'sidebar.right.pane.tab.title', key: '${DSH_UI_PLUGIN_PACKAGE_NAME}', locale: 'subagentDock',
      }, () => t('title'))), 'subagent-dock.title');
    };
    return exports;
  },
});
`;

/** Shared by setup (with the installed CLI path) and the distributable template. */
export function buildDshPluginBundleFiles(options: BuildDshPluginBundleOptions): Readonly<Record<string, string>> {
  const manifest = {
    name: DSH_UI_PLUGIN_PACKAGE_NAME,
    version: options.version,
    type: 'module',
    main: './lib/index.js',
    exports: { '.': './lib/index.js', './client': './lib/client.js', './package.json': './package.json' },
    dsh: {
      manifestVersion: 1,
      title: { en: 'Subagent Dock', zh: 'Subagent Dock 子代理看板' },
      description: {
        en: 'Resilient multi-engine subagent orchestrator and live right-sidebar companion dashboard.',
        zh: '多引擎子代理高可靠编排中枢与右侧栏实时伴随看板。',
      },
      bundle: { patch: './cordis.patch.yml' },
      client: {
        platform: 'web',
        inject: [
          '@deepseek-ai/dsh-client-connection',
          '@deepseek-ai/dsh-client-locale',
          '@deepseek-ai/dsh-client-ui-slots',
          '@deepseek-ai/dsh-client-ui-sidebar-right',
        ],
      },
    },
  };
  return {
    'package.json': JSON.stringify(manifest, null, 2) + '\n',
    'cordis.patch.yml': `- insert:\n    - id: ${DSH_UI_PLUGIN_ENTRY_ID}\n      name: ${DSH_UI_PLUGIN_PACKAGE_NAME}\n`,
    'lib/index.js': hostSource(options.cliEntryPath),
    'lib/client.js': CLIENT_SOURCE,
  };
}
