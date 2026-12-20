# Repository Guidelines (`subagent-dock`)

This is a **public open-source repository** (MIT). Every coding agent working in this workspace (Antigravity, Codex, DeepSeek Harness, etc.) must follow these standards and **proactively guide the maintainer** through standard community workflows whenever initializing changes, committing, updating docs, or preparing a release.

---

## 1. Open-Source Privacy & Neutrality (Hard Rules)

Never let personal or machine-local context from your environment, shell, or host configuration leak into tracked files (source code, UI presets, i18n strings, comments, docs, commit messages, or test fixtures):

- **No secrets or internal addresses**: Never commit API keys, tokens, passwords, private keys, or private/internal IP addresses.
- **No machine-local paths or usernames**: Use `os.tmpdir()` / isolated temporary directories in tests, or clearly fictional examples such as `/Users/example/project` and `C:\Users\example\project`.
- **No private vendor/relay names or internal model slugs**: Use neutral, generic placeholders such as `provider-a`, `relay/*`, `fragile-relay/*`, `model-a`, and `sk-example-not-real`.
- **Vendor-neutral UX**: Built-in UI defaults, presets, and documentation examples must remain generic and useful to all community users.
- **Public-safe Git identity**: Before the first commit/push or before opening a repository to the public, remind the maintainer to verify `git config user.email` is a public-safe address (prefer GitHub's noreply email via *Settings → Emails → Keep my email addresses private*).

---

## 2. Branching, Commits & Release Hygiene

- **Keep `main` clean and releasable**: Do not pile large, unrelated, or half-finished edits directly onto `main`. When starting non-trivial work on `main` (or on a dirty working tree), suggest splitting work onto a short-lived branch (e.g., `feat/<topic>`, `fix/<topic>`, `docs/<topic>`, `refactor/<topic>`, `chore/<topic>`).
- **Conventional Commits**: Use clear, scoped commit messages (e.g., `feat(ui): ...`, `fix(engines): ...`, `docs: ...`, `chore: ...`).
- **Scope & SemVer discipline**: Keep each commit/PR focused on one coherent change. Do not silently fold major new features into a frozen release version; bump SemVer appropriately when cutting a new release.
- **Inspect before finishing & confirm before pushing**: Review `git status --short` and `git diff --stat` to ensure no stray temporary files, unintended permission quirks, or unrelated edits remain. Unless explicitly requested by the maintainer, do not run `git commit` or `git push` automatically — report the change summary and a suggested commit message so the maintainer can review and commit manually.

---

## 3. Verification & Documentation Sync (Definition of Done)

- **Required checks before commit / merge / release**:
  ```bash
  npm run typecheck
  npm run build
  npm test
  ```
  When modifying `package.json`, `scripts/`, `skills/`, or build outputs, also run `npm pack --dry-run` and verify the tarball excludes `src/` and `test/` and that `dist/` contains no machine-local absolute paths.
- **Keep docs synchronized in the same change**:
  - Update **both** `README.md` (Simplified Chinese) and `README.en.md` (English) whenever CLI commands, flags, host integrations, UI architecture, or documented budgets/limits change.
  - Do not present an unpublished registry install command (e.g., `npm install -g subagent-dock`) as the primary verified install method until that package version is actually live; mark pending releases clearly or lead with source installation.
  - Update `THIRD_PARTY_NOTICES.md` whenever adopting code, vendored logic, or credited design assets from third-party open-source projects.
  - Keep `skills/subagent-dock/SKILL.md` aligned with the six core MCP tools and within its compact bilingual contract enforced by `test/cli-and-pack.test.ts`.

---

## 4. Project-Specific Engineering Invariants

- **Runtime & platforms**: Node.js `>= 22.15.0` (ESM, `"type": "module"`), cross-platform **macOS + Windows** (see `.github/workflows/ci.yml`). Avoid POSIX-only assumptions and handle paths containing spaces and symlinks safely.
- **Single source of truth for contracts**: Define MCP/app tool and config schemas in `src/shared/schemas/` with Zod and derive TypeScript types from them rather than duplicating parallel definitions.
- **Portable, offline UI bundle**: Keep the dashboard as a single self-contained HTML bundle with zero external CDNs, strict CSP, and no `localStorage`/`sessionStorage`/`cookie` usage. Keep generated templates free of build-machine absolute paths.
- **Security & isolation boundaries**:
  - Never expose long-lived auth tokens in MCP tool outputs or persistent URLs.
  - Preserve strict loopback `Host`/`Origin` validation (rejecting `Origin: null`) and bearer authentication on non-exempt daemon endpoints.
  - Never allow editing executable binary paths or launch arguments through HTTP/UI endpoints.
  - Preserve `sadock setup` / `uninstall` guarantees: zero symlinks, format-preserving host config patches, pre-change `0600` (or user-only ACL) backups, and rollback on failure.
- **Architecture & release gates**: Refer to `docs/PRD.md` and `test/release-gates-audit.test.ts` (for `v0.1.x`, do not add `@enderfga/claw-orchestrator` to runtime dependencies).

---

## 5. Pre-Publish & Pre-Release Checklist

Before turning the repository public, tagging a release, or running `npm publish`, proactively guide the maintainer to check every item:

1. **Clean repo & green CI**: Working tree is clean; intended changes are pushed to `main` and CI passes on macOS and Windows.
2. **History & content audit**: Both the working tree and full Git history are scanned for secrets, private vendor names, local absolute paths, and unintended personal commit emails. *(Any Git history rewrite to scrub emails or paths must happen **before** switching a repository from private to public.)*
3. **Version alignment**: `package.json`, `package-lock.json`, CLI `--version`, and `README` / release notes match.
4. **Build, test & package**: `npm run typecheck && npm run build && npm test && npm pack --dry-run` all pass cleanly.
5. **Community storefront & security**: GitHub description, topics, license, and Release notes are populated; enable Secret scanning, Push protection, and Dependabot alerts on GitHub.
