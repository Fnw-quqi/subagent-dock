# subagent-dock (`sadock`)

[简体中文](./README.md) | **English**

> **Release**: `v0.1.0` General Availability · **License**: [MIT](./LICENSE) · **Runtime**: Node.js `>= 22.15.0` (Node 24 LTS recommended) · **Platforms**: macOS & Windows

**`subagent-dock`** (`sadock`) is an open-source, cross-platform multi-engine subagent orchestrator built for developers working across **Antigravity (AGY)**, **OpenAI Codex**, and **DeepSeek Harness (DSH)**.

Instead of flooding your main conversation context with dozens of overlapping tools or forcing host LLMs to memorize hundreds of lines of brittle prompt rules, `subagent-dock` unifies heterogeneous local coding CLIs behind **6 orthogonal MCP tools**, a **server-side CAS resilience brain**, and a **single-bundle bilingual dashboard** (Antigravity native `ui://` sidebar + cross-host local Web GUI) — 100% local with zero telemetry.

---

## Why `subagent-dock`?

| Dimension | Single-Engine MCPs | Heavyweight Multi-CLI Runtimes | `subagent-dock` (`v0.1.0`) |
| :--- | :--- | :--- | :--- |
| **Tool Surface** | Tied to one engine | Dozens of overlapping tools (severe context bloat) | **6 orthogonal core MCP tools**, structured payloads strictly `< 128 KiB` |
| **Resilience & Scheduling** | Relies on 100+ lines of prompt instructions & LLM polling | Lacks channel concurrency windows, zero-side-effect proof gates & manifest early-exit | **Server-side single-actor CAS state machine** + thin ~35-line `SKILL.md` |
| **Observability & Control** | Black-box waiting loops | External browser console only | **Single frontend, dual host modes**: AGY native `ui://` sidebar + local Web GUI |
| **Configuration UX** | Hand-edited scripts / hardcoded private paths | Manual config files & environment flags | **Zero-config binary auto-discovery + safe visual settings without editing YAML** |
| **Engine Fidelity** | Often POSIX-only | Generic ACP bridges often drop hard `read-only` sandboxes | **Lean zero-upstream-dependency `codex exec` + DSH `headless` drivers** (hard sandboxing + multi-frame `.zstd` verification) |
| **Multi-Host Onboarding** | Manual single-host setup | Error-prone manual TOML / YAML edits | **Format-preserving `sadock setup`** (zero symlinks, automatic `0600` backups, transactional rollback, `180s` timeout alignment) |

---

## System Architecture

```mermaid
flowchart TD
    subgraph Hosts["Multi-Host Clients (Zero-Symlink Config + 180s Tool Timeout)"]
        AGY["Antigravity (Isolated AGY Plugin)"]
        CDX["OpenAI Codex (config.toml)"]
        DSH["DSH Desktop / Web (desktop/web profile + native sidebar plugin)"]
    end

    subgraph Bridges["Thin Stdio MCP Bridges (Absolute node + dist/cli.js)"]
        B1["sadock mcp --host=agy"]
        B2["sadock mcp --host=codex"]
        B3["sadock mcp --host=dsh"]
    end

    subgraph Daemon["Single Local Daemon sadock-daemon (127.0.0.1 + Memory Bearer Auth)"]
        API["6 Orthogonal Core MCP Tools + 7 App-Only Private Tools"]
        FSM["Single-Actor CAS State Machine (Tracks R/A/B + 3-State Breakers + 2-Level Pool)"]
        CFG["Optimistic Version-Locked Config (~/.subagent-dock/config.yaml)"]
        LEDGER["Idempotency & Run Ledger (~/.subagent-dock/ledger/)"]
        UI["Single-File Bilingual Frontend -> AGY ui:// Polling & Web SSE"]
    end

    subgraph Engines["Cross-Platform Dual-Engine Core (macOS + Windows)"]
        E1["Engine A: codex exec Driver (Per-Turn Sandbox/Approval Guard + 2-Turn Conformance Probe)"]
        E2["Engine B: DSH headless Driver (Per-Job Idle Patch + Fail-Closed Multi-Frame zstd XXH64 Verifier)"]
    end

    AGY --> B1
    CDX --> B2
    DSH --> B3
    B1 --> API
    B2 --> API
    B3 --> API
    API --> FSM
    FSM --> CFG
    FSM --> LEDGER
    API --> UI
    FSM --> E1
    FSM --> E2
```

- **On-Demand Single Daemon & Cross-Host Continuity**: Any host invoking `sadock mcp` or `sadock ui` coordinates through a cross-platform exclusive lock (`daemon.lock`) to launch or attach to a single local `sadock-daemon` (preferring `127.0.0.1:47621` with automatic ephemeral loopback fallback persisted in `daemon.json`). AGY, Codex, and DSH share one concurrency pool, one circuit-breaker state, and one idempotency ledger — running subagents survive host reconnects and restarts.
- **Race-Free Two-Phase Idle Shutdown & Crash Reconciliation**: After `30 minutes` with no active jobs, connected MCP bridges, or authenticated HTTP requests, the daemon performs a two-phase `draining` check and shuts down cleanly (**passive browser SSE tabs never pin the daemon alive**). Each attempt persists a `(pid, processStartTime, bootId)` process fingerprint and file-backed `stdout`/`stderr` logs before entering `Running`, enabling crash-restart reconciliation to adopt live children or route dead orphans safely through the zero-side-effect gate.
- **100% Local State Isolation**: Everything lives strictly under `~/.subagent-dock/` (overridable via `SADOCK_HOME` or `--home`), with zero telemetry and zero pollution of host-private directories.

```text
~/.subagent-dock/
├── config.yaml      # Local config protected by monotonic config_version optimistic locking
├── daemon.json      # Active daemon PID, loopback endpoint, and version metadata
├── daemon.lock      # O_CREAT|O_EXCL exclusive lock with fingerprint-verified dead-lock reaper
├── daemon.token     # Daemon secret (0600 on POSIX / current-user SID ACL on Windows)
├── ledger/          # Append-only JSONL idempotency ledger and per-attempt output logs
└── backups/         # 0600 backup snapshots & manifest.json created by sadock setup / uninstall
```

---

## Requirements & Quick Start

### Requirements

- **Node.js `>= 22.15.0`** (**Node 24 LTS** recommended; uses `node:zlib` solely as a per-frame zstd decoder paired with `sadock`'s fail-closed frame walker and XXH64 checksum verifier)
- **macOS** or **Windows**
- At least one supported local coding agent CLI installed: **DeepSeek Harness (`dsh`)** and/or **OpenAI Codex (`codex`)**

### Installation

```bash
# Build from source (recommended; npm package is not published yet)
git clone https://github.com/Fnw-quqi/subagent-dock.git
cd subagent-dock
npm ci
npm run build
npm link

# Install globally from npm (coming soon — pending publish)
# npm install -g subagent-dock
```

### Safe Cross-Host Onboarding: `sadock setup`

`sadock setup` writes resolved **absolute `node` + absolute `dist/cli.js` paths** into host configs (eliminating empty GUI `PATH` failures and Windows `.cmd` shim pitfalls), enforces **zero-symlink real file copies**, creates **`0600` pre-change backup snapshots**, and guarantees **automatic transactional rollback** if any write fails:

```bash
# 1. Dry-run preview: inspect every planned file change and diff (zero disk writes, zero directories created)
sadock setup --dry-run

# 2. Configure all three hosts (Antigravity + Codex + DSH Desktop)
sadock setup

# 3. Target specific hosts (comma-separated or repeated --host flags)
sadock setup --host=codex,dsh

# 4. Refresh version-stamped real SKILL.md files after upgrading (without altering host MCP configs)
sadock setup --sync

# 5. Cleanly remove host integrations (supports --host and --dry-run, preserving surrounding host config formatting)
sadock uninstall --dry-run
sadock uninstall --host=all
```

#### Per-Host Safe Integration Strategy

1. **Antigravity (`--host=agy`)**:
   - Generates a self-contained plugin directory at `~/.gemini/config/plugins/subagent-dock/` (`plugin.json`, `mcp_config.json`, `assets/logo.svg`, `README.md`, and a version-stamped real `skills/subagent-dock/SKILL.md`), **never mutating** AGY internal global files.
   - Enable or inspect the plugin directly in Antigravity's Plugins Manager (`customization://subagent-dock`).
2. **OpenAI Codex (`--host=codex`)**:
   - Applies a **format-preserving TOML section patch + round-trip parse validation** to `~/.codex/config.toml` (`[mcp_servers.subagent-dock]`, `--host=codex`, **`tool_timeout_sec = 180`**) and installs `~/.codex/skills/subagent-dock/SKILL.md`.
   - Preserves existing comments, formatting, other MCP entries, and strict file modes (such as `0600`), re-verifying `isSymbolicLink() === false` via `lstat` after writing.
3. **DeepSeek Harness (`--host=dsh`)**:
   - Uses a **YAML 1.2 CST-preserving patcher** (retaining comments, `!!js` tags, and `"off"` keys) to mount an isolated MCP client entry in `~/.dsh/profiles/desktop/` (and `web/` when present) (`cordis.patch.yml`, `--host=dsh`, `180s` timeout), installs the native right-sidebar companion plugin `dsh-plugin-subagent-dock` when `package.json` is present, and copies `~/.dsh/skills/subagent-dock/SKILL.md`.
   - **Never overwrites** `mcp-manager` and **never touches** `headless` or `acp` profiles — physically preventing DSH worker subagents from recursively mounting `sadock`.

Before applying any non-noop change, `sadock` snapshots original file bytes, permission modes, and a `0600` `manifest.json` under `~/.subagent-dock/backups/<setup|uninstall>-<compact-UTC-timestamp>-<nonce>/`. Any mid-flight error immediately restores every touched file from that snapshot before surfacing the error.

---

## CLI Subcommands Reference

| Command | Description & Options |
| :--- | :--- |
| `sadock setup` | Safe multi-host setup & skill sync: `[--host=all\|agy\|codex\|dsh]` (supports comma-separated lists like `codex,dsh` or repeated flags), `[--dry-run]`, `[--sync]`, `[--home=<dir>]` |
| `sadock uninstall` | Format-preserving host uninstallation & empty managed directory cleanup: `[--host=all\|agy\|codex\|dsh]`, `[--dry-run]`, `[--home=<dir>]` |
| `sadock ui` | Ensure the daemon is running, mint a single-use 60s launch code, and open the local Web dashboard: `[--no-open]`, `[--port=<n>]`, `[--home=<dir>]` |
| `sadock config` | Manage local config & trusted binary overrides:<br>• `sadock config show [--home=<dir>]` (print resolved config JSON)<br>• `sadock config probe [--home=<dir>]` (force live `dsh` / `codex` binary, version & sandbox-tier probe)<br>• `sadock config set-bin <dsh\|codex> <absPath\|--clear> [--home=<dir>]` (the only trusted custom binary override path) |
| `sadock mcp` | Run the thin stdio MCP bridge (normally invoked automatically by hosts): `[--host=agy\|codex\|dsh\|legacy]`, `[--home=<dir>]` |

**Environment Variable Overrides**:
- `SADOCK_HOME`: Override the `sadock` state and backup directory (default: `~/.subagent-dock`)
- `AGY_CONFIG_DIR` / `CODEX_HOME` / `DSH_HOME`: Override target host configuration directories
- `DSH_BIN` / `CODEX_BIN`: Highest-priority absolute executable path overrides for engines

---

## 6 Orthogonal Core MCP Tools & Server-Side CAS Resilience Brain

### Six Core MCP Tools (`@core`)

Every tool schema and TypeScript type is derived from a single **Zod source of truth** in `src/shared/schemas/`. `structuredContent` is strictly capped `< 128 KiB`, and single-call wait ceilings adapt per host (`150s` on `agy` / `codex` / `dsh` paired with `180s` host tool timeouts; `45s` safe fallback on `legacy` clients):

| # | Tool Name | Purpose | Key Inputs & Contract Guarantees |
| :-: | :--- | :--- | :--- |
| 1 | `sadock_list_models` | Cross-engine model, quota & health discovery | Accepts `force_refresh?`, `include_disabled?`; returns allowlisted models with engine, channel, max effort, read-only tier (`Tier 1/2/3`), live quota, and circuit-breaker state |
| 2 | `sadock_validate` | Zero-side-effect batch & write-set validation | Validates `1–12` tasks, absolute `cwd`, case-aware prefix-disjoint `write_paths`, and `idempotency_key` status without spawning any process |
| 3 | `sadock_dispatch` | Atomically admit & dispatch `1–12` heterogeneous subagents | Requires unique `idempotency_key` (duplicates deterministically return the original run); supports `session_id` resume, task/batch `auto_resume`, `completion_manifest`, and `fallback_policy`; returns a **token-free** bare `dashboard_url` |
| 4 | `sadock_wait` | Incremental wait or explicit job cancellation | Accepts `job_ids[]`, `wait_timeout_sec?`, `cancel?`; MCP `notifications/cancelled` aborts only the active RPC wait without killing running subagents — termination requires explicit `cancel: true` or dashboard cancellation |
| 5 | `sadock_detail` | Cursor-paginated full output & audit trail | Fetches full output, turn chain, `attempts[]` side-effect evidence, and modified file lists by `job_id` or `session_id` + `cursor` without blowing up host context |
| 6 | `sadock_dashboard` | Open native sidebar or fetch local dashboard entrypoint | Declares `_meta.ui.resourceUri` (`ui://subagent-dock/dashboard.html`) and AGY `aux_pane` (`hideFloatingComposer: true`) / `global` entrypoints; initial payload `< 32 KiB`, **never embedding auth tokens** |

### Server-Side CAS Resilience Brain

1. **Two-Level Concurrency Pool & 1-for-1 Sliding Backfill**:
   - Enforces a global concurrency cap (default `12`) alongside per-channel / model-glob caps (e.g., `max_concurrent: 2` on fragile channels). Queued tasks backfill inside the daemon without blocking healthy channels or burning host LLM turns.
2. **Single-Actor CAS State Machine & Irreversible Cancel Tombstone**:
   - Batch admission (`admitBatch`) and state transitions (`casJob`) serialize through monotonic `state_version` checks backed by append-only `fsync` JSONL ledgers. Cancellation sets an irreversible `cancel_tombstone = true` across every non-terminal state; version-guarded timers and exit callbacks discard stale events so cancelled jobs can never resurrect.
3. **Tracks R / A / B Recovery & Hard Stop-Loss**:
   - **Track R (`BackoffR`, Zero-Side-Effect Throttle Backoff, `<= 180s` budget)**: Handles `RATE_LIMIT` and `OVERLOAD`. Verified `Tier 1` hard-sandbox `read-only` tasks qualify directly; **writable tasks and `Tier 2/3` tasks never equate missing/truncated stream output with zero writes**. Entering `BackoffR` requires recorded positive `side_effect_evidence`: `rejected_before_turn`, a complete stream terminator with zero tool calls, or **fail-closed multi-frame `.zstd` archive verification**.
   - **Fail-Closed Multi-Frame `.zstd` & XXH64 Gate**: Because Node's built-in `node:zlib` silently tolerates truncated zstd streams and missing trailing checksums (and sync decode stops after frame 1), `sadock` waits until the child process tree exits, walks raw multi-frame magic headers (`0xFD2FB528` + skippable frames) and 3-byte block headers through `Last_Block = 1` verifying exact byte length, decodes each bounded frame slice in isolation, validates `Frame_Content_Size` and the **pure-TS XXH64-low-32 checksum**, and confirms DSH's semantic JSONL terminator with zero tool calls. Any truncation offset or checksum mismatch evaluates to `false`.
   - **Track A (`AutoResumeA`, Progress-Preserving Auto-Resume)**: On `JOB_TIMEOUT` or transient transport/server failures after `progress_made` (or on post-manifest SHA256 mismatch with remaining resume budget), transparently resumes the same `session_id` while recording internal rounds in `attempts[]`.
   - **Track B (`RetryB`, Clean Transient Retry & Contention Backoff)**: Retries transient zero-progress failures after cooldown; maps `SESSION_BUSY` onto `retry_class: "contention"` for one `5s` retry without charging Track B quota.
   - **Hard Stop-Loss**: Never blindly retries `hard`-class codes (`AUTH`, `QUOTA`, `INVALID_REQUEST`, `PI_AI_ERROR` step/reasoning truncation, `CWD_MISMATCH`, `NOT_ADOPTABLE`, `RECURSION_BLOCKED`, `ENGINE_UNAVAILABLE`).
4. **3-State Channel Circuit Breaker (`Closed` → `Open` → `Half-Open`)**:
   - Trips to `Open` when `>= 2` **distinct `job_id`s** fail with the same `AUTH` or `QUOTA` code within a sliding window (default 5 min), freezing queued tasks on that channel while healthy channels continue unimpeded. Transitions to `Half-Open` after cooldown to admit exactly 1 FIFO probe job (closing on success, or re-opening with doubled cooldown up to 1 hour on repeated `AUTH`/`QUOTA`). **Never silently switches models by default** — fallback takeover runs only when explicitly authorized and is highlighted in outputs and UI.
5. **TOCTOU-Safe Completion Manifest Early-Exit (`VerifyingManifest`)**:
   - When an agreed `completion_manifest` reports `completed: true`, the daemon transitions to `VerifyingManifest`, **stops the child process tree and awaits full exit first**, and only then re-verifies target file sizes and **SHA256** hashes before marking `Succeeded`.
6. **Honest Read-Only Tiers (`Tier 1/2/3`) & Physical Anti-Recursion Lock**:
   - Surfaces `Tier 1 Hard Sandbox`, `Tier 2 Soft Plan-Mode`, or `Tier 3 Prompt-Only` badges honestly (`Tier 3` never uses unchecked retry fast-paths and can be blocked via `strict_hard_sandbox`).
   - Injects `SUBAGENT_DEPTH=<current+1>`, `SUBAGENT_PARENT_JOB`, and per-job `SUBAGENT_CAP_TOKEN` into child environments. Nesting depth is **never trusted from MCP tool arguments**; `sadock mcp` reads its own process environment and cross-checks the daemon ledger, physically rejecting dispatches at `>= max_nesting_depth` (default `1`) with `RECURSION_BLOCKED`.

---

## Dual-Mode Bilingual Dashboard & Local Security Model

One self-contained HTML bundle built on **React 19 + `shadcn/ui` (`@radix-ui/*`) + Tailwind CSS v4 + `lucide-react`** (`< 1.5 MiB` budget, zero external CDNs, strict CSP, no `localStorage` or cookies, instant **简体中文 / English** switcher, and light/dark/system themes) adapts automatically across host surfaces:

1. **Antigravity Native `ui://` Sidebar (`aux_pane` + `global`)**:
   - Communicates over `@modelcontextprotocol/ext-apps` `postMessage` using private `app_*` tools (`visibility: ["app"]`, hidden from host LLMs) with strict single-flight incremental polling (`1.5s` active / `5s` idle) and cursor-paginated logs/transcripts.
2. **DeepSeek Harness Native Right-Sidebar Plugin (`dsh-plugin-subagent-dock`)**:
   - Installed automatically into `desktop` (and `web`, when present) profiles by `sadock setup --host=dsh`. Reuses the exact same single-file bundle inside a `sandbox="allow-scripts"` `iframe`, bridging `app_*` tools over host RPC with a narrow companion pane and thread transcript inspection (`app_thread_detail`).
3. **Cross-Host Local Web GUI (`http://127.0.0.1:<port>/`)**:
   - Uses same-origin HTTP endpoints + **SSE live streaming** (automatically falling back to single-flight polling on disconnect).

Includes a **4-tab responsive workspace** (centered layout on wide viewports, fluid compact cards and companion pane in narrow sidebars; see [docs/UI_REDESIGN.md](./docs/UI_REDESIGN.md)):
- **Overview**: Time-window and engine filters, KPI cards (slots, jobs, tokens) with SVG sparklines, activity heatmap, model/channel health timeline, and active job spotlight.
- **Jobs**: Multi-filter pill bar and high-density table with one-click single/all cancel and manual retry; slide-over inspector drawer covering output & diagnostics, live logs, thread transcript turns, attempt evidence trail (with `.zstd` XXH64 chips), and modified files.
- **Channels & Engines**: Read-only DSH/Codex binary discovery and sandbox-tier (`Tier 1/2/3`) cards with async re-probe, plus real-time channel concurrency and 3-state circuit-breaker matrix with one-click reset.
- **Settings**: Optimistic version-locked (`config_version`) visual editor with zero YAML editing — general & appearance (theme and glow presets), model allowlists, channel/breaker rules (including a generic `fragile-relay/*` preset template), and resilience/daemon defaults.

### Hardened Loopback Security Model

- **Single-Use 60s Launch Code, Zero Token Leakage**: MCP tool outputs expose only bare `http://127.0.0.1:<port>/` URLs. `sadock ui` never places long-lived tokens in browser `argv`; it mints a **single-use, 60-second launch code** (`#code=...`), strips the URL hash immediately via `history.replaceState`, and exchanges it once over `POST /auth/exchange` for an in-memory `X-Sadock-Token` Bearer (**no loopback cookies**, eliminating cross-port cookie sharing on `127.0.0.1`).
- **Mandatory Bearer on Read & Write APIs + DNS-Rebinding Defense**: Every endpoint except `GET /`, `GET /healthz`, and `POST /auth/exchange` requires `X-Sadock-Token` — explicitly including read APIs (snapshots, logs, prompts, config) and short-lived single-use SSE tickets. Every request enforces exact `Host: 127.0.0.1:<port>` and matching `Origin` validation (**always rejecting `Origin: null`** from sandboxed iframes or `file://`).
- **Strict Anti-RCE Binary Path Boundary**: Visual settings and `app_save_config` allow inspecting detected binaries and triggering safe default re-discovery, while **hard-rejecting any HTTP/UI attempt to edit executable paths or launch arguments** (`FORBIDDEN_UI_BINARY_EDIT`, HTTP 403). Custom binary paths can only be configured locally via `sadock config set-bin` or environment variables.

---

## Cross-Platform Engineering Baseline (macOS + Windows)

- **Shell-Free & `.cmd`-Safe Process Launching**: Uses `cross-spawn` across engines (routing prompts over `stdin` on Windows `.cmd` shims to avoid argument truncation/escaping hazards) and shell-free `execFile` when opening browser URLs.
- **Zero-Native-Dependency Process-Tree Cleanup**: Uses detached process groups (`kill(-pgid)`, `SIGTERM` → grace → `SIGKILL`) on macOS/Linux, and a pure-JS bundled Job Object (`KILL_ON_JOB_CLOSE`) launcher shim on Windows with automatic fallback to `taskkill /PID <pid> /T /F` + `(pid, startTime)` fingerprint sweeps.
- **Per-Version Codex Sandbox Conformance Probe**: Runs an automated two-turn probe (`read-only` initial turn + `resume` turn attempting file creation in a temp dir) for each newly discovered Codex CLI version, while placing `--sandbox <mode>` before `resume` and restating `-c sandbox_mode="<mode>"` + `-c approval_policy="never"` on every turn. Any version failing enforcement automatically downgrades to `Tier 3` with a visible warning badge.
- **Atomic Storage, Secret Permissions & Entrypoint Resilience**: `O_CREAT | O_EXCL` locks with fingerprint-verified dead-lock reaping, atomic same-directory `rename` writes, `0600` POSIX permissions / Windows current-user SID `icacls` ACLs on secrets and backups, and `fileURLToPath` + `realpathSync` CLI direct-execution detection across npm symlinks, paths with spaces, and Windows `.cmd` shims.

---

## Roadmap

- **`v0.1.0` (Current Release)**: Cross-platform (`macOS` + `Windows`) local daemon, zero-upstream-dependency `codex exec` + DSH `headless` drivers, 6 orthogonal MCP tools + 7 app-only private tools, single-actor CAS resilience engine with multi-frame `.zstd` XXH64 verification, React 19 / `shadcn/ui` 4-tab bilingual single-file dashboard (AGY `ui://` sidebar + DSH native right-sidebar plugin + local Web GUI), and format-preserving `sadock setup` / `uninstall`.
- **`v0.1.x` (Near-Term Polish & Resilience)**: Add an optional `--codex-model <slug>` flag (and lightweight low-effort probe model support) to `sadock config probe --verify-sandbox` so upstream capacity spikes on the default Codex model (`Selected model is at capacity`) cannot stall the two-round read-only sandbox verification or block `engine-probes.json` caching; surface cached sandbox verification status and a one-click re-verify trigger in the dashboard settings view.
- **`v0.2` (Multi-CLI Ecosystem Expansion)**: Isolated [`@enderfga/claw-orchestrator`](https://github.com/Enderfga/claw-orchestrator) (MIT) integration under strict guardrails (no upstream `SessionManager`, root exports only, `sadock`-owned `write_paths` admission, and strict `thread.id === requested_session_id` verification) for optional `codex app-server`, AGY CLI, and additional coding CLIs (Claude Code / OpenCode / Grok), native sidebar shell for Codex desktop reusing the same single-file frontend, and opt-in advanced toolsets.

See [docs/PRD.md](./docs/PRD.md) for the complete architecture specification, state-transition table, canonical error taxonomy, and security contracts.

---

## License & Acknowledgments

Released under the [MIT License](./LICENSE).

Built with respect and gratitude to the open-source community, including the Model Context Protocol / MCP Apps ecosystem and [`@enderfga/claw-orchestrator`](https://github.com/Enderfga/claw-orchestrator) (MIT). See [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md) for third-party license notices.
