/**
 * Release-gate red team for the CLI entry, thin SKILL.md, and pack manifest.
 * Spec: docs/PRD.md §3.3, §7 Gate 1 & Gate 7. Assertions follow the contract;
 * they are not relaxed to match a faulty implementation.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDirectExecution, runCli, VERSION } from '../src/cli.js';

const CLAW = '@enderfga/claw-orchestrator';
const PLANNED = ['mcp', 'ui', 'setup', 'uninstall', 'config'] as const;
const TOOLS = [
  'sadock_list_models',
  'sadock_validate',
  'sadock_dispatch',
  'sadock_wait',
  'sadock_detail',
  'sadock_dashboard',
] as const;
const PACK_REQUIRED = [
  'dist/cli.js',
  'skills/subagent-dock/SKILL.md',
  'README.md',
  'README.en.md',
  'LICENSE',
  'THIRD_PARTY_NOTICES.md',
] as const;

const spaceDir = mkdtempSync(join(tmpdir(), 'sadock space dir-'));
const npmCacheDir = mkdtempSync(join(tmpdir(), 'sadock-npm-cache-'));

after(() => {
  rmSync(spaceDir, { recursive: true, force: true });
  rmSync(npmCacheDir, { recursive: true, force: true });
});

const target = join(spaceDir, 'target file.js');
const midLink = join(spaceDir, 'mid-link.js');
const outerLink = join(spaceDir, 'outer link.js');
const deepLink = join(spaceDir, 'deep link.js');
const realDir = join(spaceDir, 'real dir');
const nestedFile = join(realDir, 'entry.js');
const linkDir = join(spaceDir, 'link dir');
const linkDir2 = join(spaceDir, 'nested', 'link dir 2');
const viaDirLink = join(linkDir2, 'entry.js');
const otherFile = join(spaceDir, 'other file.js');
const otherLink = join(spaceDir, 'other-link.js');
const dangling = join(spaceDir, 'dangling link.js');
const loopA = join(spaceDir, 'loop-a');
const loopB = join(spaceDir, 'loop-b');

writeFileSync(target, 'target\n');
symlinkSync('target file.js', midLink);
symlinkSync('mid-link.js', outerLink);
symlinkSync('outer link.js', deepLink);
mkdirSync(realDir, { recursive: true });
mkdirSync(join(spaceDir, 'nested'), { recursive: true });
writeFileSync(nestedFile, 'entry\n');
symlinkSync('real dir', linkDir);
symlinkSync(relative(join(spaceDir, 'nested'), linkDir), linkDir2);
writeFileSync(otherFile, 'other\n');
symlinkSync('other file.js', otherLink);
symlinkSync('missing file.js', dangling);
symlinkSync('loop-b', loopA);
symlinkSync('loop-a', loopB);

function findRepoRoot(start: string): string | undefined {
  let dir = resolve(start);
  for (;;) {
    if (
      existsSync(join(dir, 'package.json')) &&
      existsSync(join(dir, 'skills', 'subagent-dock', 'SKILL.md'))
    ) {
      return dir;
    }
    const parent = dirname(dir);
    if (parent === dir) {
      return undefined;
    }
    dir = parent;
  }
}

// An isolated tsc --outDir may be outside the repository.
const repoRoot = findRepoRoot(dirname(fileURLToPath(import.meta.url)))
  ?? findRepoRoot(process.cwd())
  ?? assert.fail('repo root not found from the test module or working directory');

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function countLines(text: string): number {
  if (text.length === 0) {
    return 0;
  }
  const parts = text.split('\n');
  return text.endsWith('\n') ? parts.length - 1 : parts.length;
}

function capture(argv: readonly string[]): { code: number; out: string; err: string } {
  const out: string[] = [];
  const err: string[] = [];
  const code = runCli(argv, {
    stdout: (line: string) => {
      out.push(line);
    },
    stderr: (line: string) => {
      err.push(line);
    },
  });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

function plannedNames(help: string): string[] {
  const names: string[] = [];
  for (const line of help.split('\n')) {
    const matched = /^  ([a-z][\w-]*)\b/.exec(line);
    const name = matched?.[1];
    if (name !== undefined) {
      names.push(name);
    }
  }
  return names;
}

function packPaths(stdout: string): string[] {
  const start = stdout.indexOf('[');
  assert.ok(start >= 0, `npm pack JSON missing: ${stdout.slice(0, 300)}`);
  const parsed: unknown = JSON.parse(stdout.slice(start));
  if (!Array.isArray(parsed) || parsed.length !== 1) {
    assert.fail('npm pack --json must return one result');
  }
  const entry: unknown = parsed[0];
  assert.ok(isRecord(entry));
  const files: unknown = entry['files'];
  if (!Array.isArray(files) || files.length === 0) {
    assert.fail('npm pack files missing');
  }
  const paths: string[] = [];
  for (const file of files) {
    assert.ok(isRecord(file));
    const packedPath: unknown = file['path'];
    if (typeof packedPath !== 'string') {
      assert.fail('npm pack file path must be a string');
    }
    paths.push(packedPath);
  }
  return paths;
}

describe('isDirectExecution adversarial paths', () => {
  it('matches pathToFileURL across spaces and a multi-level file symlink chain', () => {
    const targetUrl = pathToFileURL(target).href;
    const deepUrl = pathToFileURL(deepLink).href;
    assert.match(targetUrl, /%20/);
    assert.match(deepUrl, /%20/);
    assert.equal(realpathSync(deepLink), realpathSync(target));
    assert.equal(isDirectExecution(targetUrl, target), true);
    assert.equal(isDirectExecution(targetUrl, midLink), true);
    assert.equal(isDirectExecution(targetUrl, outerLink), true);
    assert.equal(isDirectExecution(targetUrl, deepLink), true);
    assert.equal(isDirectExecution(deepUrl, target), true);
    assert.equal(isDirectExecution(pathToFileURL(outerLink).href, midLink), true);
    assert.equal(isDirectExecution(pathToFileURL(realpathSync(target)).href, deepLink), true);
  });

  it('matches a directory-symlink chain with spaces on both metaUrl and argv', () => {
    const nestedUrl = pathToFileURL(nestedFile).href;
    const viaUrl = pathToFileURL(viaDirLink).href;
    assert.match(viaUrl, /%20/);
    assert.equal(realpathSync(viaDirLink), realpathSync(nestedFile));
    assert.equal(isDirectExecution(nestedUrl, viaDirLink), true);
    assert.equal(isDirectExecution(viaUrl, nestedFile), true);
    assert.equal(isDirectExecution(viaUrl, join(linkDir, 'entry.js')), true);
  });

  it('matches relative argv and redundant dot segments without chdir', () => {
    const targetUrl = pathToFileURL(target).href;
    const relTarget = relative(process.cwd(), target);
    const relDeep = relative(process.cwd(), deepLink);
    assert.match(relTarget, /sadock space dir/);
    assert.equal(relTarget.startsWith('/'), false);
    assert.equal(isDirectExecution(targetUrl, relTarget), true);
    assert.equal(isDirectExecution(targetUrl, relDeep), true);
    assert.equal(isDirectExecution(pathToFileURL(deepLink).href, relTarget), true);
    assert.equal(
      isDirectExecution(targetUrl, join(spaceDir, 'nested', '..', 'target file.js')),
      true,
    );
  });

  it('rejects undefined, empty argv, and illegal metaUrl', () => {
    const targetUrl = pathToFileURL(target).href;
    assert.equal(isDirectExecution(targetUrl, undefined), false);
    assert.equal(isDirectExecution(targetUrl, ''), false);
    assert.equal(isDirectExecution(targetUrl, '   '), false);
    const illegalMeta = [
      '',
      'not a url',
      'http://example.com/cli.js',
      'https://example.com/cli.js',
      '://nope',
      'file:',
    ];
    for (const metaUrl of illegalMeta) {
      assert.equal(isDirectExecution(metaUrl, target), false, metaUrl);
    }
  });

  it('rejects a different file, a dangling symlink, and a symlink cycle', () => {
    const targetUrl = pathToFileURL(target).href;
    assert.equal(isDirectExecution(targetUrl, otherFile), false);
    assert.equal(isDirectExecution(targetUrl, otherLink), false);
    assert.equal(isDirectExecution(pathToFileURL(otherLink).href, target), false);
    assert.equal(isDirectExecution(targetUrl, dangling), false);
    assert.equal(isDirectExecution(pathToFileURL(dangling).href, target), false);
    assert.equal(isDirectExecution(targetUrl, loopA), false);
    assert.equal(isDirectExecution(pathToFileURL(loopA).href, loopB), false);
    assert.equal(isDirectExecution(targetUrl, spaceDir), false);
    assert.equal(isDirectExecution(targetUrl, 'does-not-exist-sadock.js'), false);
  });
});

describe('runCli behavior and exit codes', () => {
  it('returns 0 and bilingual help with exactly five planned subcommands', () => {
    const empty = capture([]);
    const help = capture(['--help']);
    const short = capture(['-h']);
    assert.equal(empty.code, 0);
    assert.equal(help.code, 0);
    assert.equal(short.code, 0);
    assert.equal(empty.err, '');
    assert.equal(help.err, '');
    assert.equal(short.err, '');
    assert.equal(empty.out, help.out);
    assert.equal(empty.out, short.out);
    assert.match(empty.out, /Usage \/ 用法: sadock <command>/);
    assert.match(empty.out, /多引擎子代理编排器/);
    assert.match(empty.out, /Planned v0\.1 subcommands \/ 规划中的 v0\.1 子命令:/);
    assert.match(empty.out, /sadock v0\.0\.1/);
    assert.deepEqual(plannedNames(empty.out), [...PLANNED]);
    for (const line of empty.out.split('\n')) {
      if (/^  [a-z]/.test(line)) {
        assert.match(line, /[A-Za-z]/);
        assert.match(line, /[\u4e00-\u9fff]/);
      }
    }
  });

  it('returns 0 and prints sadock v0.0.1 for --version and -v', () => {
    assert.equal(VERSION, '0.0.1');
    for (const flag of ['--version', '-v'] as const) {
      const result = capture([flag]);
      assert.equal(result.code, 0, flag);
      assert.equal(result.err, '', flag);
      assert.equal(result.out, 'sadock v0.0.1', flag);
    }
  });

  it('directs async subcommands to runCliAsync on stderr with exit 1', () => {
    for (const cmd of ['mcp', 'ui', 'config'] as const) {
      const result = capture([cmd, ...(cmd === 'ui' ? ['--no-open'] : []), `--home=${spaceDir}`]);
      assert.equal(result.code, 1, cmd);
      assert.equal(result.out, '', cmd);
      assert.equal(
        result.err,
        `sadock: subcommand "${cmd}" requires async execution via runCliAsync(). Run "sadock --help" for usage.`,
        cmd,
      );
    }
  });

  it('sends unimplemented subcommands and unknown flags to stderr with exit 1', () => {
    for (const cmd of ['setup', 'uninstall'] as const) {
      const result = capture([cmd]);
      assert.equal(result.code, 1, cmd);
      assert.equal(result.out, '', cmd);
      assert.equal(
        result.err,
        `sadock: subcommand "${cmd}" is planned for v0.1 and not yet implemented in v${VERSION}. Run "sadock --help" for usage.`,
        cmd,
      );
    }
    const bogus = capture(['--bogus']);
    assert.equal(bogus.code, 1);
    assert.equal(bogus.out, '');
    assert.equal(
      bogus.err,
      'sadock: unknown command or flag "--bogus". Run "sadock --help" for usage.',
    );
  });

  it('runs the compiled CLI --version subprocess', () => {
    const distCli = resolve(repoRoot, 'dist/cli.js');
    const isolatedCli = resolve(dirname(fileURLToPath(import.meta.url)), '../src/cli.js');
    const cliPath = existsSync(distCli) ? distCli : isolatedCli;
    const output = execFileSync(process.execPath, [cliPath, '--version'], {
      encoding: 'utf8',
    });
    assert.equal(output, 'sadock v0.0.1\n');
  });
});

describe('thin SKILL.md contract', () => {
  it('stays inside the compact bilingual budget with six tools, N=6, and autopilot', () => {
    const skillPath = join(repoRoot, 'skills', 'subagent-dock', 'SKILL.md');
    const skill = readFileSync(skillPath, 'utf8');
    assert.ok(skill.trim().length > 0);
    const lineCount = countLines(skill);
    assert.ok(
      lineCount >= 25 && lineCount <= 45,
      `SKILL.md has ${lineCount} lines, expected 25..45 (~35)`,
    );
    assert.match(skill, /[\u4e00-\u9fff]/);
    assert.match(skill, /[A-Za-z]/);
    const mentioned = skill.match(/sadock_[a-z0-9_]+/g);
    assert.ok(mentioned);
    assert.deepEqual([...new Set(mentioned)].sort(), [...TOOLS].sort());
    assert.match(skill, /N = 6/);
    assert.match(skill, /N <= 6/);
    assert.match(skill, /N > 6/);
    assert.match(skill, /分水岭/);
    assert.match(skill, /write_paths/);
    assert.match(skill, /mutually-exclusive/);
    assert.match(skill, /两两互斥/);
    assert.match(skill, /Autopilot/);
    assert.match(skill, /Unattended/);
    assert.match(skill, /无人值守/);
  });
});

describe('Gate 1 and Gate 7 packaging', () => {
  it('omits claw-orchestrator from dependencies and ships a lockfile', () => {
    const pkgParsed: unknown = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));
    if (!isRecord(pkgParsed)) {
      assert.fail('package.json must be an object');
    }
    const depFields = [
      'dependencies',
      'devDependencies',
      'optionalDependencies',
      'peerDependencies',
    ] as const;
    for (const field of depFields) {
      const section: unknown = pkgParsed[field];
      if (section === undefined) {
        continue;
      }
      if (!isRecord(section)) {
        assert.fail(`${field} must be an object`);
      }
      assert.equal(Object.hasOwn(section, CLAW), false, field);
    }
    const lockPath = join(repoRoot, 'package-lock.json');
    assert.equal(existsSync(lockPath), true);
    const lockText = readFileSync(lockPath, 'utf8');
    assert.match(lockText, /"lockfileVersion"/);
    assert.equal(lockText.includes(CLAW), false);
  });

  it('packs the public manifest and excludes test/ and src/', () => {
    const env: NodeJS.ProcessEnv = { ...process.env };
    env['npm_config_cache'] = npmCacheDir;
    const npmExecPath = process.env['npm_execpath'];
    let stdout: string;
    if (npmExecPath && existsSync(npmExecPath)) {
      stdout = execFileSync(process.execPath, [npmExecPath, 'pack', '--dry-run', '--json'], {
        cwd: repoRoot,
        encoding: 'utf8',
        env,
      });
    } else {
      // On Windows, .cmd requires a shell and the sibling path may contain spaces.
      const isWindows = process.platform === 'win32';
      const npmBin = join(dirname(process.execPath), isWindows ? 'npm.cmd' : 'npm');
      const npmCommand = existsSync(npmBin) ? (isWindows ? `"${npmBin}"` : npmBin) : 'npm';
      stdout = execFileSync(npmCommand, ['pack', '--dry-run', '--json'], {
        cwd: repoRoot,
        encoding: 'utf8',
        env,
        shell: isWindows,
      });
    }
    const paths = packPaths(stdout);
    for (const required of PACK_REQUIRED) {
      assert.ok(paths.includes(required), `npm pack missing ${required}`);
    }
    for (const packedPath of paths) {
      const segments = packedPath.split('/');
      assert.equal(segments.includes('src'), false, packedPath);
      assert.equal(segments.includes('test'), false, packedPath);
    }
  });
});
