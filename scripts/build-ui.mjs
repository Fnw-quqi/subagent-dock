#!/usr/bin/env node
/**
 * Bundles `src/ui/client/main.tsx` + Tailwind CSS v4 `src/ui/client/styles.css`
 * into a single zero-CDN, CSP-compliant HTML document at `dist/ui/dashboard.html`
 * (< 1.5 MiB budget, well within Antigravity's 10 MiB ui:// ceiling).
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/postcss';
import * as esbuild from 'esbuild';
import postcss from 'postcss';

const MAX_BUNDLE_BYTES = 1536 * 1024;
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const entryTsx = resolve(repoRoot, 'src/ui/client/main.tsx');
const entryCss = resolve(repoRoot, 'src/ui/client/styles.css');
const outHtml = resolve(repoRoot, 'dist/ui/dashboard.html');

function escapeInlineStyle(css) {
  return css.replace(/<\/style/gi, '<\\/style');
}

function escapeInlineScript(js) {
  return js.replace(/<\/script/gi, '<\\/script');
}

async function compileCss() {
  const rawCss = await readFile(entryCss, 'utf8');
  const tailwindResult = await postcss([
    tailwindcss({ base: repoRoot }),
  ]).process(rawCss, { from: entryCss });

  const minified = await esbuild.transform(tailwindResult.css, {
    loader: 'css',
    target: ['es2022'],
    minify: true,
    legalComments: 'none',
  });
  return minified.code.trim();
}

async function buildDashboardHtml() {
  const [jsResult, compiledCss] = await Promise.all([
    esbuild.build({
      entryPoints: [entryTsx],
      bundle: true,
      format: 'iife',
      platform: 'browser',
      target: ['es2022'],
      jsx: 'automatic',
      jsxImportSource: 'react',
      minify: true,
      legalComments: 'none',
      write: false,
      define: {
        'process.env.NODE_ENV': '"production"',
      },
    }),
    compileCss(),
  ]);

  const jsFile = jsResult.outputFiles?.[0];
  if (!jsFile) {
    throw new Error('esbuild produced no JavaScript output for src/ui/client/main.tsx');
  }

  const safeCss = escapeInlineStyle(compiledCss);
  const safeJs = escapeInlineScript(jsFile.text.trim());

  const html = [
    '<!doctype html>',
    '<html lang="zh-CN" data-sd-theme="system">',
    '<head>',
    '  <meta charset="utf-8">',
    '  <meta name="viewport" content="width=device-width, initial-scale=1">',
    '  <meta name="color-scheme" content="light dark">',
    '  <title>Subagent Dock</title>',
    `  <style id="sd-styles">${safeCss}</style>`,
    '</head>',
    '<body>',
    '  <div id="app"></div>',
    `  <script>${safeJs}</script>`,
    '</body>',
    '</html>',
  ].join('\n');

  const byteLength = Buffer.byteLength(html, 'utf8');
  if (byteLength >= MAX_BUNDLE_BYTES) {
    throw new Error(
      `Dashboard bundle size ${byteLength} bytes exceeds hard 1.5 MiB budget (${MAX_BUNDLE_BYTES} bytes)`,
    );
  }

  await mkdir(dirname(outHtml), { recursive: true });
  await writeFile(outHtml, html, 'utf8');
  console.log(
    `[build-ui] Wrote dist/ui/dashboard.html (${(byteLength / 1024).toFixed(1)} KiB / ${(MAX_BUNDLE_BYTES / 1024).toFixed(1)} KiB budget)`,
  );
}

await buildDashboardHtml();
