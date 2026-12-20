import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { request as httpRequest, type OutgoingHttpHeaders } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, join, resolve, sep } from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { RunningDaemonServerHandle } from '../../src/daemon/contracts.js';
import { startSadockDaemon } from '../../src/daemon/server.js';
import {
  DAEMON_ROUTES,
  DAEMON_TOKEN_HEADER,
  type IClock,
  type TimerHandle,
} from '../../src/shared/index.js';

class ManualClock implements IClock {
  private currentMs: number;

  constructor(initialMs = 1_700_000_000_000) {
    this.currentMs = initialMs;
  }

  nowMs(): number {
    return this.currentMs;
  }

  nowIso(): string {
    return new Date(this.currentMs).toISOString();
  }

  setTimer(delayMs: number, callback: () => void): TimerHandle {
    const timer = setTimeout(callback, delayMs);
    timer.unref?.();
    return {
      cancel: () => clearTimeout(timer),
    };
  }

  advance(deltaMs: number): void {
    this.currentMs += deltaMs;
  }
}

interface RawHttpResult {
  readonly statusCode: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly bodyText: string;
  json(): Record<string, unknown>;
  errorCode(): unknown;
}

function sendRawRequest(options: {
  port: number;
  method: string;
  path: string;
  headers?: OutgoingHttpHeaders;
  body?: string;
  abortAfterHeaders?: boolean;
}): Promise<RawHttpResult> {
  return new Promise<RawHttpResult>((resolveResp, reject) => {
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port: options.port,
        method: options.method,
        path: options.path,
        headers: options.headers,
        agent: false,
      },
      (res) => {
        const statusCode = res.statusCode ?? 0;
        const headers = res.headers;
        if (options.abortAfterHeaders) {
          res.destroy();
          resolveResp({
            statusCode,
            headers,
            bodyText: '',
            json: () => ({}),
            errorCode: () => undefined,
          });
          return;
        }
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const bodyText = Buffer.concat(chunks).toString('utf8');
          resolveResp({
            statusCode,
            headers,
            bodyText,
            json: () => JSON.parse(bodyText) as Record<string, unknown>,
            errorCode: () => {
              const parsed = JSON.parse(bodyText) as Record<string, unknown>;
              const errObj = parsed['error'];
              return typeof errObj === 'object' && errObj !== null
                ? (errObj as Record<string, unknown>)['code']
                : parsed['code'];
            },
          });
        });
        res.on('error', reject);
      },
    );
    req.once('error', reject);
    req.setTimeout(5_000, () => req.destroy(new Error(`${options.method} ${options.path} timed out`)));
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

function assertHardenedHeaders(
  headers: Record<string, string | string[] | undefined>,
  options?: { isHtml?: boolean },
): void {
  for (const name of Object.keys(headers)) {
    assert.doesNotMatch(name, /^(?:access-control-|set-cookie$)/i, `unexpected header: ${name}`);
  }
  assert.equal(headers['cache-control'], 'no-store');
  assert.equal(headers['x-content-type-options'], 'nosniff');
  assert.equal(headers['referrer-policy'], 'no-referrer');
  if (options?.isHtml) {
    const csp = headers['content-security-policy'];
    assert.equal(typeof csp, 'string');
    assert.match(csp as string, /(?:^|;)\s*default-src\s+'none'\s*(?:;|$)/i);
  }
}

const BEARER_PROTECTED_ENDPOINTS: ReadonlyArray<{ method: string; path: string; body?: string }> = [
  { method: 'POST', path: DAEMON_ROUTES.AUTH_LAUNCH_CODE, body: '{}' },
  { method: 'POST', path: DAEMON_ROUTES.MODELS, body: '{}' },
  { method: 'POST', path: DAEMON_ROUTES.VALIDATE, body: '{"tasks":[]}' },
  { method: 'POST', path: DAEMON_ROUTES.DISPATCH, body: '{"tasks":[]}' },
  { method: 'POST', path: DAEMON_ROUTES.INTERNAL_DISPATCH, body: '{}' },
  { method: 'POST', path: DAEMON_ROUTES.WAIT, body: '{"job_ids":["j1"]}' },
  { method: 'POST', path: DAEMON_ROUTES.INTERNAL_WAIT, body: '{}' },
  { method: 'POST', path: DAEMON_ROUTES.DETAIL, body: '{"job_id":"j1"}' },
  { method: 'POST', path: DAEMON_ROUTES.DASHBOARD, body: '{}' },
  { method: 'POST', path: DAEMON_ROUTES.APP_SNAPSHOT, body: '{}' },
  { method: 'POST', path: DAEMON_ROUTES.APP_JOB_LOGS, body: '{"job_id":"j1"}' },
  { method: 'GET', path: DAEMON_ROUTES.APP_THREAD_DETAIL },
  { method: 'POST', path: DAEMON_ROUTES.APP_THREAD_DETAIL, body: '{"job_id":"j1"}' },
  {
    method: 'POST',
    path: DAEMON_ROUTES.APP_JOB_ACTION,
    body: '{"action":"cancel_all"}',
  },
  { method: 'GET', path: DAEMON_ROUTES.APP_CONFIG },
  {
    method: 'POST',
    path: DAEMON_ROUTES.APP_CONFIG,
    body: '{"config_version":1,"patch":{}}',
  },
  { method: 'POST', path: DAEMON_ROUTES.APP_PROBE_ENGINES, body: '{}' },
  {
    method: 'POST',
    path: DAEMON_ROUTES.BRIDGE_LEASE,
    body: '{"bridge_id":"b1","host":"agy","pid":123}',
  },
  {
    method: 'DELETE',
    path: DAEMON_ROUTES.BRIDGE_LEASE,
    body: '{"bridge_id":"b1"}',
  },
  { method: 'POST', path: DAEMON_ROUTES.SSE_TICKET, body: '{}' },
  { method: 'POST', path: DAEMON_ROUTES.SHUTDOWN, body: '{}' },
];

describe('Release Gate 6: daemon loopback web security boundaries (PRD §5.2 & §7 Gate 6)', () => {
  let homeDir: string;
  let clock: ManualClock;
  let handle: RunningDaemonServerHandle;

  before(async () => {
    homeDir = mkdtempSync(join(tmpdir(), 'sadock-gate6-'));
    clock = new ManualClock();
    handle = await startSadockDaemon({ homeDir, preferredPort: 0, clock });
    assert.equal(handle.info.host, '127.0.0.1');
  });

  after(async () => {
    try {
      await handle?.shutdown();
    } finally {
      if (homeDir) rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it('covers all 21 DAEMON_ROUTES in the security test matrix', () => {
    const allDefinedPaths = new Set<string>(Object.values(DAEMON_ROUTES));
    const coveredPaths = new Set<string>([
      DAEMON_ROUTES.ROOT,
      DAEMON_ROUTES.HEALTHZ,
      DAEMON_ROUTES.AUTH_EXCHANGE,
      DAEMON_ROUTES.SSE_EVENTS,
      ...BEARER_PROTECTED_ENDPOINTS.map((e) => e.path),
    ]);
    assert.deepEqual([...coveredPaths].sort(), [...allDefinedPaths].sort());
  });

  for (const path of [DAEMON_ROUTES.ROOT, DAEMON_ROUTES.HEALTHZ]) {
    it(`serves bearer-exempt GET ${path} with hardened headers and zero cookies/CORS`, async () => {
      const resp = await sendRawRequest({
        port: handle.info.port,
        method: 'GET',
        path,
      });
      assert.equal(resp.statusCode, 200);
      assertHardenedHeaders(resp.headers, { isHtml: path === DAEMON_ROUTES.ROOT });
    });
  }

  it('creates daemon.token with mode 0600 on POSIX platforms', { skip: process.platform === 'win32' }, () => {
    const file = resolve(handle.homePaths.daemonTokenPath);
    assert.ok(file.startsWith(resolve(homeDir) + sep));
    assert.equal(basename(file), 'daemon.token');
    assert.equal(statSync(file).mode & 0o7777, 0o600);
  });

  it('rejects mismatched Host, cross-origin/cross-port Origin, and Origin: null with 403 on exempt routes', async () => {
    const port = handle.info.port;
    const exemptChecks: ReadonlyArray<{ method: string; path: string; body?: string }> = [
      { method: 'GET', path: DAEMON_ROUTES.ROOT },
      { method: 'GET', path: DAEMON_ROUTES.HEALTHZ },
      { method: 'POST', path: DAEMON_ROUTES.AUTH_EXCHANGE, body: '{"code":"any"}' },
    ];

    for (const ep of exemptChecks) {
      for (const badHost of ['localhost:' + String(port), '127.0.0.1', '127.0.0.1:1', 'invalid.local:' + String(port)]) {
        const res = await sendRawRequest({
          port,
          method: ep.method,
          path: ep.path,
          headers: {
            Host: badHost,
            ...(ep.body ? { 'Content-Type': 'application/json' } : {}),
          },
          ...(ep.body !== undefined ? { body: ep.body } : {}),
        });
        assert.equal(res.statusCode, 403, `${ep.method} ${ep.path} Host=${badHost}`);
        assertHardenedHeaders(res.headers);
        assert.equal(res.errorCode(), 'ORIGIN_REJECTED');
      }

      for (const badOrigin of ['null', 'http://localhost:' + String(port), 'http://127.0.0.1:1', 'https://127.0.0.1:' + String(port)]) {
        const res = await sendRawRequest({
          port,
          method: ep.method,
          path: ep.path,
          headers: {
            Origin: badOrigin,
            ...(ep.body ? { 'Content-Type': 'application/json' } : {}),
          },
          ...(ep.body !== undefined ? { body: ep.body } : {}),
        });
        assert.equal(res.statusCode, 403, `${ep.method} ${ep.path} Origin=${badOrigin}`);
        assertHardenedHeaders(res.headers);
        assert.equal(res.errorCode(), 'ORIGIN_REJECTED');
      }
    }
  });

  it('enforces 401 on missing/invalid bearer token and 403 on bad Host/Origin across every protected route (including read APIs)', async () => {
    const port = handle.info.port;

    for (const ep of BEARER_PROTECTED_ENDPOINTS) {
      const baseHeaders: OutgoingHttpHeaders = ep.body ? { 'Content-Type': 'application/json' } : {};

      // 1. Missing token -> 401 UNAUTHORIZED
      const noToken = await sendRawRequest({
        port,
        method: ep.method,
        path: ep.path,
        headers: baseHeaders,
        ...(ep.body !== undefined ? { body: ep.body } : {}),
      });
      assert.equal(noToken.statusCode, 401, `missing token on ${ep.method} ${ep.path}`);
      assertHardenedHeaders(noToken.headers);
      assert.equal(noToken.errorCode(), 'UNAUTHORIZED');

      // 2. Wrong token -> 401 UNAUTHORIZED
      const wrongToken = await sendRawRequest({
        port,
        method: ep.method,
        path: ep.path,
        headers: {
          ...baseHeaders,
          [DAEMON_TOKEN_HEADER]: 'wrong-bearer-token-value',
        },
        ...(ep.body !== undefined ? { body: ep.body } : {}),
      });
      assert.equal(wrongToken.statusCode, 401, `wrong token on ${ep.method} ${ep.path}`);
      assert.equal(wrongToken.errorCode(), 'UNAUTHORIZED');

      // 3. Valid token + Origin: null -> 403 ORIGIN_REJECTED
      const nullOrigin = await sendRawRequest({
        port,
        method: ep.method,
        path: ep.path,
        headers: {
          ...baseHeaders,
          [DAEMON_TOKEN_HEADER]: handle.token,
          Origin: 'null',
        },
        ...(ep.body !== undefined ? { body: ep.body } : {}),
      });
      assert.equal(nullOrigin.statusCode, 403, `Origin: null on ${ep.method} ${ep.path}`);
      assert.equal(nullOrigin.errorCode(), 'ORIGIN_REJECTED');

      // 4. Valid token + wrong Host -> 403 ORIGIN_REJECTED
      const wrongHost = await sendRawRequest({
        port,
        method: ep.method,
        path: ep.path,
        headers: {
          ...baseHeaders,
          [DAEMON_TOKEN_HEADER]: handle.token,
          Host: 'localhost:' + String(port),
        },
        ...(ep.body !== undefined ? { body: ep.body } : {}),
      });
      assert.equal(wrongHost.statusCode, 403, `wrong Host on ${ep.method} ${ep.path}`);
      assert.equal(wrongHost.errorCode(), 'ORIGIN_REJECTED');
    }
  });

  it('enforces single-use 60s launch code exchange, replay rejection, and TTL expiry', async () => {
    const port = handle.info.port;
    const validOrigin = `http://127.0.0.1:${port}`;

    // 1. Mint and exchange once -> 200 with working session bearer
    const minted = handle.mintLaunchCode();
    assert.ok(minted.url.includes(`#code=${minted.code}`));

    const firstExchange = await sendRawRequest({
      port,
      method: 'POST',
      path: DAEMON_ROUTES.AUTH_EXCHANGE,
      headers: {
        'Content-Type': 'application/json',
        Origin: validOrigin,
      },
      body: JSON.stringify({ code: minted.code }),
    });
    assert.equal(firstExchange.statusCode, 200);
    assert.equal(firstExchange.json()['token'], handle.token);

    // 2. Replay same launch code -> 401 UNAUTHORIZED
    const replayed = await sendRawRequest({
      port,
      method: 'POST',
      path: DAEMON_ROUTES.AUTH_EXCHANGE,
      headers: {
        'Content-Type': 'application/json',
        Origin: validOrigin,
      },
      body: JSON.stringify({ code: minted.code }),
    });
    assert.equal(replayed.statusCode, 401);
    assert.equal(replayed.errorCode(), 'UNAUTHORIZED');

    // 3. Mint fresh code, advance clock >= 60s -> 401 UNAUTHORIZED
    const expiring = handle.mintLaunchCode();
    clock.advance(60_000);
    const expiredResp = await sendRawRequest({
      port,
      method: 'POST',
      path: DAEMON_ROUTES.AUTH_EXCHANGE,
      headers: {
        'Content-Type': 'application/json',
        Origin: validOrigin,
      },
      body: JSON.stringify({ code: expiring.code }),
    });
    assert.equal(expiredResp.statusCode, 401);
    assert.equal(expiredResp.errorCode(), 'UNAUTHORIZED');
  });

  it('enforces single-use 30s SSE ticket authentication and rejects missing, bearer-in-query, replayed, or expired tickets', async () => {
    const port = handle.info.port;

    // 1. Missing ticket -> 401
    const missing = await sendRawRequest({
      port,
      method: 'GET',
      path: DAEMON_ROUTES.SSE_EVENTS,
    });
    assert.equal(missing.statusCode, 401);
    assert.equal(missing.errorCode(), 'UNAUTHORIZED');

    // 2. Raw bearer token placed in query string -> 401
    const bearerInQuery = await sendRawRequest({
      port,
      method: 'GET',
      path: `${DAEMON_ROUTES.SSE_EVENTS}?ticket=${encodeURIComponent(handle.token)}`,
    });
    assert.equal(bearerInQuery.statusCode, 401);

    // 3. Valid single-use ticket connects once (200) and rejects replay (401)
    const ticketRes = await sendRawRequest({
      port,
      method: 'POST',
      path: DAEMON_ROUTES.SSE_TICKET,
      headers: {
        'Content-Type': 'application/json',
        [DAEMON_TOKEN_HEADER]: handle.token,
      },
      body: '{}',
    });
    assert.equal(ticketRes.statusCode, 200);
    const ticket = String(ticketRes.json()['ticket']);

    const firstSse = await sendRawRequest({
      port,
      method: 'GET',
      path: `${DAEMON_ROUTES.SSE_EVENTS}?ticket=${encodeURIComponent(ticket)}`,
      abortAfterHeaders: true,
    });
    assert.equal(firstSse.statusCode, 200);

    const replaySse = await sendRawRequest({
      port,
      method: 'GET',
      path: `${DAEMON_ROUTES.SSE_EVENTS}?ticket=${encodeURIComponent(ticket)}`,
    });
    assert.equal(replaySse.statusCode, 401);
    assert.equal(replaySse.errorCode(), 'UNAUTHORIZED');

    // 4. Expired 30s SSE ticket -> 401
    const expiringRes = await sendRawRequest({
      port,
      method: 'POST',
      path: DAEMON_ROUTES.SSE_TICKET,
      headers: {
        'Content-Type': 'application/json',
        [DAEMON_TOKEN_HEADER]: handle.token,
      },
      body: '{}',
    });
    const expiringTicket = String(expiringRes.json()['ticket']);
    clock.advance(30_000);

    const expiredSse = await sendRawRequest({
      port,
      method: 'GET',
      path: `${DAEMON_ROUTES.SSE_EVENTS}?ticket=${encodeURIComponent(expiringTicket)}`,
    });
    assert.equal(expiredSse.statusCode, 401);

    // 5. Origin: null on SSE endpoint -> 403 ORIGIN_REJECTED
    const badOriginSse = await sendRawRequest({
      port,
      method: 'GET',
      path: `${DAEMON_ROUTES.SSE_EVENTS}?ticket=any`,
      headers: { Origin: 'null' },
    });
    assert.equal(badOriginSse.statusCode, 403);
    assert.equal(badOriginSse.errorCode(), 'ORIGIN_REJECTED');
  });

  it('blocks executable binary path overrides over HTTP /api/v1/app/config with 403 FORBIDDEN_UI_BINARY_EDIT', async () => {
    const port = handle.info.port;
    const cfgRes = await sendRawRequest({
      port,
      method: 'GET',
      path: DAEMON_ROUTES.APP_CONFIG,
      headers: { [DAEMON_TOKEN_HEADER]: handle.token },
    });
    assert.equal(cfgRes.statusCode, 200);
    const configObj = cfgRes.json()['config'] as Record<string, unknown>;
    const version = Number(configObj['config_version']);

    const forbidden = await sendRawRequest({
      port,
      method: 'POST',
      path: DAEMON_ROUTES.APP_CONFIG,
      headers: {
        'Content-Type': 'application/json',
        [DAEMON_TOKEN_HEADER]: handle.token,
      },
      body: JSON.stringify({
        config_version: version,
        patch: {
          engines_bin: { dsh: '/usr/bin/true' },
        },
      }),
    });
    assert.equal(forbidden.statusCode, 403);
    assert.equal(forbidden.errorCode(), 'FORBIDDEN_UI_BINARY_EDIT');
  });
});
