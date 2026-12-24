import type { Stats } from 'node:fs';
import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Document, isMap, isNode, isSeq, parseDocument, type YAMLMap, type YAMLSeq } from 'yaml';
import { DSH_UI_PLUGIN_PACKAGE_NAME, buildDshPluginBundleFiles } from '../dsh-plugin/index.js';
import { createSadockError } from '../shared/errors.js';
import { MCP_HOST_TOOL_TIMEOUT_MS, type FilePlanAction, type HostPathsConfig, type HostSetupInstaller } from './contracts.js';
import { planManagedFile, planSkillCopy, planSkillRemoval } from './skill-sync.js';

const HOST = 'dsh';
const SERVER_ID = 'mcp-server-subagent-dock';
const SERVER_NAME = 'subagent-dock';
const PLUGIN_NAME = '@deepseek-ai/dsh-mcp-manager/server';
type Edit = [start: number, end: number, replacement: string];

function invalidPatch() {
  return createSadockError('INVALID_REQUEST', 'Expected a valid YAML sequence in the DSH profile cordis.patch.yml');
}

function parsePatches(raw: string): YAMLSeq {
  const doc = parseDocument(raw, {
    version: '1.2', keepSourceTokens: true,
    customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (s: string) => s }],
  });
  if (doc.errors.length || !isSeq(doc.contents)) throw invalidPatch();
  return doc.contents;
}

function rangeOf(node: unknown) {
  if (!isNode(node) || !node.range) throw invalidPatch();
  return node.range;
}

function insertsOf(item: unknown): YAMLSeq | undefined {
  if (!isMap(item) || item.get('id') === 'mcp-manager') return undefined;
  const insert = item.get('insert', true);
  return isSeq(insert) ? insert : undefined;
}

// Stringifying the whole document would normalize even unrelated whitespace and comments.
// Serialize only new nodes, splice at CST offsets, then validate the actual result.
function render(value: unknown, eol: string, indent: number, flow: boolean): string {
  const doc = new Document(value, { version: '1.2' });
  const text = flow ? doc.toString({ lineWidth: 0, collectionStyle: 'flow' }) : doc.toString({ lineWidth: 0 });
  return text.replace(/\n$/, '').replaceAll('\n', eol + ' '.repeat(indent));
}

function applyEdits(raw: string, edits: Edit[]): string {
  if (!edits.length) return raw;
  for (const [start, end, replacement] of edits.sort(([a], [b]) => b - a)) {
    raw = raw.slice(0, start) + replacement + raw.slice(end);
  }
  parsePatches(raw);
  return raw;
}

function append(raw: string, target: YAMLMap | YAMLSeq, value: unknown, eol: string, edits: Edit[]): void {
  const [start, end] = rangeOf(target);
  const token = target.srcToken;
  if (token?.type === 'flow-collection') {
    if (isSeq(target) && raw.trim() === '[]') {
      edits.push([start, end, render(value, eol, start - raw.lastIndexOf('\n', start - 1) - 1, false)]);
      return;
    }
    const close = token.end.find((t) => t.type === (isSeq(target) ? 'flow-seq-end' : 'flow-map-end'));
    if (close === undefined) throw invalidPatch();
    const trailingComma = token.items[target.items.length]?.start.some((t) => t.type === 'comma');
    const separator = target.items.length && !trailingComma ? ', ' : '';
    const serialized = render(value, eol, 0, true);
    const inner = isMap(target)
      ? serialized.slice(1, -1).trim()
      : (Array.isArray(value) ? value : [value]).map((item) => render(item, eol, 0, true)).join(', ');
    edits.push([close.offset, close.offset, separator + inner]);
    return;
  }
  if (token?.type !== 'block-map' && token?.type !== 'block-seq') throw invalidPatch();
  const prefix = (raw[end - 1] === '\n' ? '' : eol) + ' '.repeat(token.indent);
  edits.push([end, end, prefix + render(value, eol, token.indent, false) + eol]);
}

function updatePlugin(raw: string, plugin: YAMLMap, fields: Record<string, unknown>, eol: string, edits: Edit[]): void {
  const missing = Object.fromEntries(Object.entries(fields).filter(([key]) => !plugin.has(key)));
  if (Object.keys(missing).length) append(raw, plugin, missing, eol, edits);
  for (const [key, value] of Object.entries(fields)) {
    if (!plugin.has(key)) continue;
    const old = plugin.get(key, true);
    if (!isNode(old)) throw invalidPatch();
    if (
      isMap(old) &&
      typeof value === 'object' &&
      value !== null &&
      !Array.isArray(value)
    ) {
      updatePlugin(raw, old, value as Record<string, unknown>, eol, edits);
      continue;
    }
    const [start, end] = rangeOf(old);
    const token = old.srcToken;
    const block = token?.type === 'block-map' || token?.type === 'block-seq';
    const text = render(value, eol, block ? token.indent : 0, !block);
    const prefix = start === end && raw[start - 1] === ':' ? ' ' : '';
    const suffix = raw[end - 1] === '\n' ? eol : raw[end] === '#' ? ' ' : '';
    edits.push([start, end, prefix + text + suffix]);
  }
}

function patchDshProfileCordisYaml(existingYaml: string, nodeExecPath: string, cliEntryPath: string): string {
  const raw = existingYaml.trim() ? existingYaml : '[]\n';
  const patches = parsePatches(raw);
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  const fields = {
    name: PLUGIN_NAME,
    config: {
      serverName: SERVER_NAME, transport: 'stdio', command: nodeExecPath,
      args: [cliEntryPath, 'mcp', '--host=dsh'], toolCallTimeoutMs: MCP_HOST_TOOL_TIMEOUT_MS,
    },
  };
  const edits: Edit[] = [];
  for (const item of patches.items) {
    for (const plugin of insertsOf(item)?.items ?? []) {
      if (!isMap(plugin) || plugin.get('id') === 'mcp-manager') continue;
      const config = plugin.get('config', true);
      const id = plugin.get('id');
      const sameServerName = isMap(config) && config.get('serverName') === SERVER_NAME;
      if (sameServerName && id !== SERVER_ID) {
        throw createSadockError(
          'INVALID_REQUEST',
          `Refusing to take over a DSH connector with serverName=${SERVER_NAME} and a different id. Remove or rename the existing connector first.`,
        );
      }
      if (id === SERVER_ID) {
        updatePlugin(raw, plugin, fields, eol, edits);
      }
    }
  }
  if (!edits.length) append(raw, patches, [{ insert: [{ id: SERVER_ID, ...fields }] }], eol, edits);
  return applyEdits(raw, edits);
}

function removeItems(raw: string, seq: YAMLSeq, indices: Set<number>, edits: Edit[]): void {
  if (!indices.size) return;
  const token = seq.srcToken;
  if (token?.type === 'flow-collection') {
    for (const index of indices) {
      const [start, , end] = rangeOf(seq.items[index]);
      const separatorIndex = index > 0 ? index : index + 1;
      const comma = token.items[separatorIndex]?.start.find((t) => t.type === 'comma');
      if (comma) edits.push([comma.offset, comma.offset + comma.source.length, '']);
      edits.push([start, end, '']);
    }
    return;
  }
  if (token?.type !== 'block-seq') throw invalidPatch();
  for (const index of indices) {
    const dash = token.items[index]?.start.find((t) => t.type === 'seq-item-ind');
    if (!dash) throw invalidPatch();
    const line = raw.lastIndexOf('\n', dash.offset - 1) + 1;
    const start = /^ *$/.test(raw.slice(line, dash.offset)) ? line : dash.offset;
    const item = seq.items[index];
    const [, valueEnd, nodeEnd] = rangeOf(item);
    const end = isMap(item) && item.flow ? nodeEnd : valueEnd;
    const empty = indices.size === seq.items.length && index === 0;
    const replacement = empty ? raw.slice(start, dash.offset) + '[]' + (raw.slice(start, end).match(/\r?\n$/)?.[0] ?? '') : '';
    edits.push([start, end, replacement]);
  }
}

function unpatchDshProfileCordisYaml(existingYaml: string): string {
  const raw = existingYaml.trim() ? existingYaml : '[]\n';
  const patches = parsePatches(raw);
  const edits: Edit[] = [];
  const emptyInserts = new Set<number>();
  patches.items.forEach((item, index) => {
    const insert = insertsOf(item);
    if (!insert) return;
    const owned = new Set<number>();
    insert.items.forEach((plugin, i) => {
      if (isMap(plugin) && plugin.get('id') === SERVER_ID) owned.add(i);
    });
    if (owned.size && owned.size === insert.items.length) emptyInserts.add(index);
    else removeItems(raw, insert, owned, edits);
  });
  removeItems(raw, patches, emptyInserts, edits);
  return applyEdits(raw, edits);
}

// Preserve the original desktop helper names for setup consumers.
export {
  patchDshProfileCordisYaml as patchDshDesktopCordisYaml,
  unpatchDshProfileCordisYaml as unpatchDshDesktopCordisYaml,
};

async function lstatIfPresent(path: string): Promise<Stats | undefined> {
  return lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
}

// planManagedFile handles links at the file itself. Do not follow a linked
// parent into another profile or package when installing or removing assets.
async function checkDirectory(path: string): Promise<void> {
  const stat = await lstatIfPresent(path);
  if (stat && !stat.isDirectory()) {
    throw createSadockError('INVALID_REQUEST', `Expected a real directory at ${path}.`);
  }
}

type JsonObject = Record<string, unknown>;

function asObject(value: unknown, field: string): JsonObject {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw createSadockError('INVALID_REQUEST', `Expected an object at ${field} in DSH profile package.json.`);
  }
  return value as JsonObject;
}

function editProfilePackageJson(raw: string, install: boolean): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw createSadockError('INVALID_REQUEST', 'Expected a valid JSON object in a DSH profile package.json', { cause: error });
  }
  const pkg = asObject(parsed, 'root');
  const dependencies = pkg.dependencies === undefined ? {} : asObject(pkg.dependencies, 'dependencies');
  const dsh = pkg.dsh === undefined ? {} : asObject(pkg.dsh, 'dsh');
  const profile = dsh.profile === undefined ? {} : asObject(dsh.profile, 'dsh.profile');
  const bundles = profile.bundles === undefined ? [] : profile.bundles;
  if (!Array.isArray(bundles)) {
    throw createSadockError('INVALID_REQUEST', 'Expected dsh.profile.bundles in package.json to be an array');
  }
  const name = DSH_UI_PLUGIN_PACKAGE_NAME;
  const first = bundles.indexOf(name);
  if (install) {
    dependencies[name] = `file:./node_modules/${name}`;
    pkg.dependencies = dependencies;
    pkg.dsh = dsh;
    dsh.profile = profile;
    profile.bundles = first < 0 ? [...bundles, name] : bundles.filter((item, i) => item !== name || i === first);
  } else {
    // Keep the profile's empty dependencies object, and leave an unrelated
    // manifest byte-for-byte intact on an uninstall or repeated uninstall.
    if (!Object.hasOwn(dependencies, name) && first < 0) return raw;
    delete dependencies[name];
    if (first >= 0) profile.bundles = bundles.filter((item) => item !== name);
  }
  return JSON.stringify(pkg, null, 2) + '\n';
}

export function patchDshProfilePackageJson(existingJson: string): string {
  return editProfilePackageJson(existingJson, true);
}

export function unpatchDshProfilePackageJson(existingJson: string): string {
  return editProfilePackageJson(existingJson, false);
}

async function planCordis(
  paths: HostPathsConfig,
  path: string,
  stat: Stats | undefined,
  install: boolean,
): Promise<FilePlanAction> {
  if (stat && !stat.isFile()) throw invalidPatch();
  const current = stat ? await readFile(path, 'utf8') : '';
  const base = { host: HOST, path, preserveMode: stat ? stat.mode & 0o777 : 0o600 } as const;
  const nextContent = install ? patchDshProfileCordisYaml(current, paths.nodeExecPath, paths.cliEntryPath)
    : current.trim() ? unpatchDshProfileCordisYaml(current) : current;
  if (nextContent === current) return { ...base, kind: 'noop', previewDiff: '' };
  return { ...base, kind: stat ? 'update' : 'create', nextContent, previewDiff: `${install ? '+' : '-'} insert: ${SERVER_ID}` };
}

async function planProfiles(paths: HostPathsConfig, install: boolean): Promise<FilePlanAction[]> {
  const actions: FilePlanAction[] = [];
  const profiles = join(paths.dshHomeDir, 'profiles');
  await checkDirectory(profiles);
  for (const profile of ['desktop', 'web']) {
    const dir = join(profiles, profile);
    await checkDirectory(dir);
    const cordisPath = join(dir, 'cordis.patch.yml');
    const packagePath = join(dir, 'package.json');
    const cordisStat = await lstatIfPresent(cordisPath);
    const packageStat = await lstatIfPresent(packagePath);
    if (profile === 'web' && !cordisStat && !packageStat) continue;
    actions.push(await planCordis(paths, cordisPath, cordisStat, install));
    if (!packageStat?.isFile()) continue;

    const modules = join(dir, 'node_modules');
    const pluginDir = join(modules, DSH_UI_PLUGIN_PACKAGE_NAME);
    await checkDirectory(modules);
    await checkDirectory(pluginDir);
    await checkDirectory(join(pluginDir, 'lib'));
    const current = await readFile(packagePath, 'utf8');
    const updated = install ? patchDshProfilePackageJson(current) : unpatchDshProfilePackageJson(current);
    const manifest = await planManagedFile(HOST, packagePath, updated);
    // Publish the registration last on install, and withdraw it first on removal.
    if (!install) actions.push(manifest);
    for (const [relativePath, content] of Object.entries(buildDshPluginBundleFiles(paths))) {
      const file = join(pluginDir, relativePath);
      actions.push(install ? await planManagedFile(HOST, file, content) : await planManagedFile(HOST, file, null, pluginDir));
    }
    if (install) actions.push(manifest);
  }
  return actions;
}

export function createDshInstaller(): HostSetupInstaller {
  return {
    host: HOST,
    async planInstall(paths, options) {
      const actions = options?.syncOnly ? [] : await planProfiles(paths, true);
      const skill = join(paths.dshHomeDir, 'skills', SERVER_NAME, 'SKILL.md');
      actions.push(await planSkillCopy(HOST, paths.skillSourcePath, skill, paths.version));
      return actions;
    },
    async planUninstall(paths) {
      const dir = join(paths.dshHomeDir, 'skills', SERVER_NAME);
      const actions = await planProfiles(paths, false);
      actions.push(await planSkillRemoval(HOST, join(dir, 'SKILL.md'), dir));
      return actions;
    },
  };
}

export const dshInstaller: HostSetupInstaller = createDshInstaller();
