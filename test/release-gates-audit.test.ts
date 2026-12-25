/**
 * End-to-end release audit for v0.1.0, covering the concrete CLI, packaging,
 * host-installation, and entry-point checks in docs/PRD.md §7 Gates 1–7.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseDocument } from 'yaml';
import { runCliAsync, VERSION } from '../src/cli.js';
import { createDefaultEngineDrivers } from '../src/engines/index.js';
import { patchCodexConfigToml, runSadockSetup, unpatchCodexConfigToml } from '../src/setup/index.js';

const RELEASE_VERSION = '0.1.1';
const CLAW = '@enderfga/claw-orchestrator';
const COMMANDS = ['mcp', 'ui', 'setup', 'uninstall', 'config'] as const;
const tempRoots: string[] = [];

after(() => {
  for (const root of tempRoots) {
    const resolved = resolve(root);
    assert.equal(dirname(resolved), resolve(tmpdir()), `refusing to clean non-temp path ${resolved}`);
    rmSync(resolved, { recursive: true, force: true });
  }
});

function makeTemp(label: string): string {
  const root = mkdtempSync(join(tmpdir(), `sadock release ${label}-`));
  tempRoots.push(root);
  return root;
}

function seedCompiledSkillSource(): void {
  // The mandated isolated tsc --outDir has no package assets. Setup resolves
  // its source skill relative to its compiled module, so seed only that temp
  // output root from the checked-in fixture before invoking the CLI.
  const outputRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const compiledSkill = join(outputRoot, 'skills', 'subagent-dock', 'SKILL.md');
  if (existsSync(compiledSkill)) return;
  const checkedInSkill = resolve('skills', 'subagent-dock', 'SKILL.md');
  assert.ok(existsSync(checkedInSkill), `checked-in skill source missing at ${checkedInSkill}`);
  mkdirSync(dirname(compiledSkill), { recursive: true });
  writeFileSync(compiledSkill, readFileSync(checkedInSkill));
}

function isolatedEnv(root: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    HOME: root,
    USERPROFILE: root,
    AGY_CONFIG_DIR: join(root, 'agy config'),
    CODEX_HOME: join(root, 'codex home'),
    DSH_HOME: join(root, 'dsh home'),
    SADOCK_HOME: join(root, 'sadock home'),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

interface CliResult {
  readonly code: number;
  readonly out: string;
  readonly err: string;
}

async function captureAsync(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<CliResult> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCliAsync(argv, {
    stdout: (line) => out.push(line),
    stderr: (line) => err.push(line),
  }, {}, env);
  return { code, out: out.join('\n'), err: err.join('\n') };
}

describe('v0.1.1 PRD §7 Gates 1–7 release audit', () => {
  it('keeps the CLI, package manifest, and lockfile versions aligned without claw-orchestrator', () => {
    assert.equal(VERSION, RELEASE_VERSION);

    const packagePath = resolve('package.json');
    const lockPath = resolve('package-lock.json');
    const packageValue: unknown = JSON.parse(readFileSync(packagePath, 'utf8'));
    const lockValue: unknown = JSON.parse(readFileSync(lockPath, 'utf8'));
    assert.ok(isRecord(packageValue));
    assert.ok(isRecord(lockValue));
    assert.equal(packageValue['version'], RELEASE_VERSION);
    assert.ok(isRecord(packageValue['bin']));
    assert.equal(packageValue['bin']['sadock'], './dist/cli.js');
    const distCliText = readFileSync(resolve('dist/cli.js'), 'utf8');
    assert.ok(distCliText.startsWith('#!/usr/bin/env node\n'), 'dist/cli.js must carry node shebang');
    assert.equal(lockValue['version'], RELEASE_VERSION);
    assert.ok(isRecord(lockValue['packages']));
    const rootPackage: unknown = lockValue['packages'][''];
    assert.ok(isRecord(rootPackage));
    assert.equal(rootPackage['version'], RELEASE_VERSION);

    for (const [label, value] of [['package.json', packageValue], ['package-lock.json root', rootPackage]] as const) {
      for (const field of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'] as const) {
        const section = value[field];
        if (section === undefined) continue;
        assert.ok(isRecord(section), `${label}#${field} must be an object`);
        assert.equal(Object.hasOwn(section, CLAW), false, `${label}#${field}`);
      }
    }
    assert.equal(readFileSync(lockPath, 'utf8').includes(CLAW), false);
  });

  it('returns bilingual help successfully for all five formal async commands', async () => {
    const root = makeTemp('cli-help');
    const env = isolatedEnv(root);
    for (const command of COMMANDS) {
      const result = await captureAsync([command, '--help'], env);
      assert.equal(result.code, 0, command);
      assert.equal(result.err, '', command);
      assert.match(result.out, /Usage \/ 用法:/, command);
      assert.match(result.out, /[\u4e00-\u9fff]/, command);
      assert.match(result.out, new RegExp(`sadock ${command.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:\\s|$)`), command);
    }
  });

  it('dry-runs, mounts, syncs, and uninstalls only in isolated host homes without losing existing config', async () => {
    seedCompiledSkillSource();
    const root = makeTemp('setup-uninstall');
    const env = isolatedEnv(root);
    const codexHome = env['CODEX_HOME'];
    const dshHome = env['DSH_HOME'];
    const agyConfigDir = env['AGY_CONFIG_DIR'];
    const sadockHome = env['SADOCK_HOME'];
    assert.ok(codexHome && dshHome && agyConfigDir && sadockHome);

    mkdirSync(codexHome, { recursive: true });
    const originalCodex = '# retain unrelated Codex settings\n[mcp_servers.keep]\ncommand = "preserve-me"\n';
    writeFileSync(join(codexHome, 'config.toml'), originalCodex);
    const desktopDir = join(dshHome, 'profiles', 'desktop');
    mkdirSync(desktopDir, { recursive: true });
    const originalDsh = '# retain mcp-manager and YAML 1.2 off key\n- insert:\n    - id: mcp-manager\n      name: "@deepseek-ai/dsh-mcp-manager"\n      config:\n        off: true\n';
    writeFileSync(join(desktopDir, 'cordis.patch.yml'), originalDsh);
    const unrelatedAgy = join(agyConfigDir, 'plugins', 'unrelated', 'keep.txt');
    mkdirSync(dirname(unrelatedAgy), { recursive: true });
    writeFileSync(unrelatedAgy, 'untouched\n');

    const dryRun = await captureAsync(['setup', '--dry-run'], env);
    assert.equal(dryRun.code, 0, dryRun.err);
    assert.equal(dryRun.err, '');
    assert.match(dryRun.out, /Dry Run/);
    assert.equal(readFileSync(join(codexHome, 'config.toml'), 'utf8'), originalCodex);
    assert.equal(readFileSync(join(desktopDir, 'cordis.patch.yml'), 'utf8'), originalDsh);
    assert.equal(existsSync(sadockHome), false, 'dry-run must not create the backup home');

    const setup = await captureAsync(['setup', '--host=codex,dsh'], env);
    assert.equal(setup.code, 0, setup.err);
    assert.equal(setup.err, '');
    assert.match(readFileSync(join(codexHome, 'config.toml'), 'utf8'), /tool_timeout_sec = 180/);
    assert.match(readFileSync(join(codexHome, 'config.toml'), 'utf8'), /command = "preserve-me"/);
    const mountedDsh = readFileSync(join(desktopDir, 'cordis.patch.yml'), 'utf8');
    assert.match(mountedDsh, /id: mcp-manager/);
    assert.match(mountedDsh, /id: mcp-server-subagent-dock/);
    assert.match(mountedDsh, /toolCallTimeoutMs: 180000/);
    assert.match(mountedDsh, /off: true/);

    const sync = await captureAsync(['setup', '--sync'], env);
    assert.equal(sync.code, 0, sync.err);
    assert.equal(sync.err, '');
    for (const skillPath of [
      join(agyConfigDir, 'plugins', 'subagent-dock', 'skills', 'subagent-dock', 'SKILL.md'),
      join(codexHome, 'skills', 'subagent-dock', 'SKILL.md'),
      join(dshHome, 'skills', 'subagent-dock', 'SKILL.md'),
    ]) {
      assert.ok(existsSync(skillPath), `sync did not mount ${skillPath}`);
      assert.ok(readFileSync(skillPath, 'utf8').length > 0, `empty mounted skill ${skillPath}`);
    }

    const uninstall = await captureAsync(['uninstall'], env);
    assert.equal(uninstall.code, 0, uninstall.err);
    assert.equal(uninstall.err, '');
    assert.equal(readFileSync(join(codexHome, 'config.toml'), 'utf8'), originalCodex);
    assert.equal(readFileSync(join(desktopDir, 'cordis.patch.yml'), 'utf8'), originalDsh);
    assert.equal(readFileSync(unrelatedAgy, 'utf8'), 'untouched\n');
    assert.equal(existsSync(join(agyConfigDir, 'plugins', 'subagent-dock', 'plugin.json')), false);
    assert.equal(existsSync(join(codexHome, 'skills', 'subagent-dock', 'SKILL.md')), false);
    assert.equal(existsSync(join(dshHome, 'skills', 'subagent-dock', 'SKILL.md')), false);
  });

  it('runs the compiled config CLI through a symlink whose path contains spaces', () => {
    const root = makeTemp('compiled cli symlink');
    const env = isolatedEnv(root);
    const distCli = resolve('dist/cli.js');
    assert.ok(existsSync(distCli), `compiled CLI missing at ${distCli}`);
    const linkDir = join(root, 'linked executable path with spaces');
    mkdirSync(linkDir, { recursive: true });
    const symlinkWithSpaces = join(linkDir, 'sadock CLI.js');
    symlinkSync(distCli, symlinkWithSpaces);
    assert.equal(lstatSync(symlinkWithSpaces).isSymbolicLink(), true);

    const output = execFileSync(process.execPath, [
      symlinkWithSpaces,
      'config',
      'show',
      `--home=${join(root, 'explicit sadock home')}`,
    ], { encoding: 'utf8', env });
    const parsed: unknown = JSON.parse(output);
    assert.ok(isRecord(parsed));
    assert.equal(parsed['config_version'], 1);
    assert.equal(parsed['language'], 'zh-CN');
    assert.ok(isRecord(parsed['daemon']));
    assert.equal(parsed['daemon']['preferred_port'], 47621);
    assert.ok(isRecord(parsed['engines_bin']));
  });

  it('writes a valid YAML 1.2 DSH desktop MCP entry when a usable dsh binary is available', async (t) => {
    const root = makeTemp('dsh YAML');
    const env = isolatedEnv(root);
    const dshProbe = await createDefaultEngineDrivers({ homeDir: root }).dsh.probe({ forceRefresh: true });
    const dshCommand = env['DSH_BIN']?.trim() || dshProbe.resolved_bin || 'dsh';
    const probe = spawnSync(dshCommand, ['--version'], {
      cwd: root,
      env,
      encoding: 'utf8',
      timeout: 10_000,
      windowsHide: true,
    });
    if (probe.error || probe.status !== 0) {
      const probeErrorCode = (probe.error as NodeJS.ErrnoException | undefined)?.code;
      const reason = probeErrorCode ?? `exit status ${String(probe.status)}${probe.signal ? `, signal ${probe.signal}` : ''}`;
      t.skip(`DSH binary ${JSON.stringify(dshCommand)} is unavailable or unusable (${reason}); no setup was run.`);
      return;
    }

    const dshHome = env['DSH_HOME'];
    assert.ok(dshHome);
    const desktopDir = join(dshHome, 'profiles', 'desktop');
    mkdirSync(desktopDir, { recursive: true });
    const cordisPath = join(desktopDir, 'cordis.patch.yml');
    writeFileSync(cordisPath, '[]\n');
    const tempPaths = {
      dshHomeDir: dshHome,
      skillSourcePath: resolve('skills', 'subagent-dock', 'SKILL.md'),
    };
    const result = await runSadockSetup({ hosts: ['dsh'], paths: tempPaths, env });
    assert.equal(result.operation, 'setup');

    const document = parseDocument(readFileSync(cordisPath, 'utf8'), { version: '1.2' });
    assert.deepEqual(document.errors, [], 'generated Cordis configuration must parse as YAML 1.2');
    const patches: unknown = document.toJS();
    assert.ok(Array.isArray(patches), 'Cordis patches must be a YAML sequence');
    const entries: unknown[] = [];
    for (const patch of patches) {
      if (!isRecord(patch) || !Array.isArray(patch['insert'])) continue;
      for (const entry of patch['insert']) {
        if (isRecord(entry) && entry['id'] === 'mcp-server-subagent-dock') entries.push(entry);
      }
    }
    assert.equal(entries.length, 1, 'expected exactly one subagent-dock server mount');
    assert.deepEqual(entries[0], {
      id: 'mcp-server-subagent-dock',
      name: '@deepseek-ai/dsh-mcp-manager/server',
      config: {
        serverName: 'subagent-dock',
        transport: 'stdio',
        command: result.paths.nodeExecPath,
        args: [result.paths.cliEntryPath, 'mcp', '--host=dsh'],
        toolCallTimeoutMs: 180_000,
      },
    });
  });

  it('rejects invalid CLI flags with exit code 1 and cleans up Codex subtables on uninstall', async () => {
    const root = makeTemp('cli-negative');
    const env = isolatedEnv(root);

    for (const badArgs of [
      ['uninstall', '--sync'],
      ['setup', '--host=unknown_host'],
      ['setup', '--host=codex,'],
      ['ui', '--port=99999'],
      ['config', 'set-bin', 'dsh', 'relative/bin/dsh'],
    ] as const) {
      const res = await captureAsync(badArgs, env);
      assert.equal(res.code, 1, `expected exit 1 for ${badArgs.join(' ')}`);
      assert.ok(res.err.length > 0);
    }

    // Codex subtable [mcp_servers.subagent-dock.env] preserved on install & removed cleanly on uninstall
    const withSubtable = [
      '# keep header comment',
      '[mcp_servers.subagent-dock]',
      'command = "/old/node"',
      'args = ["/old/cli.js", "mcp", "--host=codex"]',
      'tool_timeout_sec = 60',
      '',
      '[mcp_servers.subagent-dock.env]',
      'SADOCK_HOME = "/tmp/custom"',
      '',
      '[mcp_servers.keep]',
      'command = "keep-bin"',
      '',
    ].join('\n');
    const patched = patchCodexConfigToml(withSubtable, '/new/node', '/new/cli.js');
    assert.match(patched, /command = "\/new\/node"/);
    assert.match(patched, /tool_timeout_sec = 180/);
    assert.match(patched, /\[mcp_servers\.subagent-dock\.env\]/);
    const unpatched = unpatchCodexConfigToml(patched);
    assert.doesNotMatch(unpatched, /subagent-dock/);
    assert.match(unpatched, /# keep header comment/);
    assert.match(unpatched, /\[mcp_servers\.keep\]/);
  });
});
