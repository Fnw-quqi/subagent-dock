/**
 * M5 Wave 2 · m5-rt-bundle-csp
 *
 * Guards the offline single-file dashboard bundle, the zero-persistence browser
 * storage contract, dual-mode (daemon HTTP / MCP app resource) HTML identity
 * under the hardened loopback headers, and zh-CN/en dictionary symmetry.
 */
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createDashboardHtmlLoader } from '../../src/daemon/bootstrap-html.js';
import type { IDaemonRpcClient, RunningDaemonServerHandle } from '../../src/daemon/contracts.js';
import { LOOPBACK_HTML_CSP } from '../../src/daemon/security.js';
import { startSadockDaemon } from '../../src/daemon/server.js';
import { createSadockMcpServer } from '../../src/mcp/server.js';
import { DEFAULT_DAEMON_HOST } from '../../src/shared/constants.js';
import { SADOCK_ERROR_CODES } from '../../src/shared/errors.js';
import { I18N_DICTIONARY } from '../../src/ui/client/i18n.js';
import { ALL_JOB_STATUSES } from '../../src/ui/client/types.js';

const DIST_HTML_RELATIVE_PATH = 'dist/ui/dashboard.html';
const MIN_BUNDLE_BYTES = 50_000;
const MAX_BUNDLE_BYTES = 1536 * 1024;
const DASHBOARD_RESOURCE_URI = 'ui://subagent-dock/dashboard.html';
const REQUIRED_CSP_DIRECTIVES = ["default-src 'none'", "connect-src 'self'"];
const JOB_STATUS_COUNT = 10;
const ERROR_CODE_COUNT = 29;
const LANGUAGES = ['zh-CN', 'en'] as const;

const CLIENT_SOURCE_PATTERN = /\.(?:tsx?|css)$/;
/** Every browser persistence surface the dashboard must never touch. */
const PERSISTENT_STORAGE_PATTERN =
  /\b(?:localStorage|sessionStorage|indexedDB)\b|\bdocument\s*\.\s*cookie\b/;

const REQUIRED_BUNDLE_MARKERS: ReadonlyArray<readonly [string, RegExp]> = [
  ['<!doctype html> declaration', /<!doctype html>/i],
  ['<div id="app"></div> mount node', /<div id="app"><\/div>/],
  ['inline <style> block', /<style[\s>]/],
  ['inline <script> block', /<script[\s>]/],
];

const EXTERNAL_BUNDLE_MARKERS: ReadonlyArray<readonly [string, RegExp]> = [
  ['external <script src=...>', /<script\b[^>]*\bsrc\s*=/i],
  ['external <link rel="stylesheet">', /<link\b[^>]*\brel\s*=\s*["']?stylesheet/i],
  ['remote url(http...) reference', /\burl\(\s*["']?\s*(?:[a-z][\w+.-]*:)?\/\//i],
];

/**
 * Resolves the repo root when run from TypeScript sources, from an in-repo
 * `dist-test/` build, or from an out-of-tree `--outDir` build that has no
 * sibling `dist/` (falls back to the launcher's working directory).
 */
function locateRepoRoot(): string {
  const moduleRelativeRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
  if (existsSync(join(moduleRelativeRoot, DIST_HTML_RELATIVE_PATH))) {
    return moduleRelativeRoot;
  }
  return process.cwd();
}

function listSourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      return listSourceFiles(path);
    }
    return entry.isFile() && CLIENT_SOURCE_PATTERN.test(path) ? [path] : [];
  });
}

/** Reading the dashboard must never reach the daemon RPC surface. */
function neverCalledRpcClient(): IDaemonRpcClient {
  return new Proxy({}, {
    get: (_target, property) => () =>
      Promise.reject(new Error(`unexpected daemon RPC call: ${String(property)}`)),
  }) as unknown as IDaemonRpcClient;
}

function missingOrBlankKeys(dict: Record<string, string>, keys: Iterable<string>): string[] {
  const missing: string[] = [];
  for (const key of keys) {
    const value: string | undefined = dict[key];
    if (typeof value !== 'string' || value.trim() === '') {
      missing.push(key);
    }
  }
  return missing;
}

const repoRoot = locateRepoRoot();
const distHtmlPath = join(repoRoot, DIST_HTML_RELATIVE_PATH);
const clientSourceRoot = join(repoRoot, 'src', 'ui', 'client');

function readDistBundle(): { html: string; bytes: number } {
  const bytes = readFileSync(distHtmlPath);
  return { html: bytes.toString('utf8'), bytes: bytes.length };
}

/** Keeps a multi-hundred-KiB bundle out of assertion diffs when HTML diverges. */
function assertSameHtml(actual: string, expected: string, source: string): void {
  assert.ok(
    actual === expected,
    `${source}: HTML differs from ${DIST_HTML_RELATIVE_PATH} `
      + `(served ${actual.length} chars, dist ${expected.length} chars)`,
  );
}

describe('dist/ui/dashboard.html offline single-file bundle', () => {
  test('stays above 50_000 bytes and strictly below the 1.5 MiB budget', () => {
    const { bytes } = readDistBundle();

    assert.ok(bytes > MIN_BUNDLE_BYTES, `bundle is unexpectedly small: ${bytes} bytes`);
    assert.ok(bytes < MAX_BUNDLE_BYTES, `bundle exceeds the 1.5 MiB budget: ${bytes} bytes`);
  });

  test('is a self-contained document: inline style and script, zero external references', () => {
    const { html } = readDistBundle();

    for (const [label, pattern] of REQUIRED_BUNDLE_MARKERS) {
      assert.ok(pattern.test(html), `bundle must contain the ${label}`);
    }
    for (const [label, pattern] of EXTERNAL_BUNDLE_MARKERS) {
      assert.ok(!pattern.test(html), `bundle must not contain ${label}`);
    }
  });
});

describe('src/ui/client zero-persistence contract', () => {
  test('listSourceFiles recurses into nested .ts/.tsx/.css subdirectories and skips other files', () => {
    const root = mkdtempSync(join(tmpdir(), 'sadock-ui-source-scan-'));
    try {
      const sources = [
        'components/ui/button.tsx',
        'views/overview-view.tsx',
        'lib/utils.ts',
        'styles.css',
      ];
      for (const source of [...sources, 'README.md', 'package-lock.json']) {
        const path = join(root, ...source.split('/'));
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, '// fixture\n', 'utf8');
      }

      const found = listSourceFiles(root)
        .map((file) => relative(root, file).split(sep).join('/'))
        .sort();

      assert.deepEqual(found, [...sources].sort());
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('never touches localStorage, sessionStorage, indexedDB or document.cookie', () => {
    const files = listSourceFiles(clientSourceRoot);

    assert.ok(files.some((file) => file.endsWith('.ts')), 'scan must cover .ts sources');
    assert.ok(files.some((file) => file.endsWith('.tsx')), 'scan must cover .tsx sources');
    assert.ok(files.some((file) => file.endsWith('.css')), 'scan must cover .css sources');

    const relativePaths = files.map((file) => relative(clientSourceRoot, file).split(sep).join('/'));
    for (const directory of ['components/ui', 'views', 'lib']) {
      if (!existsSync(join(clientSourceRoot, directory))) continue;
      assert.ok(
        relativePaths.some((path) => path.startsWith(`${directory}/`)),
        `recursive scan must include ${directory}/ sources`,
      );
    }

    const offenders = files.flatMap((file) =>
      readFileSync(file, 'utf8')
        .split('\n')
        .flatMap((line, index) => (
          PERSISTENT_STORAGE_PATTERN.test(line)
            ? [`${relative(repoRoot, file)}:${index + 1} ${line.trim()}`]
            : []
        )),
    );
    assert.deepEqual(offenders, []);
  });
});

describe('dual-mode dashboard HTML and hardened headers', () => {
  test('daemon GET / serves the dist bundle with LOOPBACK_HTML_CSP and no-store headers', async () => {
    const homeDir = mkdtempSync(join(tmpdir(), 'sadock-m5-rt-bundle-csp-'));
    let daemon: RunningDaemonServerHandle | undefined;

    try {
      daemon = await startSadockDaemon({
        homeDir,
        preferredPort: 0,
        dashboardHtmlPath: distHtmlPath,
      });
      const response = await fetch(`http://${DEFAULT_DAEMON_HOST}:${daemon.info.port}/`);

      assert.equal(response.status, 200);
      assert.match(response.headers.get('content-type') ?? '', /^text\/html\b/);

      const csp = response.headers.get('content-security-policy');
      assert.equal(csp, LOOPBACK_HTML_CSP);
      for (const directive of REQUIRED_CSP_DIRECTIVES) {
        assert.ok(csp?.split('; ').includes(directive), `CSP must carry ${directive}`);
      }

      assert.equal(response.headers.get('cache-control'), 'no-store');
      assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(response.headers.get('referrer-policy'), 'no-referrer');

      assertSameHtml(await response.text(), readDistBundle().html, 'GET /');
    } finally {
      try {
        await daemon?.shutdown();
      } finally {
        rmSync(homeDir, { recursive: true, force: true });
      }
    }
  });

  test('MCP app resource serves the same dist bundle without any daemon RPC', async () => {
    const server = createSadockMcpServer({
      host: 'agy',
      client: neverCalledRpcClient(),
      loadDashboardHtml: createDashboardHtmlLoader(distHtmlPath),
    });
    const mcpClient = new Client({ name: 'sadock-m5-rt-bundle-csp', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    await server.connect(serverTransport);
    await mcpClient.connect(clientTransport);
    try {
      const { contents } = await mcpClient.readResource({ uri: DASHBOARD_RESOURCE_URI });

      assert.equal(contents.length, 1);
      const [content] = contents;
      assert.ok(content !== undefined, 'dashboard resource must have one content entry');
      assert.ok('text' in content, 'dashboard resource must be text content');
      assert.equal(content.uri, DASHBOARD_RESOURCE_URI);
      assertSameHtml(content.text, readDistBundle().html, DASHBOARD_RESOURCE_URI);
    } finally {
      await Promise.allSettled([mcpClient.close(), server.close()]);
    }
  });
});

describe('zh-CN / en dictionary symmetry', () => {
  test('has identical non-empty key sets covering every job status and canonical error code', () => {
    assert.deepEqual(Object.keys(I18N_DICTIONARY).sort(), [...LANGUAGES].sort());

    const zhKeys = Object.keys(I18N_DICTIONARY['zh-CN']).sort();
    const enKeys = Object.keys(I18N_DICTIONARY.en).sort();
    assert.ok(zhKeys.length > 0, 'dictionary must not be empty');
    assert.deepEqual(enKeys, zhKeys);

    assert.equal(new Set(ALL_JOB_STATUSES).size, JOB_STATUS_COUNT);
    assert.equal(new Set(SADOCK_ERROR_CODES).size, ERROR_CODE_COUNT);
    const coveredKeys = [
      ...ALL_JOB_STATUSES.map((status) => `status.${status}`),
      ...SADOCK_ERROR_CODES.map((code) => `error.${code}`),
    ];

    for (const lang of LANGUAGES) {
      const missing = missingOrBlankKeys(I18N_DICTIONARY[lang], [...zhKeys, ...coveredKeys]);
      assert.deepEqual(missing, [], `${lang} dictionary has missing or blank keys`);
    }
  });
});
