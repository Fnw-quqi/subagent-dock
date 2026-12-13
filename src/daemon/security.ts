import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingHttpHeaders, ServerResponse } from 'node:http';
import { DAEMON_TOKEN_HEADER, DEFAULT_DAEMON_HOST } from '../shared/constants.js';
import { SadockError } from '../shared/errors.js';
import type { IDaemonSecurityPolicy } from './contracts.js';

export const LOOPBACK_HTML_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

// Node normalizes names to lowercase. Never treat an ambiguous header as absent:
// only an absent Origin may be skipped by non-browser clients.
function singleHeader(headers: IncomingHttpHeaders, name: string): string | undefined | null {
  const value = headers[name];
  if (Array.isArray(value) || Object.keys(headers).some(key => key !== name && key.toLowerCase() === name)) {
    return null;
  }
  return value;
}

export function assertLoopbackHost(headers: IncomingHttpHeaders, expectedPort: number): void {
  if (singleHeader(headers, 'host') !== `${DEFAULT_DAEMON_HOST}:${expectedPort}`) {
    throw new SadockError('ORIGIN_REJECTED', 'Expected the loopback daemon Host.');
  }
}

export function assertLoopbackOrigin(
  headers: IncomingHttpHeaders,
  expectedPort: number,
  options?: { requireOrigin?: boolean },
): void {
  const origin = singleHeader(headers, 'origin');
  if (origin === undefined && !options?.requireOrigin) return;
  if (origin !== `http://${DEFAULT_DAEMON_HOST}:${expectedPort}`) {
    throw new SadockError('ORIGIN_REJECTED', 'Expected the loopback daemon Origin.');
  }
}

function tokenDigest(token: string): Buffer {
  return createHash('sha256').update(token).digest();
}

export function assertBearerToken(headers: IncomingHttpHeaders, expectedToken: string): void {
  const token = singleHeader(headers, DAEMON_TOKEN_HEADER);
  if (typeof token !== 'string' || token.length === 0 ||
      !timingSafeEqual(tokenDigest(token), tokenDigest(expectedToken))) {
    throw new SadockError('UNAUTHORIZED', 'Missing or invalid daemon token.');
  }
}

export function applyHardenedHeaders(
  res: ServerResponse,
  options?: { isHtmlDocument?: boolean },
): void {
  for (const name of res.getHeaderNames()) {
    const lower = name.toLowerCase();
    if (lower.startsWith('access-control-') || lower === 'set-cookie') {
      res.removeHeader(name);
    }
  }
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  if (options?.isHtmlDocument) {
    res.setHeader('Content-Security-Policy', LOOPBACK_HTML_CSP);
  }
}

export class DefaultDaemonSecurityPolicy implements IDaemonSecurityPolicy {
  readonly assertLoopbackHost = assertLoopbackHost;
  readonly assertLoopbackOrigin = assertLoopbackOrigin;
  readonly assertBearerToken = assertBearerToken;
  readonly applyHardenedHeaders = applyHardenedHeaders;
}
