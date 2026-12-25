import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, sep } from 'node:path';
import { test } from 'node:test';
import { parse as parseToml } from 'smol-toml';
import { parse as parseYaml, parseDocument } from 'yaml';
import { DshHeadlessDriver } from '../../src/engines/dsh-driver.js';
import {
  runSadockSetup, runSadockUninstall, type BackupManifest, type HostPathsConfig, type SetupRunResult,
} from '../../src/setup/index.js';

const POSIX = process.platform !== 'win32';
const VERSION = '0.0.0-m6-test';
const STAMP = `<!-- sadock-skill-version: ${VERSION} -->`;
const SKILL_BODY = 'Run subagents with `sadock_dispatch`.';
const SKILL_SOURCE = `---\nname: subagent-dock\ndescription: Orchestrate subagents.\n---\n\n# Subagent Dock\n\n${SKILL_BODY}\n`;
const AGY_SIBLING = `${JSON.stringify({ name: 'agy-powertools', version: '1.0.0' }, null, 2)}\n`;
const NODE_REPL = { command: 'node', args: ['repl.js'] };
const CODEX_TOML = '# user comment\nmodel = "gpt-5"\n\n[mcp_servers.node_repl]\ncommand = "node"\nargs = ["repl.js"]\n';
const DSH_DESKTOP = `# desktop patch: user owned
- id: llm-pi-ai
  config:
    reasoningEfforts:
      "off": "none"
      max: "max"
    models: !!js |
      process.env.DSH_MODELS ?? []

# MCP servers live below
- id: mcp-manager
  config:
    allowHttp: false
# end of user patch
`;
const profileSentinel = (name: string): string => `- id: ${name}-only\n  config:\n    note: never touched\n`;
const YAML_JS_TAG = [{ tag: 'tag:yaml.org,2002:js', resolve: (scalar: string) => scalar }];
const PLAN_FRESH = [
  'agy create agy/plugins/subagent-dock/README.md',
  'agy create agy/plugins/subagent-dock/assets/logo.svg',
  'agy create agy/plugins/subagent-dock/mcp_config.json',
  'agy create agy/plugins/subagent-dock/plugin.json',
  'agy create agy/plugins/subagent-dock/skills/subagent-dock/SKILL.md',
  'codex create codex/skills/subagent-dock/SKILL.md',
  'codex update codex/config.toml',
  'dsh create dsh/skills/subagent-dock/SKILL.md',
  'dsh update dsh/profiles/desktop/cordis.patch.yml',
];

/** Everything lives under one mkdtemp root: the four host homes, the skill source and the launch paths. */
function createFixture() {
  const root = mkdtempSync(join(tmpdir(), 'sadock-m6-13-'));
  const write = (path: string, content: string): string => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content, { mode: 0o600 });
    return path;
  };
  const file = {
    agySibling: write(join(root, 'agy', 'plugins', 'agy-powertools', 'plugin.json'), AGY_SIBLING),
    codexConfig: write(join(root, 'codex', 'config.toml'), CODEX_TOML),
    dshDesktop: write(join(root, 'dsh', 'profiles', 'desktop', 'cordis.patch.yml'), DSH_DESKTOP),
    dshHeadless: write(join(root, 'dsh', 'profiles', 'headless', 'cordis.patch.yml'), profileSentinel('headless')),
    dshAcp: write(join(root, 'dsh', 'profiles', 'acp', 'cordis.patch.yml'), profileSentinel('acp')),
  };
  mkdirSync(join(root, 'sadock'), { recursive: true });
  const paths: HostPathsConfig = {
    agyConfigDir: join(root, 'agy'),
    codexHomeDir: join(root, 'codex'),
    dshHomeDir: join(root, 'dsh'),
    sadockHomeDir: join(root, 'sadock'),
    nodeExecPath: join(root, 'runtime', 'node'),
    cliEntryPath: join(root, 'runtime', 'cli.js'),
    skillSourcePath: write(join(root, 'skill-source', 'SKILL.md'), SKILL_SOURCE),
    version: VERSION,
  };
  return { root, paths, file };
}

/** One line per entry: relative path, mode, and a digest of the bytes (or link target). */
function snapshotTree(root: string): string[] {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .map((entry) => {
      const path = join(entry.parentPath, entry.name);
      const stat = lstatSync(path);
      const bytes = stat.isSymbolicLink() ? readlinkSync(path) : stat.isFile() ? readFileSync(path) : '';
      return `${relative(root, path)} ${stat.mode & 0o777} ${createHash('sha256').update(bytes).digest('hex')}`;
    })
    .sort();
}

function planOf(result: SetupRunResult, root: string): string[] {
  return result.actions
    .map((action) => `${action.host} ${action.kind} ${relative(root, action.path).split(sep).join('/')}`)
    .sort();
}

function assertNoSymlinks(result: SetupRunResult): void {
  for (const action of result.actions) {
    if (action.kind === 'create' || action.kind === 'update') assert.equal(lstatSync(action.path).isSymbolicLink(), false, action.path);
  }
}

function assertMode(path: string, mode: number): void {
  if (POSIX) assert.equal(lstatSync(path).mode & 0o777, mode, path);
}

function parseCordis(text: string): unknown[] {
  const doc = parseDocument(text, { version: '1.2', customTags: YAML_JS_TAG });
  assert.deepEqual(doc.errors, [], text);
  return doc.toJS() as unknown[];
}

const DSH_ITEMS = parseCordis(DSH_DESKTOP);

/** Every original line (comments, quoted keys, tags) must survive, in order. */
function assertRetainsLines(original: string, next: string): void {
  const lines = next.split('\n');
  let cursor = 0;
  for (const line of original.split('\n')) {
    cursor = lines.indexOf(line, cursor);
    assert.notEqual(cursor, -1, `lost line: ${line}`);
    cursor += 1;
  }
}

function readStampedSkill(path: string): string {
  const stat = lstatSync(path);
  assert.ok(stat.isFile() && !stat.isSymbolicLink(), `${path} must be a regular file`);
  const text = readFileSync(path, 'utf8');
  assert.ok(text.trimEnd().endsWith(STAMP) && text.includes(SKILL_BODY), `${path} must carry the skill body and stamp`);
  return text;
}

test('dry-run returns the full plan and preview with zero disk side effects', async () => {
  const fx = createFixture();
  try {
    const before = snapshotTree(fx.root);
    const plan = await runSadockSetup({ dryRun: true, paths: fx.paths });
    assert.deepEqual([plan.operation, plan.dryRun, plan.hosts], ['setup', true, ['agy', 'codex', 'dsh']]);
    assert.equal(plan.backupDir, undefined);
    assert.deepEqual(planOf(plan, fx.root), PLAN_FRESH);
    for (const action of plan.actions) {
      assert.equal(typeof action.nextContent, 'string', action.path);
      assert.ok(action.previewDiff.trim().length > 0, action.path);
    }
    assert.ok(plan.summaryLines.some((line) => line.includes('zero files written')));
    const warnings = plan.summaryLines.filter((line) => line.startsWith('[DEPRECATION]'));
    assert.match(warnings.join(' '), /将移除.*will remove/);
    for (const term of ['v0.2.0', '--host=codex', '--host=dsh', 'dsh-plugin-subagent-dock', 'mcp_config.json']) {
      assert.ok(warnings.every((line) => line.includes(term)));
    }
    for (const host of ['agy', 'codex', 'dsh'] as const) {
      const single = await runSadockSetup({ dryRun: true, paths: fx.paths, hosts: [host] });
      assert.equal(single.summaryLines.some((line) => line.startsWith('[DEPRECATION]')), host !== 'agy');
    }
    assert.deepEqual(snapshotTree(fx.root), before);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test('three hosts: format-preserving install, idempotent rerun, sync repair, uninstall', async () => {
  const fx = createFixture();
  const { paths, file } = fx;
  const pluginDir = join(paths.agyConfigDir, 'plugins', 'subagent-dock');
  const skill = (home: string) => join(home, 'skills', 'subagent-dock', 'SKILL.md');
  const skills = { agy: skill(pluginDir), codex: skill(paths.codexHomeDir), dsh: skill(paths.dshHomeDir) };
  const server = (host: string, extra: Record<string, unknown> = {}) => ({
    command: paths.nodeExecPath, args: [paths.cliEntryPath, 'mcp', `--host=${host}`], ...extra,
  });
  const mounted = {
    insert: [{ id: 'mcp-server-subagent-dock', name: '@deepseek-ai/dsh-mcp-manager/server',
      config: { serverName: 'subagent-dock', transport: 'stdio', ...server('dsh'), toolCallTimeoutMs: 180_000 } }],
  };
  /** Sibling content that every phase must leave intact. */
  const assertNeighboursIntact = (): void => {
    assert.equal(readFileSync(file.agySibling, 'utf8'), AGY_SIBLING);
    assert.ok(readFileSync(file.codexConfig, 'utf8').startsWith('# user comment\nmodel = "gpt-5"\n'));
    const desktop = readFileSync(file.dshDesktop, 'utf8');
    assertRetainsLines(DSH_DESKTOP, desktop);
    assert.ok(desktop.includes('"off": "none"') && desktop.includes('!!js |'), 'quoted key and tag must survive');
    assert.deepEqual(readFileSync(file.dshHeadless), Buffer.from(profileSentinel('headless')));
    assert.deepEqual(readFileSync(file.dshAcp), Buffer.from(profileSentinel('acp')));
    assertMode(file.codexConfig, 0o600);
    assertMode(file.dshDesktop, 0o600);
  };
  try {
    // Install: one timestamped backup, real files only, formats preserved.
    const first = await runSadockSetup({ paths });
    assert.deepEqual(planOf(first, fx.root), PLAN_FRESH);
    assertNoSymlinks(first);
    const backupDir = first.backupDir;
    assert.ok(backupDir !== undefined && dirname(dirname(backupDir)) === paths.sadockHomeDir);
    assert.match(basename(backupDir), /^setup-\d{8}T\d{9}Z-[0-9a-f]{8}$/);
    assertMode(backupDir, 0o700);
    const manifest = JSON.parse(readFileSync(join(backupDir, 'manifest.json'), 'utf8')) as BackupManifest;
    assert.deepEqual([manifest.operation, manifest.backupDir, manifest.hosts], ['setup', backupDir, ['agy', 'codex', 'dsh']]);
    assert.deepEqual(manifest.entries.map((entry) => entry.originalPath).sort(), first.actions.map((action) => action.path).sort());
    const originals = new Map([[file.codexConfig, CODEX_TOML], [file.dshDesktop, DSH_DESKTOP]]);
    for (const entry of manifest.entries) {
      assert.ok(entry.originalPath.startsWith(`${fx.root}${sep}`), entry.originalPath);
      const original = originals.get(entry.originalPath);
      assert.equal(entry.existed, original !== undefined, entry.originalPath);
      if (original === undefined) continue;
      assert.ok(entry.backupFile !== undefined, entry.originalPath);
      assert.equal(readFileSync(entry.backupFile, 'utf8'), original);
      assertMode(entry.backupFile, 0o600);
      if (POSIX) assert.equal(entry.mode, 0o600);
    }

    assert.deepEqual(readdirSync(pluginDir).sort(), ['README.md', 'assets', 'mcp_config.json', 'plugin.json', 'skills']);
    assert.equal(existsSync(join(pluginDir, 'config.json')), false);
    const plugin = JSON.parse(readFileSync(join(pluginDir, 'plugin.json'), 'utf8')) as Record<string, unknown>;
    assert.deepEqual([plugin['name'], plugin['version'], plugin['logo']], ['subagent-dock', VERSION, 'assets/logo.svg']);
    assert.ok(String(plugin['description']).length > 0 && (plugin['suggestedPrompts'] as string[]).length > 0);
    const mcp = JSON.parse(readFileSync(join(pluginDir, 'mcp_config.json'), 'utf8')) as { mcpServers: unknown };
    assert.deepEqual(mcp.mcpServers, { 'subagent-dock': server('agy') });
    assert.match(readFileSync(join(pluginDir, 'assets', 'logo.svg'), 'utf8'), /^<svg[\s\S]*<\/svg>\n$/);
    assert.match(readFileSync(join(pluginDir, 'README.md'), 'utf8'), /^# Subagent Dock/);

    const codexInstalled = readFileSync(file.codexConfig, 'utf8');
    assert.deepEqual(structuredClone(parseToml(codexInstalled)),
      { model: 'gpt-5', mcp_servers: { node_repl: NODE_REPL, 'subagent-dock': server('codex', { tool_timeout_sec: 180 }) } });
    const desktopInstalled = readFileSync(file.dshDesktop, 'utf8');
    assert.doesNotMatch(desktopInstalled, /^\s*enabled:/m);
    assert.deepEqual(parseCordis(desktopInstalled), [...DSH_ITEMS, mounted]);
    assertNeighboursIntact();
    const stamped = { agy: readStampedSkill(skills.agy), codex: readStampedSkill(skills.codex), dsh: readStampedSkill(skills.dsh) };
    assert.equal(stamped.agy, stamped.codex);
    assert.equal(stamped.agy, stamped.dsh);

    // Rerun: every action is a no-op and nothing is written.
    const installed = snapshotTree(fx.root);
    const second = await runSadockSetup({ paths });
    assert.deepEqual(planOf(second, fx.root), PLAN_FRESH.map((entry) => entry.replace(/ (create|update) /, ' noop ')).sort());
    assert.equal(second.backupDir, undefined);
    assert.deepEqual(snapshotTree(fx.root), installed);

    // Sync: a stale skill and a symlinked skill become the stamped regular file; host configs stay untouched.
    writeFileSync(skills.codex, '# stale skill without stamp\n');
    unlinkSync(skills.agy);
    const decoy = join(fx.root, 'decoy.md');
    writeFileSync(decoy, 'decoy\n');
    if (POSIX) symlinkSync(decoy, skills.agy);
    else writeFileSync(skills.agy, '# stale skill\n');
    const synced = await runSadockSetup({ paths, sync: true });
    assert.deepEqual(planOf(synced, fx.root).filter((entry) => !entry.includes(' noop ')), [
      'agy update agy/plugins/subagent-dock/skills/subagent-dock/SKILL.md',
      'codex update codex/skills/subagent-dock/SKILL.md',
    ]);
    assert.equal(readStampedSkill(skills.agy), stamped.agy);
    assert.equal(readFileSync(decoy, 'utf8'), 'decoy\n');
    assert.equal(readStampedSkill(skills.codex), stamped.codex);
    assert.equal(readFileSync(file.codexConfig, 'utf8'), codexInstalled);
    assert.equal(readFileSync(file.dshDesktop, 'utf8'), desktopInstalled);

    // Uninstall: only subagent-dock artifacts go away; a second pass has nothing left to do.
    const removed = await runSadockUninstall({ paths });
    assertNoSymlinks(removed);
    assert.match(basename(removed.backupDir ?? ''), /^uninstall-\d{8}T\d{9}Z-[0-9a-f]{8}$/);
    assert.deepEqual([existsSync(pluginDir), existsSync(dirname(skills.codex)), existsSync(dirname(skills.dsh))], [false, false, false]);
    // The originals come back byte-for-byte; removing a trailing section may only leave one newline behind.
    assert.ok([CODEX_TOML, `${CODEX_TOML}\n`].includes(readFileSync(file.codexConfig, 'utf8')));
    assert.ok([DSH_DESKTOP, `${DSH_DESKTOP}\n`].includes(readFileSync(file.dshDesktop, 'utf8')));
    assertNeighboursIntact();
    const again = await runSadockUninstall({ paths });
    assert.equal(again.backupDir, undefined);
    assert.ok(again.actions.every((action) => action.kind === 'noop'));
    assert.deepEqual(planOf(await runSadockSetup({ paths }), fx.root), PLAN_FRESH);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

type DshDeps = ConstructorParameters<typeof DshHeadlessDriver>;
type ExitResult = Awaited<Awaited<ReturnType<DshDeps[1]['spawn']>>['exit']>;
type Plugin = { id: string; config: Record<string, unknown> };

const DSH_BINARY = '/fake/bin/dsh';
const dumpConfig = (efforts: string): string => `- { id: mcp-manager, config: { allowHttp: false } }
- id: llm-pi-ai
  config:
    apiKey: sk-fake
    models:
      - id: gpt-5
        contextWindow: 400000
      - id: deepseek-v4
        supportsReasoning: true
    reasoningEfforts:
      ${efforts}
      max: "max"
    streamIdleTimeoutMs: 600000
`;

/** The real driver over a fake discovery and process runner (typed by the public constructor). */
async function spawnAttempt(root: string, dump: string, streamIdleTimeoutMs: number) {
  const stopped: ExitResult = {
    exitCode: 130, signal: 'SIGTERM', timedOut: false, stoppedByCaller: true, durationMs: 0, stdoutTail: '', stderrTail: '',
    cleanupStrategy: 'posix-pgid',
  };
  const noArchive = async (): Promise<never> => { throw new Error('no archive in this fixture'); };
  let dumpCalls = 0;
  let args: readonly string[] = [];
  let exit: (result: ExitResult) => void = () => assert.fail('spawn() was not called');
  const processRunner: DshDeps[1] = {
    async runBuffered(request) {
      const isDump = request.args.includes('--dump-config');
      if (isDump) dumpCalls += 1;
      return { ...stopped, stdout: isDump ? dump : '', stderr: '', exitCode: 0, signal: null, stoppedByCaller: false };
    },
    async spawn(request) {
      args = request.args;
      return {
        pid: 4242, fingerprint: { pid: 4242, process_start_time: 1 }, cleanupStrategy: 'posix-pgid',
        exit: new Promise<ExitResult>((resolve) => { exit = resolve; }), stop: async () => { exit(stopped); },
      };
    },
  };
  const driver = new DshHeadlessDriver(
    { discover: async () => ({ engine: 'dsh', available: true, resolved_bin: DSH_BINARY, source: 'path', readonly_tier: 2 }) },
    processRunner,
    { verifyFile: noArchive, verifyBuffer: noArchive },
    join(root, 'dsh-home'),
  );
  const handle = await driver.spawnAttempt({
    jobId: 'job-1', batchId: 'batch-1', attempt: 1, engine: 'dsh', model: 'fake-model', channel: 'fake',
    prompt: 'ping', cwd: root, permissionMode: 'read-only', readonlyTier: 2, writePaths: [], env: {},
    logPaths: { stdout: join(root, 'stdout.log'), stderr: join(root, 'stderr.log') },
    strictHardSandbox: false, streamIdleTimeoutMs,
  });
  return { args, dumpCalls, finish: async () => { await handle.stop(); await handle.result; } };
}

test('DshHeadlessDriver --patch: a matching idle value skips llm-pi-ai, a new one keeps the full llm-pi-ai config', { timeout: 30_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'sadock-m6-13-dsh-'));
  const patchFiles: string[] = [];
  try {
    const same = await spawnAttempt(root, dumpConfig('"off": "none"'), 600_000);
    assert.equal(same.dumpCalls, 1, 'the skip must come from the dumped config');
    assert.deepEqual(same.args.slice(0, 2), ['--profile', 'headless']);
    assert.equal(same.args[2], '--patch', '--patch stays before headless app flags');
    const samePatchFile = same.args[3] ?? '';
    assert.match(samePatchFile, /^.+sadock-dsh-patch-.+\.yaml$/);
    patchFiles.push(samePatchFile);
    assertMode(samePatchFile, 0o600);
    const samePatch = parseYaml(readFileSync(samePatchFile, 'utf8'), { version: '1.2' }) as Plugin[];
    assert.equal(samePatch.some((item) => item.id === 'llm-pi-ai'), false, 'matching idle value skips llm-pi-ai entry');
    assert.equal(samePatch.some((item) => item.id === 'agent-default-model'), true);
    await same.finish();
    assert.equal(existsSync(samePatchFile), false, 'the driver removes its temporary patch');
    for (const efforts of ['"off": "none"', 'off: none']) {
      const changed = await spawnAttempt(root, dumpConfig(efforts), 300_000);
      assert.equal(changed.args[2], '--patch');
      const patchFile = changed.args[changed.args.indexOf('--patch') + 1] ?? '';
      assert.match(patchFile, /^.+sadock-dsh-patch-.+\.yaml$/);
      patchFiles.push(patchFile);
      assertMode(patchFile, 0o600);
      const text = readFileSync(patchFile, 'utf8');
      const target = (parseYaml(dumpConfig(efforts), { version: '1.2' }) as Plugin[]).find((item) => item.id === 'llm-pi-ai');
      const patch = parseYaml(text, { version: '1.2' }) as Plugin[];
      const llmPatch = patch.find((item) => item.id === 'llm-pi-ai');
      assert.ok(target !== undefined);
      assert.ok(llmPatch !== undefined, 'changed idle value injects llm-pi-ai entry');
      assert.equal(patch.some((item) => item.id === 'agent-default-model'), true);
      assert.deepEqual(llmPatch.config['models'], target.config['models']);
      assert.deepEqual(llmPatch.config['reasoningEfforts'], { off: 'none', max: 'max' }, 'off stays a string key');
      assert.deepEqual(llmPatch.config, { ...target.config, streamIdleTimeoutMs: 300_000 });
      assert.doesNotMatch(text, /^\s*false:/m);
      await changed.finish();
      assert.equal(existsSync(patchFile), false, 'the driver removes its temporary patch');
    }
    assert.deepEqual(readdirSync(root), []);
  } finally {
    for (const patchFile of patchFiles) rmSync(patchFile, { force: true });
    rmSync(root, { recursive: true, force: true });
  }
});
