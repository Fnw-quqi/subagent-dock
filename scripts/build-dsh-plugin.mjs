#!/usr/bin/env node
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDshPluginBundleFiles } from '../dist/dsh-plugin/index.js';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const packageJsonPath = resolve(repoRoot, 'package.json');
const outputDir = resolve(repoRoot, 'dist', 'dsh-plugin-bundle');

const packageJson = JSON.parse(await readFile(packageJsonPath, 'utf8'));
const files = buildDshPluginBundleFiles({
  version: packageJson.version,
  nodeExecPath: process.execPath,
  // Relative to dist/dsh-plugin-bundle/lib/index.js so the template travels
  // with dist/ without recording the build machine's absolute path.
  cliEntryPath: '../../cli.js',
});

await Promise.all(Object.entries(files).map(async ([relativePath, content]) => {
  const outputPath = resolve(outputDir, relativePath);
  await mkdir(dirname(outputPath), { recursive: true });
  await writeFile(outputPath, content, 'utf8');
}));

console.log(`[build-dsh-plugin] Wrote ${Object.keys(files).length} files to ${outputDir}`);
