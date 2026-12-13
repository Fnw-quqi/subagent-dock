import { readFile, stat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DashboardHtmlLoader } from './contracts.js';

export const FALLBACK_DASHBOARD_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light dark">
  <title>Subagent Dock · Sadock Dashboard</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #f6f7f9;
      --card: #ffffff;
      --fg: #111827;
      --muted: #4b5563;
      --subtle: #6b7280;
      --border: rgba(17, 24, 39, 0.12);
      --surface: rgba(17, 24, 39, 0.04);
      --accent: #2563eb;
      --accent-fg: #ffffff;
      --ok-bg: rgba(22, 163, 74, 0.12);
      --ok-fg: #15803d;
      --err-bg: rgba(220, 38, 38, 0.12);
      --err-fg: #b91c1c;
      --info-bg: rgba(37, 99, 235, 0.1);
      --info-fg: #1d4ed8;
      font: 15px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", system-ui, sans-serif;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #0b0f17;
        --card: #111827;
        --fg: #f3f4f6;
        --muted: #9ca3af;
        --subtle: #6b7280;
        --border: rgba(255, 255, 255, 0.12);
        --surface: rgba(255, 255, 255, 0.05);
        --accent: #3b82f6;
        --accent-fg: #ffffff;
        --ok-bg: rgba(34, 197, 94, 0.16);
        --ok-fg: #86efac;
        --err-bg: rgba(248, 113, 113, 0.16);
        --err-fg: #fca5a5;
        --info-bg: rgba(59, 130, 246, 0.16);
        --info-fg: #93c5fd;
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      display: grid;
      place-items: center;
      padding: 2rem 1.25rem;
      background: var(--bg);
      color: var(--fg);
    }
    main {
      width: 100%;
      max-width: 36rem;
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 1rem;
      padding: 1.75rem;
      box-shadow: 0 12px 32px rgba(0, 0, 0, 0.08);
    }
    .eyebrow {
      display: inline-flex;
      align-items: center;
      gap: 0.4rem;
      padding: 0.2rem 0.65rem;
      border-radius: 999px;
      font-size: 0.78rem;
      font-weight: 600;
      letter-spacing: 0.02em;
      background: var(--surface);
      color: var(--muted);
      border: 1px solid var(--border);
    }
    h1 {
      margin: 0.85rem 0 0.25rem;
      font-size: 1.35rem;
      line-height: 1.3;
      letter-spacing: -0.01em;
    }
    .subtitle {
      margin: 0 0 1.25rem;
      font-size: 0.92rem;
      color: var(--muted);
    }
    #status {
      margin: 0 0 1.1rem;
      padding: 0.7rem 0.9rem;
      border-radius: 0.65rem;
      font-size: 0.92rem;
      font-weight: 500;
      min-height: 1.5em;
      background: var(--info-bg);
      color: var(--info-fg);
      border: 1px solid transparent;
    }
    #status[data-tone="ok"] {
      background: var(--ok-bg);
      color: var(--ok-fg);
    }
    #status[data-tone="error"] {
      background: var(--err-bg);
      color: var(--err-fg);
    }
    #status[data-tone="prompt"] {
      background: var(--surface);
      color: var(--fg);
      border-color: var(--border);
    }
    form { margin: 0 0 1.1rem; }
    label {
      display: block;
      font-size: 0.88rem;
      font-weight: 600;
      color: var(--fg);
    }
    input, button {
      display: block;
      width: 100%;
      border-radius: 0.6rem;
      font: inherit;
    }
    input {
      margin-top: 0.5rem;
      padding: 0.68rem 0.8rem;
      border: 1px solid var(--border);
      background: var(--bg);
      color: var(--fg);
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 0.92rem;
    }
    input:focus-visible, button:focus-visible {
      outline: 2px solid var(--accent);
      outline-offset: 2px;
    }
    button {
      margin-top: 0.75rem;
      padding: 0.7rem 1rem;
      border: 0;
      background: var(--accent);
      color: var(--accent-fg);
      font-weight: 600;
      cursor: pointer;
    }
    button:hover { filter: brightness(1.06); }
    .hint {
      margin: 0;
      padding-top: 1rem;
      border-top: 1px solid var(--border);
      font-size: 0.85rem;
      color: var(--muted);
    }
    .hint span {
      display: block;
      margin-top: 0.25rem;
      color: var(--subtle);
    }
    code {
      padding: 0.12rem 0.38rem;
      border-radius: 0.35rem;
      background: var(--surface);
      border: 1px solid var(--border);
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 0.84em;
    }
  </style>
</head>
<body>
  <main>
    <span class="eyebrow">Bootstrap Shell · 应急引导页</span>
    <h1>Subagent Dock · 多引擎子代理调度台</h1>
    <p class="subtitle">Local Loopback Daemon (127.0.0.1) · 本机回环守护服务</p>
    <p id="status" role="status" aria-live="polite" data-tone="info">正在连接本机守护进程… · Connecting to local daemon…</p>
    <form id="code-form" hidden>
      <label for="code">一次性启动口令（60 秒单次有效） · One-time launch code (60s)</label>
      <input id="code" name="code" type="text" required autocomplete="off" spellcheck="false" placeholder="粘贴 sadock ui 输出的口令 · Paste code from sadock ui">
      <button type="submit">验证并连接 · Verify &amp; Connect</button>
    </form>
    <p class="hint">
      请在终端运行 <code>sadock ui</code> 获取一次性启动口令，会话凭证仅保存在当前页面内存中。
      <span>Run <code>sadock ui</code> in your terminal for a single-use launch code. Session tokens stay strictly in memory.</span>
    </p>
  </main>
  <script>
    (() => {
      let bearerToken = '';
      const status = document.getElementById('status');
      const form = document.getElementById('code-form');
      const input = document.getElementById('code');
      const setStatus = (message, tone = 'info') => {
        status.textContent = message;
        status.dataset.tone = tone;
      };
      const exchange = async (code) => {
        if (!code) {
          form.hidden = false;
          setStatus('请输入一次性启动口令以建立连接。 · Enter a one-time launch code to connect.', 'prompt');
          return;
        }
        setStatus('正在核验一次性启动口令… · Verifying one-time launch code…', 'info');
        try {
          const response = await fetch('/auth/exchange', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ code }),
          });
          if (!response.ok) throw new Error('Authentication failed');
          const result = await response.json();
          if (typeof result.token !== 'string' || result.token.length === 0) {
            throw new Error('Invalid authentication response');
          }
          bearerToken = result.token;
          form.hidden = true;
          const health = await fetch('/healthz', {
            headers: { 'X-Sadock-Token': bearerToken },
          });
          if (!health.ok) throw new Error('Daemon unavailable');
          const info = await health.json().catch(() => ({}));
          const ver = info && typeof info.version === 'string' ? ' (v' + info.version + ')' : '';
          setStatus('已连接本机守护进程' + ver + ' · Connected to local daemon' + ver, 'ok');
        } catch {
          bearerToken = '';
          form.hidden = false;
          setStatus('口令无效或已过期，请运行 sadock ui 获取新口令。 · Invalid or expired code. Run sadock ui for a fresh code.', 'error');
        }
      };
      const params = new URLSearchParams(location.hash.slice(1));
      const launchCode = params.get('code');
      history.replaceState(null, '', location.pathname + location.search);
      if (launchCode) {
        void exchange(launchCode);
      } else {
        form.hidden = false;
        setStatus('请输入一次性启动口令以建立连接。 · Enter a one-time launch code to connect.', 'prompt');
      }
      form.addEventListener('submit', (event) => {
        event.preventDefault();
        const code = input.value.trim();
        input.value = '';
        void exchange(code);
      });
    })();
  </script>
</body>
</html>`;

interface CachedHtml {
  readonly mtimeMs: number;
  readonly html: string;
}

function isMissingFile(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

function candidatePaths(moduleDirectory: string, defaultPath?: string, overridePath?: string): string[] {
  const explicit = [overridePath, defaultPath]
    .filter((path): path is string => path !== undefined)
    .map(path => resolve(path));
  const compiled = [
    resolve(moduleDirectory, '../../dist/ui/dashboard.html'),
    resolve(moduleDirectory, '../ui/dashboard.html'),
    resolve(moduleDirectory, '../../../dist/ui/dashboard.html'),
  ];
  return [...new Set([...explicit, ...compiled])];
}

export function createDashboardHtmlLoader(defaultPath?: string): DashboardHtmlLoader {
  const moduleDirectory = dirname(fileURLToPath(import.meta.url));
  const cache = new Map<string, CachedHtml>();

  return async (overridePath?: string): Promise<string> => {
    for (const resolvedPath of candidatePaths(moduleDirectory, defaultPath, overridePath)) {
      let fileInfo;
      try {
        fileInfo = await stat(resolvedPath);
      } catch (error) {
        if (isMissingFile(error)) continue;
        throw error;
      }
      if (!fileInfo.isFile()) continue;

      const cached = cache.get(resolvedPath);
      if (cached?.mtimeMs === fileInfo.mtimeMs) return cached.html;

      try {
        const html = await readFile(resolvedPath, 'utf8');
        cache.set(resolvedPath, { mtimeMs: fileInfo.mtimeMs, html });
        return html;
      } catch (error) {
        if (isMissingFile(error)) continue;
        throw error;
      }
    }
    return FALLBACK_DASHBOARD_HTML;
  };
}

export const loadDashboardHtml: DashboardHtmlLoader = createDashboardHtmlLoader();
