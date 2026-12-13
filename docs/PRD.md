# `subagent-dock` (`sadock`) Product Requirements & Architecture Specification (v1.0)

> **Version**: v1.0 (Architecture & Security Hardened)  
> **Package / CLI / License**: `subagent-dock` / `sadock` / **MIT**  
> **Runtime Baseline**: **Node.js >= 22.15.0** (Node 24 LTS recommended; native streaming `node:zlib` zstd decompression), **macOS + Windows**

---

## 1. Product Positioning & Core Value

### 1.1 Overview
`subagent-dock` is an open-source, cross-platform multi-engine subagent orchestrator for users working across **Antigravity (AGY)**, **OpenAI Codex**, and **DeepSeek Harness (DSH)**. It unifies heterogeneous local agent CLIs behind **6 orthogonal MCP tools**, a **server-side resilience brain**, and a **unified bilingual dashboard** (Antigravity native `ui://` sidebar + cross-host local Web GUI).

### 1.2 Core Differentiators
| Dimension | Single-Engine MCPs | Heavyweight Multi-CLI Runtimes | `subagent-dock` |
| :--- | :--- | :--- | :--- |
| **Tool Surface** | Single engine only | Dozens of overlapping tools (high context bloat) | **6 orthogonal MCP tools in `v0.1`** with opt-in expansion hooks |
| **Orchestration Logic** | Relies on 100+ lines of prompt instructions executed by the host LLM | Lacks channel-level concurrency windows, zero-side-effect backoff & manifest early-exit | **Server-side state machine**; thin `SKILL.md` (~35 lines) |
| **Observability** | Black-box polling loops | External browser console only | **Single frontend, dual host modes**: AGY native `ui://` sidebar + local Web GUI |
| **Configuration UX** | Hand-edited scripts / hardcoded paths | Manual config & env flags | **Zero-config auto-discovery + `v0.1` built-in visual settings** |
| **DSH & Cross-Platform** | Often POSIX-only | Generic ACP bridge rejects `read-only` sandboxing | **Dual-engine core**: isolated `claw-orchestrator` SDK + dedicated cross-platform DSH `headless` driver |
| **Multi-Host Onboarding** | Single host | Manual per-host config edits | **macOS + Windows** + format-preserving `sadock setup` (zero symlinks) |

### 1.3 Internationalization & Privacy Baseline
- **Bilingual by Design (`v0.1`)**: One-click Chinese / English switcher in the dashboard; default Chinese `README.md` with synchronized English `README.en.md`; bilingual `SKILL.md` templates.
- **100% Local, Zero Telemetry**: All configuration, state, and run ledgers stay strictly inside the user's local home directory (`~/.subagent-dock/` or `SADOCK_HOME`). No personal endpoints, private relay names, or machine-specific paths are ever hardcoded.

---

## 2. System Architecture

### 2.1 Single Local Daemon + Thin Stdio Bridges + Dual-Engine Core

```mermaid
flowchart TD
    subgraph Hosts["Multi-Host Clients (Zero-Symlink Config, 180s Tool Timeout)"]
        AGY["Antigravity Host"]
        CDX["Codex Host"]
        DSH["DSH Desktop Host"]
    end

    subgraph Bridges["Thin Stdio MCP Bridges (Absolute node + cli.js)"]
        B1["sadock mcp --host=agy"]
        B2["sadock mcp --host=codex"]
        B3["sadock mcp --host=dsh"]
    end

    subgraph Daemon["Single Local Daemon sadock-daemon (127.0.0.1 + Memory Bearer Auth)"]
        API["6 Core MCP Tools + App-Only Private Tools"]
        FSM["CAS Atomic State Machine & Resilience Brain"]
        CFG["Version-Locked Config Store (~/.subagent-dock/config.yaml)"]
        LEDGER["Idempotency & Run Ledger (~/.subagent-dock/ledger/)"]
        UI["Single-File Frontend -> AGY ui:// Polling & Web SSE"]
    end

    subgraph Engines["Dual-Engine Core (macOS + Windows)"]
        E1["Engine A: Isolated @enderfga/claw-orchestrator Session Layer (Codex; v0.2 AGY etc.)"]
        E2["Engine B: Dedicated Cross-Platform DSH headless Driver (Hard Sandbox / Patch / Native Streaming zstd)"]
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

### 2.2 Single Local Daemon Lifecycle & Isolation
- **On-Demand Launch & Cross-Host Continuity**: Any host invoking `sadock mcp` checks a cross-platform exclusive lock file and health endpoint; if absent, it launches `sadock-daemon` in the background, otherwise connects to the active daemon. All hosts share one concurrency pool, one channel circuit-breaker state, one run ledger, and one stable Web GUI URL. Running subagents survive host restarts.
- **Strict State Isolation**: All state lives strictly under `~/.subagent-dock/` (overridable via `SADOCK_HOME`). Never pollutes `~/.openclaw` or host-private directories.
- **Cross-Platform Orphan Recovery**: Tracks active child processes via `(pid, processStartTime, bootId)` fingerprints instead of POSIX `/bin/ps` scans; explicit `shutdown()` cleans up all managed process trees on exit.

### 2.3 Dual-Engine Integration Rules
1. **Engine A — `@enderfga/claw-orchestrator` (MIT npm dependency, no hard fork)**:
   - **No naked `SessionManager` global side effects**: Bare instantiation of upstream `SessionManager` touches shared `~/.openclaw`, starts TTY delivery leases, kills unrelated PIDs, and defaults `maxConcurrentSessions` to `5`. `subagent-dock` must compose low-level session classes (`PersistentCodexSession`, `PersistentCodexAppServerSession`, `CodexAppClient`, `spawnEngine`) directly—or inject fully isolated state/PID directories, disable TTY/orphan sweeps, explicitly configure `maxConcurrentSessions >= global_max_concurrent` (default `>= 12`), and set `workspaceLock: "off"` so parallel mutually-exclusive writes in non-Git directories do not serialize.
   - **Codex Strict Resume & Sandbox Guard**: Upstream `PersistentCodexAppServerSession` silently falls back to `thread/start` when `thread/resume` fails. The `subagent-dock` adapter must reject silent fallback and assert returned `thread.id === requested_session_id` (otherwise fail with `NOT_ADOPTABLE`). `codex exec resume` must explicitly re-pass sandbox constraints every turn. Prompt delivery on Windows `.cmd` shims goes via `stdin`.
   - **Explicit Binary & Model Discovery**: `subagent-dock` discovers binaries in priority order (`CODEX_BIN` env / CLI-configured path -> `PATH` -> platform app bundle/install paths on macOS & Windows) and passes them explicitly.
2. **Engine B — Dedicated Cross-Platform DSH `headless` Driver**:
   - Invokes `dsh --profile headless --json --permission-mode <mode>` with isolated per-job stream-idle `--patch` files.
   - **Native Streaming `zstd` Archive Inspection**: Uses Node.js `>= 22.15` built-in `zlib.createZstdDecompress()` to scan JSONL line-by-line in bounded memory (never buffering 64 MiB uncompressed payloads in heap). Any truncated frame or non-clean EOF fails closed (`false`).
   - **Windows Real-Machine Smoke Gate**: Before tagging `v0.1`, Windows DSH installation paths, `--dump-config` YAML structure, session directory path encoding, and Windows `read-only` sandbox enforcement must pass real-machine verification; if a platform lacks hard sandboxing, its metadata downgrades automatically and skips unchecked retry fast-paths.

---

## 3. MCP Tool Contracts & Thin `SKILL.md`

### 3.1 Six Orthogonal Core MCP Tools (`v0.1`)
- **Protocol Compliance**: Explicit `initialize` version negotiation; full `inputSchema` + `outputSchema`; dual `content` (compact model-readable summary) + `structuredContent` (strictly capped `< 128 KiB`, far below host 1 MiB trajectory limits); `_meta.progressToken` incremental notifications.
- **Cancellation Semantics**: `notifications/cancelled` emits **no response frame** and **only cancels the active RPC wait**, leaving background subagents running (preventing accidental kills on host reconnect). Terminating subagents requires explicit `sadock_wait(cancel: true)` or clicking cancel in the dashboard.

| # | Tool Name | Purpose | Key Inputs | Output Design |
| :-: | :--- | :--- | :--- | :--- |
| 1 | `sadock_list_models` | Probe and aggregate models, allowlists, read-only tiers, quotas & breaker states across engines | `force_refresh?`, `include_disabled?` | Allowlisted models (`engine`, `channel`, `max_effort`, `readonly_tier`, `quota`, `breaker_state`) + compact non-allowlisted summary |
| 2 | `sadock_validate` | Zero-side-effect validation of batch params, mutually-exclusive write sets & idempotency state | `tasks[]` | Per-task validation verdict, resolved defaults & warnings (no process spawned) |
| 3 | `sadock_dispatch` | Atomically admit & dispatch 1–12 heterogeneous subagents (single task = batch of 1; `session_id` = resume) | `tasks[]` (mandatory unique `idempotency_key`; optional per-task `auto_resume?`, `completion_manifest?`), batch `wait_timeout_sec?`, `auto_resume?` (task overrides batch), `fallback_policy?` | Waits up to host-clamped `wait_timeout_sec`; returns `batch_id`, top-level states, `attempts[]` counts & **token-free** `dashboard_url`; duplicate `idempotency_key` deterministically returns original run |
| 4 | `sadock_wait` | Incrementally poll running jobs or issue non-blocking cancellation | `job_ids[]`, `wait_timeout_sec?`, `cancel?` | Latest per-job states, `all_terminal`, `all_succeeded`, error/attempt metadata & compact `final_answer` |
| 5 | `sadock_detail` | Fetch full output, turn chain, `attempts[]` trace & modified files on demand | `job_id` or `session_id`, `sections?`, `cursor?` | Cursor-paginated to protect host context window |
| 6 | `sadock_dashboard` | Declare `_meta.ui.resourceUri` & AGY `aux_pane` (`hideFloatingComposer: true`) / `global` entrypoints | `{}` or `batch_id?` | Initial payload strictly `< 32 KiB`; **never embeds auth tokens in tool output** |

- **Host-Adaptive Wait Clamping**: `wait_timeout_sec` clamp ceiling adapts per `--host` (default `150s` when paired with `180s` host client timeout configured by `sadock setup`; safely falls back to `45s` on legacy 60s clients).
- **Future Toolsets**: Internally grouped by toolset; `v0.1` enables `@core` only, while `v0.2+` allows opt-in advanced toolsets via config.

### 3.2 App-Only Private Tools (`visibility: ["app"]`, hidden from host LLMs)
- `app_snapshot(since_version?)`: Single-flight incremental snapshot (slots, runs, channel health, tokens).
- `app_job_logs(job_id, cursor?, limit_bytes?)`: Cursor-paginated live output stream, turn chain & file diff summary.
- `app_job_action(action, target_id)`: Cancel single job, cancel all, retry/resume failed shard, or reset a circuit breaker.
- `app_get_config` / `app_save_config(config_version, patch)`: Optimistic version-locked read/write of safe UI-editable config fields (**never executable binary paths**).
- `app_probe_engines()`: Async engine health/version probe decoupled from the 12-slot task pool.

### 3.3 Thin `SKILL.md` Prompt Layer (~35 lines)
1. Task sharding, mutually-exclusive write sets, and response-length budgets.
2. Default **pre-dispatch model confirmation**: probe `sadock_list_models`, apply `N = 6` threshold (`N <= 6` per-slot single-select; `N > 6` homogeneous multi-select Round-Robin), using interactive cards on AGY or numbered text confirmation on Codex/DSH.
3. Explicit **autopilot / unattended mode**: when explicitly instructed by the user (or inside unattended goal loops), dispatch directly using configured default routing profiles.

---

## 4. Server-Side Resilience Brain & CAS Atomic State Machine

### 4.1 Two-Level Concurrency Control
- Global slot cap (default `12`, configurable) + per-channel / model-glob concurrency caps (e.g., `max_concurrent: 2` for fragile channels).
- Queued channel tasks backfill 1-for-1 inside the daemon without blocking healthy channels or burning host conversation turns.

### 4.2 Complete CAS Atomic State Machine

```mermaid
stateDiagram-v2
    [*] --> Queued: Atomic admission + idempotency_key ledger
    Queued --> Running: Global & channel slots acquired
    Queued --> FrozenByBreaker: Channel breaker open
    Queued --> Cancelled: Irreversible cancel tombstone

    Running --> BackoffR: 429/503 + positive zero-side-effect proof
    Running --> AutoResumeA: Timeout/transient error with progress (under cap)
    Running --> RetryB: Transient error, no progress, resumable session (under cap)
    Running --> VerifyingManifest: Manifest completed=true -> stop process first, then reverify SHA256
    Running --> Succeeded: Clean completion
    Running --> Failed: Hard error / step truncation / retry budget exhausted / gate false with no resume
    Running --> Cancelled: Irreversible cancel tombstone

    VerifyingManifest --> Succeeded: Process exited & target file hashes match 100%
    VerifyingManifest --> AutoResumeA: Hash mismatch & resume budget remains
    VerifyingManifest --> Failed: Hash mismatch & no resume eligible
    VerifyingManifest --> Cancelled: Irreversible cancel tombstone

    BackoffR --> Queued: Backoff timer elapsed (budget <= 180s)
    BackoffR --> Cancelled: Irreversible cancel tombstone

    AutoResumeA --> Queued: Append attempts[], top-level stays non-terminal, resume session_id
    AutoResumeA --> Cancelled: Irreversible cancel tombstone

    RetryB --> Queued: Cooldown elapsed, append attempts[], retry same session_id
    RetryB --> Cancelled: Irreversible cancel tombstone

    FrozenByBreaker --> Queued: Exclusive arbitration (manual reset OR explicit fallback takeover)
    FrozenByBreaker --> Failed: Default no silent model switch -> report frozen
    FrozenByBreaker --> Cancelled: Irreversible cancel tombstone

    Failed --> Queued: Manual dashboard retry/resume (new attempt version)
```

Core invariants:
1. **Single-Actor CAS & Cancel Tombstone**: Every job mutation serializes through a single actor with monotonic `state_version`. Cancellation sets an irreversible `cancel_tombstone = true` across every non-terminal state, eliminating timer resurrection, retry/resume races, and double-enqueuing.
2. **Transparent Internal Attempts**: Resume/retry rounds record into `job.attempts[]` while the top-level `job.status` stays non-terminal until budgets are exhausted.
3. **TOCTOU-Safe Manifest Early-Exit**: Upon seeing `completed: true` in an agreed `completion_manifest`, the daemon transitions to `VerifyingManifest`, stops the child process tree and awaits full exit, and **re-verifies target file sizes and SHA256 hashes post-exit** before marking `Succeeded`.
4. **Positive-Evidence Zero-Side-Effect Gate (`BackoffR`)**:
   - Verified Tier 1 hard-sandbox `read-only` tasks may retry directly;
   - Writable tasks and Tier 2/3 read-only tasks **never equate truncated/missing stream events with zero writes**. Entry into `BackoffR` requires positive proof: engine rejected before turn start, clean-EOF streaming DSH `.zstd` scan with zero tool calls, or complete stream terminator with zero tool calls. Otherwise route explicitly to `RetryB` or `Failed`.
5. **3-State Channel Circuit Breaker (Closed -> Open -> Half-Open)**: Opens after `>= 2` distinct jobs fail with matching `AUTH`/`QUOTA` errors within a sliding window (default 5 min), freezing queued channel tasks without affecting healthy channels. After cooldown, transitions to `Half-Open` allowing 1 probe job before closing or re-opening. **No silent model switching by default**; fallback takeover occurs only when explicitly configured/authorized and is highlighted in outputs and UI.
6. **Hard Stop-Loss**: Never blindly retry step-output/reasoning truncation (`PI_AI_ERROR`-class) or `AUTH`/`QUOTA`/`INVALID_REQUEST` hard errors.

### 4.3 Read-Only Permission Tiers & Anti-Recursion Lock
- **Permissive Execution with Honest Tier Badges**: Engines display `Tier 1 Hard Sandbox` (DSH `headless`, Codex), `Tier 2 Soft Plan-Mode` (v0.2 AGY CLI, Claude Code), or `Tier 3 Prompt-Only` (generic ACP/custom). Under `read-only`, Tier 1/2 enable their strongest native locks; Tier 3 executes with injected read-only prompt guard + visible UI warning badge, and **never qualifies for the unchecked read-only retry fast-path**. An optional `strict_hard_sandbox` toggle is exposed in settings.
- **Physical Anti-Recursion**: Every spawned child receives `SUBAGENT_DEPTH=<current + 1>` and `SUBAGENT_PARENT_JOB=<job_id>`. When `SUBAGENT_DEPTH >= max_nesting_depth` (default `1`), dispatch is physically rejected.

---

## 5. Dual-Mode Dashboard GUI & Security Boundaries

### 5.1 Single Frontend, Dual Transport Adapters
One self-contained HTML bundle (zero external CDNs, CSP-compliant, no `localStorage`, no reliance on window `teardown` hooks) switches transport automatically:
- **AGY `ui://` Sidebar (`aux_pane` with `hideFloatingComposer: true` + `global`)**: Uses `@modelcontextprotocol/ext-apps` `postMessage` to call `app_*` tools via **single-flight incremental polling** (1.5s active / 5s idle, strictly 1 request in flight) + cursor-paginated `app_job_logs`.
- **Local Web GUI (`http://127.0.0.1:<port>/`)**: Same-origin HTTP API + **SSE live stream** (automatic fallback to single-flight polling on disconnect).

### 5.2 Local Web Security Hardening
1. **No UI Binary-Path Editing (Anti-RCE)**: Visual settings allow read-only inspection of detected engine binaries/versions and triggering safe default re-discovery, but **never accept custom executable paths or launch arguments over HTTP or `app_save_config`**. Custom binary overrides are restricted strictly to local CLI (`sadock config set-bin <engine> <path>`) or environment variables.
2. **Zero Token Leakage to LLM Context**: MCP tool outputs never include auth tokens (only bare `http://127.0.0.1:<port>/`). `sadock ui` opens the browser with a **`#token=...` URL hash fragment** (never transmitted in HTTP headers or server logs), which the frontend immediately strips via `history.replaceState` and keeps solely in memory (or accepts a one-time terminal code).
3. **Memory Bearer + Strict Host/Origin Validation (No Loopback Cookies)**: Loopback cookies are avoided because browsers share them across ports on `127.0.0.1`. All mutating APIs require memory-held `X-Sadock-Token` (SSE uses short-lived one-time tickets) plus exact `Host` (`127.0.0.1:<port>`) and `Origin` checks to defeat DNS rebinding and cross-port CSRF.
4. **Optimistic Config Locking**: All config writes require monotonic `config_version` to prevent AGY sidebar and browser tabs from silently overwriting each other.

### 5.3 Core Views (`v0.1`)
- **Live Monitor (Monitor + Light Control)**: Responsive narrow-sidebar cards / wide-screen table showing the 12-slot bar, channel health lights (Healthy / Cooldown / Half-Open / Open), token/duration summary, per-job step/backoff countdown, read-only tier badges, cursor log drawer & modified-file list; supports one-click cancel single/all, manual retry of failed shards, and breaker reset (dispatch remains in chat).
- **Visual Settings (Zero-YAML Editing)**: Backed by atomic `~/.subagent-dock/config.yaml` with backups and explicit save confirmation — engine probe status, grouped model allowlist checkboxes, channel concurrency/idle-timeout/breaker/fallback rules, and global defaults (slots, resume caps, strict sandbox toggle, language, ledger retention).

---

## 6. Cross-Platform Baseline & `sadock setup`

### 6.1 macOS + Windows Engineering Baseline
- **Process Launch**: `cross-spawn` everywhere (Windows `.cmd` prompts routed over `stdin`).
- **Process-Tree Cleanup**: macOS/Linux detached process groups; Windows **Job Objects (`KILL_ON_JOB_CLOSE`) + `taskkill /PID <pid> /T /F` fallback**.
- **Locks & Secret Permissions**: Cross-platform `O_CREAT | O_EXCL` locks + atomic same-dir `rename`; token file permissions set to `0600` on macOS/Linux and current-user-only ACL on Windows.

### 6.2 Format-Preserving `sadock setup`
1. **Absolute Executable Paths**: Writes resolved absolute `node` + absolute `cli.js` paths into host configs (never bare `npx` or `.cmd` shims that fail under empty GUI `PATH`).
2. **Per-Host Safe Patching + `180s` Tool Timeout Alignment**:
   - **Antigravity**: Generates an isolated plugin directory under `~/.gemini/config/plugins/subagent-dock/` (never mutating AGY internal globals).
   - **Codex**: Applies a format-preserving section patch + round-trip validation to `~/.codex/config.toml` (`[mcp_servers.subagent-dock]`, `--host=codex`, **`tool_timeout_sec = 180`**).
   - **DSH**: Uses a CST-preserving YAML parser (preserving comments, `!!js` tags, and `"off"` keys) to append an isolated MCP client entry **exclusively** to `~/.dsh/profiles/desktop/cordis.patch.yml` (`--host=dsh`, `180s` timeout), never replacing `mcp-manager` and never touching `headless`/`acp` profiles.
3. **Preview, Backup, Zero Symlinks & Rollback**: Previews every change, backs up originals to `~/.subagent-dock/backups/<timestamp>/`, copies `SKILL.md` as real version-stamped files (zero symlinks), and provides `sadock setup --sync`, `sadock uninstall`, and optional `rulesync` templates.

---

## 7. Release Roadmap & Non-Goals

- **`v0.1` (MVP)**: Cross-platform (`macOS` + `Windows`) daemon, DSH `headless` + Codex engines, 6 core tools, CAS resilience brain, bilingual AGY `ui://` sidebar + local Web GUI (monitor + safe visual settings), `sadock setup`, and Windows real-machine smoke verification.
- **`v0.2` (Expansion)**: AGY CLI & additional `claw-orchestrator` engines (Claude Code / OpenCode / Grok), native sidebar shells for Codex desktop and DSH Cordis (reusing the same frontend), and opt-in advanced toolsets.
- **Explicit Non-Goals**: No 89-tool sprawl, no replacing DSH batch execution with ACP, no form-based dispatch workbench in the dashboard, and no mandatory Git repository requirement.
