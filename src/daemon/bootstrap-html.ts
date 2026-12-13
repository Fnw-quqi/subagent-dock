import { readFile, stat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DashboardHtmlLoader } from './contracts.js';

export const FALLBACK_DASHBOARD_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Sadock Dashboard</title>
  <style>
    :root { color-scheme: light dark; font: 16px system-ui, sans-serif; }
    body { max-width: 42rem; margin: 10vh auto; padding: 0 1.25rem; line-height: 1.55; }
    main { border: 1px solid #8886; border-radius: 1rem; padding: 1.5rem; }
    label, input, button { display: block; width: 100%; box-sizing: border-box; }
    input, button { margin-top: .6rem; padding: .7rem; font: inherit; }
    button { cursor: pointer; }
    #status { min-height: 1.5em; }
  </style>
</head>
<body>
  <main>
    <h1>Sadock Dashboard · 控制面板</h1>
    <p id="status" role="status" aria-live="polite">Connecting… 正在连接…</p>
    <form id="code-form" hidden>
      <label for="code">One-time code · 一次性口令</label>
      <input id="code" name="code" type="text" required autocomplete="off" spellcheck="false">
      <button type="submit">Connect · 连接</button>
    </form>
    <p>Use a one-time launch code from the Sadock CLI. · 请使用 Sadock 命令行生成的一次性启动口令。</p>
  </main>
  <script>
    (() => {
      let bearerToken = '';
      const status = document.getElementById('status');
      const form = document.getElementById('code-form');
      const input = document.getElementById('code');
      const setStatus = (message) => { status.textContent = message; };
      const exchange = async (code) => {
        if (!code) {
          form.hidden = false;
          setStatus('Enter a one-time code. · 请输入一次性口令。');
          return;
        }
        setStatus('Authenticating… 正在验证…');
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
          setStatus('Connected · 已连接');
        } catch {
          bearerToken = '';
          form.hidden = false;
          setStatus('Connection failed. Enter a fresh code. · 连接失败，请输入新的口令。');
        }
      };
      const params = new URLSearchParams(location.hash.slice(1));
      const launchCode = params.get('code');
      history.replaceState(null, '', location.pathname + location.search);
      if (launchCode) {
        void exchange(launchCode);
      } else {
        form.hidden = false;
        setStatus('Enter a one-time code. · 请输入一次性口令。');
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
