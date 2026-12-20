/**
 * Public-safe privacy and neutrality guardrails for tracked repository files
 * and compiled dist/ artifacts. Never hardcode real personal names, emails, or
 * private vendor identifiers in this file; optional local-only terms may be
 * supplied via the SADOCK_PRIVACY_DENYLIST environment variable (comma-separated).
 */
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

function findRepoRoot(): string {
  let current = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 4; i += 1) {
    if (existsSync(join(current, 'package.json'))) return current;
    current = resolve(current, '..');
  }
  return resolve('.');
}

const REPO_ROOT = findRepoRoot();
const SCAN_DIRS = ['src', 'test', 'scripts', 'skills', 'docs', '.github'] as const;
const SCAN_ROOT_FILES = [
  'README.md',
  'README.en.md',
  'AGENTS.md',
  'LICENSE',
  'THIRD_PARTY_NOTICES.md',
  'package.json',
  '.gitignore',
] as const;
const DIST_TEXT_EXTENSIONS = new Set([
  '.js', '.mjs', '.cjs', '.d.ts', '.ts', '.map', '.json', '.html', '.css', '.yml', '.yaml', '.md',
]);

interface GuardRule {
  readonly label: string;
  readonly pattern: RegExp;
}

const SOURCE_RULES: readonly GuardRule[] = [
  {
    label: 'non-example local user directory path',
    pattern: /(?:\/Users\/|\/home\/|[A-Za-z]:\\Users\\)(?!example(?:[^A-Za-z0-9._-]|$)|<)[A-Za-z0-9._-]+/,
  },
  {
    label: 'cloud storage mount path',
    pattern: /Library\/CloudStorage\//i,
  },
  {
    label: 'API token or cloud access key',
    pattern: /\b(?:ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AIza[0-9A-Za-z_-]{30,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,})\b/,
  },
  {
    label: 'long sk- style secret',
    pattern: /\bsk-(?!example\b|fake\b|test\b|provider\b|other\b)[A-Za-z0-9_-]{20,}\b/,
  },
  {
    label: 'PEM private key block',
    pattern: new RegExp(`${'-----BEGIN'} [A-Z ]*PRIVATE ${'KEY-----'}`),
  },
  {
    label: 'non-example email address',
    pattern: /[A-Za-z0-9._%+-]+@(?!example\.(?:com|org|net)\b|users\.noreply\.github\.com\b)[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/,
  },
  {
    label: 'private non-loopback IPv4 address',
    pattern: /\b(?:192\.168\.\d+\.\d+|10\.\d+\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+)\b/,
  },
];

function walkFiles(dir: string, out: string[]): void {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '.DS_Store' || entry.name === 'node_modules' || entry.name === '.git') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
}

function collectSourceFiles(): string[] {
  const files: string[] = [];
  for (const file of SCAN_ROOT_FILES) {
    const full = join(REPO_ROOT, file);
    if (existsSync(full)) files.push(full);
  }
  for (const dir of SCAN_DIRS) {
    walkFiles(join(REPO_ROOT, dir), files);
  }
  return files;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function optionalDenylistRules(): GuardRule[] {
  const raw = process.env['SADOCK_PRIVACY_DENYLIST'] ?? '';
  return raw
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
    .map((term) => ({
      label: `local denylist term (${term})`,
      pattern: new RegExp(escapeRegExp(term), 'i'),
    }));
}

function scanFile(filePath: string, rules: readonly GuardRule[]): string[] {
  const buffer = readFileSync(filePath);
  if (buffer.includes(0)) return [];
  const text = buffer.toString('utf8');
  const lines = text.split(/\r?\n/);
  const rel = relative(REPO_ROOT, filePath).split('\\').join('/');
  const findings: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    for (const rule of rules) {
      const match = rule.pattern.exec(line);
      if (match) {
        findings.push(`${rel}:${i + 1} [${rule.label}] matched ${JSON.stringify(match[0])}`);
      }
    }
  }
  return findings;
}

describe('open-source privacy & neutrality guardrails', () => {
  it('contains no personal paths, emails, secrets, private IPs, or optional local denylist terms in source and docs', () => {
    const rules = [...SOURCE_RULES, ...optionalDenylistRules()];
    const findings = collectSourceFiles().flatMap((file) => scanFile(file, rules));
    assert.deepEqual(findings, [], `Privacy guardrail violations:\n${findings.join('\n')}`);
  });

  it('embeds no build-machine workspace or home paths in compiled dist/ artifacts', () => {
    const distDir = join(REPO_ROOT, 'dist');
    assert.equal(existsSync(distDir), true, 'dist/ must exist before running the guardrail test');
    const files: string[] = [];
    walkFiles(distDir, files);
    const needles = new Set<string>([
      REPO_ROOT,
      REPO_ROOT.split('\\').join('/'),
      pathToFileURL(REPO_ROOT).href,
    ]);
    const home = homedir();
    if (home.length >= 5) {
      needles.add(home);
      needles.add(home.split('\\').join('/'));
      needles.add(pathToFileURL(home).href);
    }
    const rules: GuardRule[] = [...needles].map((needle) => ({
      label: 'build-machine absolute path',
      pattern: new RegExp(escapeRegExp(needle), 'i'),
    }));
    const findings: string[] = [];
    for (const file of files) {
      if (!DIST_TEXT_EXTENSIONS.has(extname(file)) && !file.endsWith('.d.ts')) continue;
      findings.push(...scanFile(file, rules));
    }
    assert.deepEqual(findings, [], `Build-machine path leaks in dist/:\n${findings.join('\n')}`);
  });
});
