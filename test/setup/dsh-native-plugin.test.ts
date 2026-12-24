import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';
import { test, type TestContext } from 'node:test';
import * as ts from 'typescript';
import { parse as parseYaml, parseDocument, stringify as stringifyYaml } from 'yaml';
import { DshHeadlessDriver } from '../../src/engines/dsh-driver.js';
import type { EngineAttemptContext } from '../../src/shared/contracts.js';
import { patchDshDesktopCordisYaml } from '../../src/setup/dsh-installer.js';
import {
  DSH_UI_PLUGIN_ENTRY_ID,
  DSH_UI_PLUGIN_PACKAGE_NAME,
  buildDshPluginBundleFiles,
  runSadockSetup,
  runSadockUninstall,
  type BackupManifest,
  type FilePlanAction,
  type HostPathsConfig,
  type SetupRunResult,
} from '../../src/setup/index.js';

const POSIX = process.platform !== 'win32';
const VERSION = '0.0.0-dsh-plugin-test';
const STAMP = `<!-- sadock-skill-version: ${VERSION} -->`;
const SKILL_BODY = 'Run subagents with `sadock_dispatch`.';
const SKILL_SOURCE = `---\nname: subagent-dock\ndescription: Orchestrate subagents.\n---\n\n# Subagent Dock\n\n${SKILL_BODY}\n`;
const USER_CORDIS = '# user owned patch\n- insert:\n    - id: user-bundle\n      name: user-bundle\n';
const canonicalJson = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;
const profileSentinel = (name: string): string => `- id: ${name}-only\n  config:\n    note: never touched\n`;
const pluginFile = (profileDir: string, ...names: string[]): string =>
  join(profileDir, 'node_modules', DSH_UI_PLUGIN_PACKAGE_NAME, ...names);

test('DSH setup refuses to take over a connector with the same serverName but a different id', () => {
  const existing = `- insert:\n    - id: user-owned-dock\n      name: "@deepseek-ai/dsh-mcp-manager/server"\n      config:\n        serverName: subagent-dock\n        transport: stdio\n`;
  assert.throws(
    () => patchDshDesktopCordisYaml(existing, '/bin/node', '/opt/subagent-dock/dist/cli.js'),
    /Refusing to take over a DSH connector/,
  );
});

function fileOf(files: Readonly<Record<string, string>>, name: string): string {
  const content = files[name];
  assert.ok(content !== undefined && content.length > 0, `${name} must be generated and non-empty`);
  return content;
}

/** `node:vm` only offers a script goal without a flag, so the grammar of the ES modules is checked with the TypeScript parser. */
function assertParsesAsEsModule(source: string): void {
  const { diagnostics } = ts.transpileModule(source, {
    reportDiagnostics: true,
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2023 },
  });
  assert.ok(Array.isArray(diagnostics));
  assert.deepEqual((diagnostics ?? []).map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')), []);
}

function tempRoot(t: TestContext, prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

/** One line per entry: relative path, mode, and a digest of the bytes (or the link target). */
function snapshotTree(root: string): string[] {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .map((entry) => {
      const path = join(entry.parentPath, entry.name);
      const stat = lstatSync(path);
      const bytes = stat.isSymbolicLink() ? readlinkSync(path) : stat.isFile() ? readFileSync(path) : '';
      return `${relative(root, path).split(sep).join('/')} ${stat.mode & 0o777} ${createHash('sha256').update(bytes).digest('hex')}`;
    })
    .sort();
}

function assertNoSymlinks(root: string): void {
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    assert.equal(lstatSync(path).isSymbolicLink(), false, `${relative(root, path)} must be a real file or directory`);
  }
}

interface ClientModule {
  readonly name: string;
  readonly inject: readonly string[];
  readonly apply: (ctx: unknown) => void;
}

interface ClientRegistration {
  readonly id: string;
  readonly factory: (require: (module: string) => unknown) => ClientModule;
}

test('buildDshPluginBundleFiles emits a four-file DSH UI plugin whose client registers the sidebar tab', async (t) => {
  const options = { version: VERSION, nodeExecPath: '/runtime/node', cliEntryPath: '/runtime/cli.js' };
  const files = buildDshPluginBundleFiles(options);
  assert.deepEqual(Object.keys(files).sort(), ['cordis.patch.yml', 'lib/client.js', 'lib/index.js', 'package.json']);

  const manifest = JSON.parse(fileOf(files, 'package.json')) as Record<string, unknown>;
  assert.deepEqual([manifest['name'], manifest['version'], manifest['type'], manifest['main']],
    [DSH_UI_PLUGIN_PACKAGE_NAME, VERSION, 'module', './lib/index.js']);
  const dsh = manifest['dsh'] as Record<string, unknown>;
  assert.equal(dsh['manifestVersion'], 1);
  assert.deepEqual(dsh['bundle'], { patch: './cordis.patch.yml' });
  const client = dsh['client'] as { platform: string; inject: string[] };
  assert.equal(client.platform, 'web');
  assert.ok(client.inject.length >= 2 && client.inject.every((dependency) => dependency.startsWith('@deepseek-ai/dsh-client-')));

  // A DSH patch file is a top-level sequence, the shape the profile installer insists on as well.
  const patch = parseYaml(fileOf(files, 'cordis.patch.yml'), { version: '1.2' }) as Array<{ insert: Array<{ id: string; name: string }> }>;
  assert.deepEqual(patch, [{ insert: [{ id: DSH_UI_PLUGIN_ENTRY_ID, name: DSH_UI_PLUGIN_PACKAGE_NAME }] }]);

  // The client half talks to the host half over exactly the two endpoints the host intercepts.
  const clientSource = fileOf(files, 'lib/client.js');
  assertParsesAsEsModule(clientSource);
  assert.match(clientSource, /window\.__ModuleLoader__\.load\(/);
  assert.match(clientSource, /sidebarRightTabs\.register\(/);
  assert.match(clientSource, /rpc\.call\('\/api', 'subagent-dock\/html'/);
  assert.match(clientSource, /rpc\.call\('\/api', 'subagent-dock\/tool'/);
  assert.match(clientSource, /sandbox: 'allow-scripts'/);

  // Loading the client needs nothing but the module loader and `react`.
  const loaded: Array<{ id: string; factory: (require: (module: string) => unknown) => ClientModule }> = [];
  runInNewContext(clientSource, {
    window: { __ModuleLoader__: { load: (registration: ClientRegistration) => loaded.push(registration) } },
  });
  const registration = loaded[0];
  assert.ok(registration);
  assert.equal(registration.id, DSH_UI_PLUGIN_PACKAGE_NAME);
  const required: string[] = [];
  const plugin = registration.factory((module) => {
    required.push(module);
    return { createElement: () => null };
  });
  assert.deepEqual(required, ['react']);
  assert.equal(plugin.name, 'subagent-dock-client');
  assert.ok(plugin.inject.includes('connection') && plugin.inject.includes('sidebarRightTabs'), plugin.inject.join(','));

  const registeredTabs: Array<Record<string, unknown>> = [];
  plugin.apply({
    effect: (setup: () => unknown) => setup(),
    locale: { register: () => undefined, bind: (key: string) => key },
    sidebarRightTabs: { register: (tab: Record<string, unknown>) => registeredTabs.push(tab) },
    slots: { inject: () => undefined, register: () => undefined },
  });
  assert.equal(registeredTabs.length, 1);
  assert.deepEqual([registeredTabs[0]?.['id'], registeredTabs[0]?.['kind']], [DSH_UI_PLUGIN_PACKAGE_NAME, 'subagent-dock']);

  // The host half embeds the CLI entry as a JSON literal, so a hostile path cannot break the generated program.
  const hostile = 'C:\\odd "path"\\`dir`\\${HOME}\\cli.js\n';
  const hostileSource = fileOf(buildDshPluginBundleFiles({ ...options, cliEntryPath: hostile }), 'lib/index.js');
  assert.ok(hostileSource.includes(`const entry = ${JSON.stringify(hostile)};`));
  assertParsesAsEsModule(hostileSource);

  await checkHostHalf(t);
});

/** Writes the generated host half into a fake profile and drives it against a fake daemon launcher. */
async function checkHostHalf(t: TestContext): Promise<void> {
  const root = tempRoot(t, 'sadock-dsh-plugin-');
  const runtime = join(root, 'runtime with space $ `tick`');
  const cliEntry = join(runtime, 'cli entry.js');
  const pluginDir = join(root, 'profile', 'node_modules', DSH_UI_PLUGIN_PACKAGE_NAME);
  const dashboardHtml = '<!doctype html><html><body>dashboard</body></html>';

  const files = buildDshPluginBundleFiles({ version: VERSION, nodeExecPath: process.execPath, cliEntryPath: cliEntry });
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(pluginDir, name)), { recursive: true });
    writeFileSync(join(pluginDir, name), content);
  }
  // A fake sadock install: the launcher hands back a client whose answers echo the request.
  mkdirSync(join(runtime, 'daemon'), { recursive: true });
  mkdirSync(join(runtime, 'ui'), { recursive: true });
  writeFileSync(join(runtime, 'package.json'), '{"type":"module"}\n');
  writeFileSync(cliEntry, 'export {};\n');
  writeFileSync(join(runtime, 'ui', 'dashboard.html'), dashboardHtml);
  writeFileSync(join(runtime, 'daemon', 'launcher.js'), `
export async function ensureDaemonRunning({ cliEntryPath }) {
  return {
    appThreadDetail: async ({ job_id }) => {
      if (job_id === 'missing') throw Object.assign(new Error('unknown job'), { code: 'NOT_FOUND' });
      return { echoed_job_id: job_id, cliEntryPath };
    },
  };
}
`);

  type RpcHandler = (endpoint: string, payload: unknown, signal?: AbortSignal) => Promise<unknown>;
  let registeredMatcher: ((endpoint: string) => boolean) | undefined;
  let registeredHandler: RpcHandler | undefined;
  const effectLabels: string[] = [];
  const host = await import(pathToFileURL(join(pluginDir, 'lib', 'index.js')).href);
  assert.deepEqual([host.name, host.inject], ['subagent-dock-host', ['connection']]);
  await host.apply({
    effect: (setup: () => unknown, label: string) => {
      setup();
      effectLabels.push(label);
    },
    connection: {
      rpc: {
        intercept: (namespace: string, matcher: (endpoint: string) => boolean, handler: RpcHandler) => {
          assert.equal(namespace, '/api');
          registeredMatcher = matcher;
          registeredHandler = handler;
        },
      },
    },
  });
  assert.deepEqual(effectLabels, [`${DSH_UI_PLUGIN_PACKAGE_NAME}.rpc`]);
  assert.ok(registeredMatcher !== undefined && registeredHandler !== undefined, 'apply must register the RPC interceptor');
  const accepts: (endpoint: string) => boolean = registeredMatcher;
  const route: RpcHandler = registeredHandler;

  assert.deepEqual(
    ['subagent-dock/html', 'subagent-dock/tool', 'subagent-dock/other', 'subagent-dock', 'api'].filter((endpoint) => accepts(endpoint)),
    ['subagent-dock/html', 'subagent-dock/tool'],
  );

  assert.deepEqual(await route('subagent-dock/html', undefined), { ok: true, value: { html: dashboardHtml } });

  const detailed = await route('subagent-dock/tool', { name: 'app_thread_detail', arguments: { job_id: 'job-42', max_turns: 2 } }) as {
    ok: boolean;
    value: { structuredContent: unknown };
  };
  assert.deepEqual(detailed, {
    ok: true,
    value: { structuredContent: { echoed_job_id: 'job-42', cliEntryPath: cliEntry } },
  });

  type Rejection = { ok: boolean; error: { code: string; message?: string } };
  for (const [endpoint, name] of [['subagent-dock/tool', 'not_a_sadock_tool'], ['subagent-dock/other', 'app_thread_detail']] as const) {
    const rejected = await route(endpoint, { name }) as Rejection;
    assert.deepEqual([rejected.ok, rejected.error.code], [false, 'INVALID_REQUEST'], `${endpoint} ${name}`);
  }

  const missing = await route('subagent-dock/tool', { name: 'app_thread_detail', arguments: { job_id: 'missing' } }) as Rejection;
  assert.deepEqual([missing.ok, missing.error.code, missing.error.message], [false, 'NOT_FOUND', 'unknown job']);
}

interface ProfileFixture {
  readonly root: string;
  readonly paths: HostPathsConfig;
  readonly userPackage: Record<string, unknown>;
  readonly files: {
    readonly package: string;
    readonly cordis: string;
    readonly userBundle: string;
    readonly headless: string;
    readonly acp: string;
  };
}

/** A DSH_HOME whose desktop profile already carries a user bundle, next to headless and acp profiles. */
function createProfileFixture(): ProfileFixture {
  const root = mkdtempSync(join(tmpdir(), 'sadock-dsh-native-'));
  const dshHome = join(root, 'dsh');
  const desktop = join(dshHome, 'profiles', 'desktop');
  const userPackage = {
    name: 'dsh-profile-desktop',
    version: '1.0.0',
    private: true,
    dependencies: { 'user-bundle': 'file:./node_modules/user-bundle' },
    dsh: { profile: { bundles: ['user-bundle'] }, something: { nested: true } },
  };
  const write = (path: string, content: string): string => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content, { mode: 0o600 });
    return path;
  };
  const files = {
    package: write(join(desktop, 'package.json'), canonicalJson(userPackage)),
    cordis: write(join(desktop, 'cordis.patch.yml'), USER_CORDIS),
    userBundle: write(join(desktop, 'node_modules', 'user-bundle', 'index.js'), 'export const name = "user-bundle";\n'),
    headless: write(join(dshHome, 'profiles', 'headless', 'cordis.patch.yml'), profileSentinel('headless')),
    acp: write(join(dshHome, 'profiles', 'acp', 'cordis.patch.yml'), profileSentinel('acp')),
  };
  mkdirSync(join(root, 'sadock'), { recursive: true });
  const paths: HostPathsConfig = {
    agyConfigDir: join(root, 'agy'),
    codexHomeDir: join(root, 'codex'),
    dshHomeDir: dshHome,
    sadockHomeDir: join(root, 'sadock'),
    nodeExecPath: join(root, 'runtime', 'node'),
    cliEntryPath: join(root, 'runtime', 'cli.js'),
    skillSourcePath: write(join(root, 'skill-source', 'SKILL.md'), SKILL_SOURCE),
    version: VERSION,
  };
  return { root, paths, userPackage, files };
}

type PlanLine = `dsh ${FilePlanAction['kind']} ${string}`;

function planOf(result: SetupRunResult, root: string): PlanLine[] {
  return result.actions
    .map((action) => `dsh ${action.kind} ${relative(root, action.path).split(sep).join('/')}` as PlanLine)
    .sort();
}

/**
 * The manifest lists every changed path exactly once. `originals` maps each of them to the text it held before the
 * run, or `null` when the run created it.
 */
function assertBackupManifest(result: SetupRunResult, originals: readonly (readonly [string, string | null])[]): void {
  const changed = result.actions.filter((action) => action.kind !== 'noop').map((action) => action.path).sort();
  const backupDir = result.backupDir;
  if (changed.length === 0) {
    assert.equal(backupDir, undefined, 'a run without changes must not create a backup');
    return;
  }
  assert.ok(backupDir !== undefined, 'a run that changes files must record a backup');
  assert.match(basename(backupDir), result.operation === 'setup' ? /^setup-\d{8}T\d{9}Z-[0-9a-f]{8}$/ : /^uninstall-\d{8}T\d{9}Z-[0-9a-f]{8}$/);
  assert.equal(dirname(dirname(backupDir)), result.paths.sadockHomeDir);

  const manifest = JSON.parse(readFileSync(join(backupDir, 'manifest.json'), 'utf8')) as BackupManifest;
  assert.deepEqual([manifest.operation, manifest.backupDir, [...manifest.hosts]], [result.operation, backupDir, [...result.hosts]]);
  const recorded = manifest.entries.map((entry) => entry.originalPath);
  assert.equal(new Set(recorded).size, recorded.length, 'each changed path is backed up once');
  assert.deepEqual([...recorded].sort(), changed);
  assert.equal(originals.length, changed.length, 'the test must state the original of every changed path');

  for (const entry of manifest.entries) {
    const original = originals.find(([path]) => path === entry.originalPath)?.[1];
    assert.notEqual(original, undefined, `unexpected backup entry: ${entry.originalPath}`);
    assert.equal(entry.existed, original !== null, entry.originalPath);
    const backupFile = entry.backupFile;
    if (original === null) {
      assert.equal(backupFile, undefined, entry.originalPath);
      continue;
    }
    assert.ok(backupFile !== undefined && dirname(backupFile) === backupDir, entry.originalPath);
    const backupText = readFileSync(backupFile ?? '', 'utf8');
    assert.equal(backupText, original, `backup of ${entry.originalPath}`);
    if (POSIX) assert.equal(lstatSync(backupFile ?? '').mode & 0o777, 0o600);
  }
}

test('DSH plugin: install, idempotent rerun, skill-only sync and uninstall on a desktop profile the user already owns', { timeout: 60_000 }, async () => {
  const fx = createProfileFixture();
  const { paths, files, userPackage } = fx;
  const desktop = join(paths.dshHomeDir, 'profiles', 'desktop');
  const pluginDir = join(desktop, 'node_modules', DSH_UI_PLUGIN_PACKAGE_NAME);
  const pluginBundle = buildDshPluginBundleFiles(paths);
  const pluginFiles = Object.entries(pluginBundle).map(([name, content]) => [pluginFile(desktop, name), content] as const);
  const skill = join(paths.dshHomeDir, 'skills', 'subagent-dock', 'SKILL.md');
  const originalPackage = canonicalJson(userPackage);
  const originalCordis = USER_CORDIS;
  const rel = (path: string): string => relative(fx.root, path).split(sep).join('/');

  const PLAN_INSTALL = ([
    ...pluginFiles.map(([path]) => `dsh create ${rel(path)}` as PlanLine),
    `dsh create ${rel(skill)}`,
    `dsh update ${rel(files.cordis)}`,
    `dsh update ${rel(files.package)}`,
  ] as PlanLine[]).sort();
  const PLAN_UNINSTALL = ([
    ...pluginFiles.map(([path]) => `dsh remove ${rel(path)}` as PlanLine),
    `dsh remove ${rel(skill)}`,
    `dsh update ${rel(files.cordis)}`,
    `dsh update ${rel(files.package)}`,
  ] as PlanLine[]).sort();
  /** The profiles sadock does not manage and the user's own bundle must survive every phase byte for byte. */
  const assertNeighboursIntact = (): void => {
    assert.equal(readFileSync(files.headless, 'utf8'), profileSentinel('headless'));
    assert.equal(readFileSync(files.acp, 'utf8'), profileSentinel('acp'));
    assert.equal(readFileSync(files.userBundle, 'utf8'), 'export const name = "user-bundle";\n');
  };

  try {
    // 1. A dry run shows the complete plan and writes nothing.
    const before = snapshotTree(fx.root);
    const dry = await runSadockSetup({ paths, hosts: ['dsh'], dryRun: true });
    assert.deepEqual([dry.operation, dry.dryRun, [...dry.hosts], dry.backupDir], ['setup', true, ['dsh'], undefined]);
    assert.deepEqual(planOf(dry, fx.root), PLAN_INSTALL);
    for (const action of dry.actions) {
      if (action.kind !== 'noop') assert.equal(typeof action.nextContent, 'string', action.path);
    }
    assert.deepEqual(snapshotTree(fx.root), before);

    // 2. Install deploys real files next to the user's bundle and registers both halves.
    const installed = await runSadockSetup({ paths, hosts: ['dsh'] });
    assert.deepEqual(planOf(installed, fx.root), PLAN_INSTALL);
    assertBackupManifest(installed, [
      [files.cordis, originalCordis],
      [files.package, originalPackage],
      ...pluginFiles.map(([path]) => [path, null] as const),
      [skill, null],
    ]);
    for (const [path, content] of pluginFiles) assert.equal(readFileSync(path, 'utf8'), content, path);
    assertNoSymlinks(fx.root);

    const installedPackage = readFileSync(files.package, 'utf8');
    const pkg = JSON.parse(installedPackage) as Record<string, unknown>;
    assert.deepEqual(pkg, {
      ...userPackage,
      dependencies: {
        'user-bundle': 'file:./node_modules/user-bundle',
        [DSH_UI_PLUGIN_PACKAGE_NAME]: `file:./node_modules/${DSH_UI_PLUGIN_PACKAGE_NAME}`,
      },
      dsh: { profile: { bundles: ['user-bundle', DSH_UI_PLUGIN_PACKAGE_NAME] }, something: { nested: true } },
    });

    const installedCordis = readFileSync(files.cordis, 'utf8');
    const items = parseDocument(installedCordis, { version: '1.2' }).toJS() as Array<{ insert?: Array<Record<string, unknown>> }>;
    assert.deepEqual(items[0], { insert: [{ id: 'user-bundle', name: 'user-bundle' }] });
    const servers = items.flatMap((item) => item.insert ?? []).filter((entry) => entry['id'] === 'mcp-server-subagent-dock');
    assert.deepEqual(servers, [{
      id: 'mcp-server-subagent-dock',
      name: '@deepseek-ai/dsh-mcp-manager/server',
      config: {
        serverName: 'subagent-dock',
        transport: 'stdio',
        command: paths.nodeExecPath,
        args: [paths.cliEntryPath, 'mcp', '--host=dsh'],
        toolCallTimeoutMs: 180_000,
      },
    }]);
    assertNeighboursIntact();

    // 3. A second install changes nothing at all.
    const installedTree = snapshotTree(fx.root);
    const rerun = await runSadockSetup({ paths, hosts: ['dsh'] });
    assert.ok(rerun.actions.length > 0 && rerun.actions.every((action) => action.kind === 'noop'));
    assert.equal(rerun.backupDir, undefined);
    assert.deepEqual(snapshotTree(fx.root), installedTree);

    // 4. --sync repairs only the skill; the plugin directory and both registrations are left alone.
    writeFileSync(skill, '# stale skill\n');
    const synced = await runSadockSetup({ paths, hosts: ['dsh'], sync: true });
    assert.deepEqual(planOf(synced, fx.root), [`dsh update ${rel(skill)}`]);
    const syncedSkill = readFileSync(skill, 'utf8');
    assert.ok(syncedSkill.includes(SKILL_BODY) && syncedSkill.trimEnd().endsWith(STAMP));
    for (const [path, content] of pluginFiles) assert.equal(readFileSync(path, 'utf8'), content, path);
    assert.deepEqual([readFileSync(files.package, 'utf8'), readFileSync(files.cordis, 'utf8')], [installedPackage, installedCordis]);

    // 5. Uninstall removes the plugin and gives the profile back exactly as it was.
    const removed = await runSadockUninstall({ paths, hosts: ['dsh'] });
    assert.deepEqual([removed.operation, [...removed.hosts], planOf(removed, fx.root)], ['uninstall', ['dsh'], PLAN_UNINSTALL]);
    assertBackupManifest(removed, [
      [files.cordis, installedCordis],
      [files.package, installedPackage],
      ...pluginFiles,
      [skill, syncedSkill],
    ]);
    assert.equal(existsSync(pluginDir), false, 'the plugin directory disappears together with its files');
    assert.equal(existsSync(skill), false);
    assert.equal(readFileSync(files.package, 'utf8'), originalPackage);
    const restoredCordis = readFileSync(files.cordis, 'utf8');
    assert.ok(restoredCordis === originalCordis || restoredCordis === `${originalCordis}\n`, 'the user patch is restored');
    assertNeighboursIntact();
    assertNoSymlinks(fx.root);

    // 6. Uninstalling again finds nothing left to do.
    const cleanTree = snapshotTree(fx.root);
    const again = await runSadockUninstall({ paths, hosts: ['dsh'] });
    assert.ok(again.actions.length > 0 && again.actions.every((action) => action.kind === 'noop'));
    assert.equal(again.backupDir, undefined);
    assert.deepEqual(snapshotTree(fx.root), cleanTree);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test('DSH plugin: bare desktop and web profiles gain and lose only the plugin registration', { timeout: 60_000 }, async () => {
  const fx = createProfileFixture();
  const { paths } = fx;
  const rel = (path: string): string => relative(fx.root, path).split(sep).join('/');
  const bare = {
    desktop: { name: 'bare-desktop', version: '0.1.0' },
    web: { name: 'bare-web', version: '0.2.0' },
  };
  const webManifest = join(paths.dshHomeDir, 'profiles', 'web', 'package.json');
  const profiles = [
    { manifest: fx.files.package, identity: bare.desktop },
    { manifest: webManifest, identity: bare.web },
  ];
  mkdirSync(dirname(webManifest), { recursive: true });
  for (const { manifest, identity } of profiles) writeFileSync(manifest, canonicalJson(identity));

  try {
    const installed = await runSadockSetup({ paths, hosts: ['dsh'] });
    const plan = planOf(installed, fx.root);
    assert.equal(plan.length, 13, plan.join('\n'));
    // Each profile: its cordis patch, four plugin files and its package.json; plus the one skill.
    for (const { manifest } of profiles) {
      const profile = dirname(manifest);
      assert.ok(plan.includes(`dsh create ${rel(pluginFile(profile, 'lib', 'client.js'))}` as PlanLine));
      assert.equal(plan.filter((line) => line.startsWith(`dsh `) && line.includes(` ${rel(profile)}/`)).length, 6);
    }
    for (const { manifest, identity } of profiles) {
      assert.deepEqual(JSON.parse(readFileSync(manifest, 'utf8')), {
        ...identity,
        dependencies: { [DSH_UI_PLUGIN_PACKAGE_NAME]: `file:./node_modules/${DSH_UI_PLUGIN_PACKAGE_NAME}` },
        dsh: { profile: { bundles: [DSH_UI_PLUGIN_PACKAGE_NAME] } },
      });
    }
    assertNoSymlinks(fx.root);

    const removed = await runSadockUninstall({ paths, hosts: ['dsh'] });
    const removals = planOf(removed, fx.root).filter((line) => line.startsWith('dsh remove '));
    assert.equal(removals.length, 9, removals.join('\n'));
    for (const { manifest, identity } of profiles) {
      const restored = readFileSync(manifest, 'utf8');
      assert.equal(restored.includes(DSH_UI_PLUGIN_PACKAGE_NAME), false, manifest);
      const pkg = JSON.parse(restored) as Record<string, unknown>;
      assert.deepEqual([pkg['name'], pkg['version']], [identity.name, identity.version]);
      assert.equal(existsSync(join(dirname(manifest), 'node_modules', DSH_UI_PLUGIN_PACKAGE_NAME)), false);
    }

    // A repeated uninstall leaves the already pruned manifests byte for byte intact.
    const again = await runSadockUninstall({ paths, hosts: ['dsh'] });
    assert.ok(again.actions.length > 0 && again.actions.every((action) => action.kind === 'noop'));
    assert.equal(again.backupDir, undefined);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

type DshDeps = ConstructorParameters<typeof DshHeadlessDriver>;
type ExitResult = Awaited<Awaited<ReturnType<DshDeps[1]['spawn']>>['exit']>;
type PatchContext = Pick<EngineAttemptContext, 'model' | 'provider' | 'streamIdleTimeoutMs'>;
interface Plugin { id: string; name?: string; config?: Record<string, unknown> }

const DSH_BINARY = '/fake/bin/dsh';
const TARGET_MODEL = 'mistral/zai-glm-5-4';

/** `dsh --profile headless --dump-config` for a provider based llm-pi-ai config, built with the YAML library the driver parses with. */
function dumpConfig(providers: Record<string, Record<string, unknown>>): string {
  return stringifyYaml([
    { id: 'mcp-manager', config: { allowHttp: false } },
    { id: 'llm-pi-ai', name: '@deepseek-ai/dsh-llm-pi-ai', config: { apiKey: 'sk-fake', providers } },
  ]);
}

/** The real driver over a fake discovery and process runner (typed by the public constructor). */
async function spawnAttempt(root: string, dump: string, ctx: PatchContext): Promise<{ readonly args: readonly string[]; readonly finish: () => Promise<void> }> {
  const stopped: ExitResult = {
    exitCode: 130, signal: 'SIGTERM', timedOut: false, stoppedByCaller: true, durationMs: 0, stdoutTail: '', stderrTail: '',
    cleanupStrategy: 'posix-pgid',
  };
  const noArchive = async (): Promise<never> => { throw new Error('no archive in this fixture'); };
  let args: readonly string[] = [];
  let exit: (result: ExitResult) => void = () => assert.fail('spawn() was not called');
  const processRunner: DshDeps[1] = {
    async runBuffered(request) {
      const isDump = request.args.includes('--dump-config');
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
    jobId: 'job-1', batchId: 'batch-1', attempt: 1, engine: 'dsh', channel: 'fake',
    prompt: 'ping', cwd: root, permissionMode: 'read-only', readonlyTier: 2, writePaths: [], env: {},
    logPaths: { stdout: join(root, 'stdout.log'), stderr: join(root, 'stderr.log') },
    strictHardSandbox: false,
    ...ctx,
  });
  return { args, finish: async () => { await handle.stop(); await handle.result; } };
}

function llmPlugin(patch: readonly Plugin[]): Plugin | undefined {
  const matches = patch.filter((item) => item.id === 'llm-pi-ai');
  assert.ok(matches.length <= 1, 'the patch must carry at most one llm-pi-ai entry');
  return matches[0];
}

function defaultModelConfig(patch: readonly Plugin[]): unknown {
  return patch.find((item) => item.id === 'agent-default-model')?.config;
}

function providerOf(plugin: Plugin | undefined, provider: string): Record<string, unknown> | undefined {
  const providers = plugin?.config?.['providers'] as Record<string, Record<string, unknown>> | undefined;
  return providers?.[provider];
}

function modelsOf(plugin: Plugin | undefined, provider: string): readonly unknown[] {
  return (providerOf(plugin, provider)?.['models'] as readonly unknown[] | undefined) ?? [];
}

test('DshHeadlessDriver --patch disables the response store for mistral models that do not set compat.supportsStore', { timeout: 60_000 }, async (t) => {
  const root = tempRoot(t, 'sadock-dsh-store-');
  const patchFiles: string[] = [];
  t.after(() => {
    for (const patchFile of patchFiles) rmSync(patchFile, { force: true });
  });
  const guardOff = { compat: { supportsStore: false } };
  const guarded = { id: TARGET_MODEL, ...guardOff };

  const readPatch = async (providers: Record<string, Record<string, unknown>>, ctx: PatchContext): Promise<Plugin[]> => {
    const attempt = await spawnAttempt(root, dumpConfig(providers), ctx);
    const patchFile = attempt.args[attempt.args.indexOf('--patch') + 1] ?? '';
    assert.deepEqual(attempt.args.slice(0, 4), ['--profile', 'headless', '--patch', patchFile]);
    assert.match(patchFile, /^.+sadock-dsh-patch-.+\.yaml$/);
    patchFiles.push(patchFile);
    if (POSIX) assert.equal(lstatSync(patchFile).mode & 0o777, 0o600);
    const patch = parseYaml(readFileSync(patchFile, 'utf8'), { version: '1.2' }) as Plugin[];
    await attempt.finish();
    assert.equal(existsSync(patchFile), false, 'the driver removes its temporary patch');
    return patch;
  };

  // 1. The dispatched mistral model is listed by the selected provider without a compat block.
  const listed = {
    'provider-a': { apiKey: 'sk-provider-a', models: [{ id: 'deepseek-v4' }, { id: TARGET_MODEL }] },
    other: { apiKey: 'sk-other', models: [{ id: TARGET_MODEL }] },
  };
  const injected = await readPatch(listed, { model: TARGET_MODEL, provider: 'provider-a' });
  assert.deepEqual(defaultModelConfig(injected), { provider: 'provider-a', model: TARGET_MODEL });
  const llm = llmPlugin(injected);
  assert.ok(llm !== undefined, 'a mistral model without compat.supportsStore needs an llm-pi-ai overlay');
  assert.equal(llm.config?.['apiKey'], 'sk-fake');
  assert.deepEqual(providerOf(llm, 'provider-a'), { apiKey: 'sk-provider-a', models: [{ id: 'deepseek-v4' }, guarded] });
  assert.deepEqual(providerOf(llm, 'other'), listed.other, 'a provider that was not selected stays as configured');

  // 2. Without a provider every provider that lists the model is covered, and explicit settings win.
  const everyProvider = await readPatch({
    'provider-a': { models: [{ id: TARGET_MODEL }] },
    other: { models: [{ id: TARGET_MODEL }] },
    explicitYes: { models: [{ id: TARGET_MODEL, compat: { supportsStore: true } }] },
    explicitNo: { models: [{ id: TARGET_MODEL, ...guardOff }] },
  }, { model: TARGET_MODEL });
  assert.deepEqual(defaultModelConfig(everyProvider), { model: TARGET_MODEL });
  const covered = llmPlugin(everyProvider);
  assert.deepEqual(
    ['provider-a', 'other', 'explicitYes', 'explicitNo'].map((provider) => modelsOf(covered, provider)),
    [[guarded], [guarded], [{ id: TARGET_MODEL, compat: { supportsStore: true } }], [guarded]],
  );

  // 3. An existing compat map is extended, and an explicit null is replaced.
  const extended = llmPlugin(await readPatch({ 'provider-a': { models: [{ id: TARGET_MODEL, compat: { temperature: 0.2 } }] } }, {
    model: TARGET_MODEL, provider: 'provider-a',
  }));
  assert.deepEqual(modelsOf(extended, 'provider-a'), [{ id: TARGET_MODEL, compat: { temperature: 0.2, supportsStore: false } }]);
  const replaced = llmPlugin(await readPatch({ 'provider-a': { models: [{ id: TARGET_MODEL, compat: null }] } }, {
    model: TARGET_MODEL, provider: 'provider-a',
  }));
  assert.deepEqual(modelsOf(replaced, 'provider-a'), [guarded]);

  // 4. The provider prefix of the dispatch identifies the model as well, in list and keyed tables alike.
  for (const [models, ctx, expected] of [
    [[{ id: 'zai-glm-5-4' }], { model: 'zai-glm-5-4', provider: 'mistral' }, [{ id: 'zai-glm-5-4', ...guardOff }]],
    [{ 'zai-glm-5-4': { displayName: 'GLM' } }, { model: 'zai-glm-5-4', provider: 'mistral' }, { 'zai-glm-5-4': { displayName: 'GLM', ...guardOff } }],
    [[{ id: 'zai-glm-5-4' }], { model: TARGET_MODEL, provider: 'mistral' }, [{ id: 'zai-glm-5-4', ...guardOff }]],
  ] as const) {
    const prefixed = llmPlugin(await readPatch({ mistral: { models }, alias: { models: [{ id: 'zai-glm-5-4' }] } }, ctx));
    assert.deepEqual(providerOf(prefixed, 'mistral'), { models: expected }, JSON.stringify(ctx));
    assert.deepEqual(providerOf(prefixed, 'alias'), { models: [{ id: 'zai-glm-5-4' }] }, JSON.stringify(ctx));
  }

  // 5. The store guard composes with the idle-timeout override inside the same single entry.
  const composed = llmPlugin(await readPatch({ 'provider-a': { streamIdleTimeoutMs: 600_000, models: [{ id: TARGET_MODEL }] } }, {
    model: TARGET_MODEL, provider: 'provider-a', streamIdleTimeoutMs: 300_000,
  }));
  assert.deepEqual(providerOf(composed, 'provider-a'), { streamIdleTimeoutMs: 300_000, models: [guarded] });

  // 6. Nothing to guard: no llm-pi-ai overlay is written at all.
  for (const [providers, ctx] of [
    [listed, { model: 'deepseek-v4', provider: 'provider-a' }],
    [listed, { model: 'mistral/not-configured', provider: 'provider-a' }],
    [{ 'provider-a': { models: [{ id: TARGET_MODEL, ...guardOff }] } }, { model: TARGET_MODEL, provider: 'provider-a' }],
    [{ 'provider-a': { models: [{ id: TARGET_MODEL, compat: { supportsStore: true } }] } }, { model: TARGET_MODEL, provider: 'provider-a' }],
  ] as const) {
    const patch = await readPatch(providers, ctx);
    assert.equal(llmPlugin(patch), undefined, `no overlay for ${ctx.model} (${String(ctx.provider)})`);
    assert.deepEqual(defaultModelConfig(patch), { provider: 'provider-a', model: ctx.model });
  }
});
