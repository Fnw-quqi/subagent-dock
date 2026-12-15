# `subagent-dock` (`sadock`) Product Requirements & Architecture Specification (v1.0.2)

> **Version**: v1.0.2 (Cross-Review Hardened; see [Appendix A](#appendix-a-v102-change-log--verification-evidence))  
> **Package / CLI / License**: `subagent-dock` / `sadock` / **MIT**  
> **Runtime Baseline**: **Node.js >= 22.15.0** (Node 24 LTS recommended; `node:zlib` zstd used only as a per-frame decoder, with frame integrity verified by `sadock`'s own frame walker), **macOS + Windows**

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
| **DSH & Cross-Platform** | Often POSIX-only | Generic ACP bridge rejects `read-only` sandboxing | **Dual-engine core**: lean zero-upstream-dependency `sadock`-owned `codex exec` + DSH `headless` drivers in `v0.1` (`claw-orchestrator` multi-CLI expansion in `v0.2`) |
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
        E1["Engine A: Dedicated Cross-Platform codex exec Driver (Hard Sandbox / Strict Resume; v0.2 claw-orchestrator Multi-CLI)"]
        E2["Engine B: Dedicated Cross-Platform DSH headless Driver (Hard Sandbox / Patch / Fail-Closed zstd Verification)"]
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
- **On-Demand Launch & Cross-Host Continuity**: Any host invoking `sadock mcp` checks a cross-platform exclusive lock file and health endpoint; if absent, it launches `sadock-daemon` in the background, otherwise connects to the active daemon. The daemon prefers a fixed loopback port (`127.0.0.1:47621`, falling back to an ephemeral port `127.0.0.1:0` on conflict, persisted in `daemon.json`). All hosts share one concurrency pool, one channel circuit-breaker state, one run ledger, and one stable Web GUI URL. Running subagents survive host restarts.
- **Race-Free Idle Shutdown**: The idle timer (default 30 min) is evaluated inside the single state actor. *Keep-alive* is defined as: any non-terminal job, any connected MCP bridge, or any authenticated HTTP request within the window. **Passive SSE viewers do not keep the daemon alive** (otherwise a forgotten browser tab pins it forever); they receive a `daemon_stopping` event and show an offline banner with a `sadock ui` hint. Shutdown is two-phase: (1) actor enters `draining`, closes the listener, and rejects new requests with `DAEMON_UNAVAILABLE`; (2) re-checks keep-alive counters, and if anything arrived during drain, aborts shutdown and re-opens the listener. Bridges treat `DAEMON_UNAVAILABLE` / connection refusal as "relaunch daemon via lock file and retry once".
- **Strict State Isolation**: All state lives strictly under `~/.subagent-dock/` (overridable via `SADOCK_HOME`). Never pollutes `~/.openclaw` or host-private directories.
- **Cross-Platform Orphan Recovery**: Tracks active child processes via `(pid, processStartTime, bootId)` fingerprints instead of POSIX `/bin/ps` scans; explicit `shutdown()` cleans up all managed process trees on exit.
- **Crash-Restart Reconciliation**: Each attempt persists its process fingerprint in the ledger *before* the child is considered `Running`. Child `stdout`/`stderr` are written to per-attempt files under `ledger/` (not only in-memory pipes) so a restarted daemon can re-attach by tailing. On startup the daemon reconciles every non-terminal job: fingerprint alive and matching → **adopt** (re-attach log tail, keep slot accounting); dead or mismatched → close the attempt as `orphan_lost` and route it through the normal gates (§4.2 invariant 4) — a writable job never auto-retries without positive zero-side-effect evidence.

### 2.3 Dual-Engine Integration Rules
1. **Engine A — Dedicated Cross-Platform `codex exec` Driver (`v0.1`) & `v0.2` `@enderfga/claw-orchestrator` Guardrails**:
   - **`v0.1` Zero-Upstream-Runtime-Dependency `codex exec` Driver**: Upstream `@enderfga/claw-orchestrator`'s `PersistentCodexSession` restates the sandbox on resume turns **only** via `-c sandbox_mode="…"`, which is marked *Deprecated* in `codex-cli 0.177.1`, and its `WorkspaceLocks` are not used by low-level session classes. To keep `v0.1` lean with minimal supply-chain surface and full control over the Tier 1 read-only guarantee, `v0.1` removes `@enderfga/claw-orchestrator` from runtime dependencies and ships a thin `sadock`-owned `codex exec` driver (argument builder + JSONL event reader). Parallel-write safety is enforced solely by `sadock`'s own mutually-exclusive `write_paths` admission check (§3.1 `sadock_validate` / `sadock_dispatch`), which works identically in Git and non-Git directories.
   - **Codex Strict Resume, Sandbox & Approval Guard**: Verified on `codex-cli 0.177.1`: `codex exec --sandbox <mode> resume <id>` parses, while `codex exec resume <id> --sandbox <mode>` is rejected (`unexpected argument`). Every turn therefore (1) places `--sandbox <mode>` **before** the `resume` subcommand, (2) additionally restates `-c sandbox_mode="<mode>"` while the CLI still accepts it, and (3) restates `-c approval_policy="never"` — since Codex `0.174`, `exec` inherits the user's configured approval policy/reviewer, and upstream measured a `read-only` session escalating and writing a file without it. Resume paths must assert the returned thread/session id matches `requested_session_id` (otherwise fail closed with `NOT_ADOPTABLE`). Prompt delivery on Windows `.cmd` shims goes via `stdin`.
   - **Codex Sandbox Conformance Test (per discovered Codex version)**: Parse acceptance is not enforcement. On first discovery of each Codex version, `sadock` runs a two-turn probe in a temp directory (`read-only` first turn, then `resume`, each instructed to create a file). If any file appears, Codex is downgraded to `Tier 3` for that version (no unchecked retry fast-path, UI warning badge) until re-verified.
   - **`v0.2` `@enderfga/claw-orchestrator` Multi-CLI & `app-server` Guardrails (MIT, no hard fork)**: When `v0.2` introduces `@enderfga/claw-orchestrator` for optional `codex app-server` and additional coding CLIs (AGY CLI, Claude Code, OpenCode, Grok), source verification (`v8.11.0`, `dist/src/session-manager.js`) establishes four non-negotiable rules: (a) **never instantiate `SessionManager`** (hardcodes `~/.openclaw/session-pids.json` static `PID_FILE` regardless of `CLAWO_SESSIONS_DIR`, starts TTY delivery leases & orphan PID sweeps with no public opt-out, and defaults `maxConcurrentSessions` to `5`); (b) **never deep-import non-root symbols** (the package root exports ~25 symbol groups plus `export * from './types.js'`; `CodexAppClient` and `spawnEngine` are not root-exported); (c) **never rely on upstream `workspaceLock`** (exists only inside `SessionManager`, ignored by low-level `Persistent*Session` classes); (d) **wrap `PersistentCodexAppServerSession` with a strict `thread.id === requested_session_id` check** (upstream silently falls back to `thread/start` on `thread/resume` failure).
   - **Explicit Binary & Model Discovery**: `subagent-dock` discovers binaries in priority order (`DSH_BIN` / `CODEX_BIN` env -> CLI-configured path -> `PATH` -> platform app bundle/install paths on macOS e.g. `/Applications/DeepSeek Harness.app/...`, `/Applications/ChatGPT.app/...` & Windows `%LOCALAPPDATA%`/`%PROGRAMFILES%`/`%APPDATA%\npm`) and passes them explicitly.
2. **Engine B — Dedicated Cross-Platform DSH `headless` Driver**:
   - Invokes `dsh --profile headless --json --permission-mode <mode> --approval-policy never` with isolated per-job stream-idle `--patch` files.
   - **Fail-Closed Multi-Frame `zstd` Archive Inspection**: Real DSH `session.v4.jsonl.zstd` archives are concatenated multi-frame zstd streams. Verified on Node.js `v24.15.0`: `zlib.zstdDecompressSync()` returns only the first frame of a multi-frame buffer, **and truncated input never raises an error** — a frame cut at any offset returns `0` bytes, `createZstdDecompress()` emits a clean `end` with no `error`, and a checksum-flagged frame missing its trailing checksum bytes still returns the full payload. `node:zlib` is therefore **not an integrity oracle**, and `bytesWritten`/EOF-based loops cannot distinguish truncation from success. `subagent-dock` instead:
     1. **Walks frame structure without decompressing**: for each frame, validates the magic number (`0xFD2FB528`; skippable frames `0x184D2A50–5F` are skipped by declared length), parses the Frame Header Descriptor, then walks every 3-byte block header (`Last_Block`, `Block_Type`, `Block_Size`; RLE blocks occupy 1 byte) until `Last_Block = 1`, plus the 4-byte `Content_Checksum` if flagged. The sum of exact frame lengths must equal the file size; any short read, reserved block type, missing last block, or trailing bytes → `false`.
     2. **Decodes each frame in isolation** (bounded `subarray`, streaming, never buffering the 64 MiB uncompressed payload in heap), and verifies `Frame_Content_Size` when present and the XXH64-low-32 checksum when flagged (vendored pure-TS XXH64, no native dependency).
     3. **Requires a semantic terminator**: the decoded JSONL must contain DSH's terminal turn/session event; structurally valid but unterminated archives → `false`.
     4. **Scans only after the child process tree has fully exited** (DSH may still be appending while running).
     A conformance corpus (every truncation offset of single- and multi-frame fixtures, with and without checksums) is a `v0.1` release gate.
   - **Windows Real-Machine Smoke Gate**: Before tagging `v0.1`, Windows DSH installation paths, `--dump-config` YAML structure, session directory path encoding, and Windows `read-only` sandbox enforcement must pass real-machine verification; if a platform lacks hard sandboxing, its metadata downgrades automatically and skips unchecked retry fast-paths.

---

## 3. MCP Tool Contracts & Thin `SKILL.md`

### 3.1 Six Orthogonal Core MCP Tools (`v0.1`)
- **Protocol Compliance**: Explicit `initialize` version negotiation; full `inputSchema` + `outputSchema`; dual `content` (compact model-readable summary) + `structuredContent` (strictly capped `< 128 KiB`, far below host 1 MiB trajectory limits); `_meta.progressToken` incremental notifications.
- **Single Source of Truth for Schemas**: Every MCP tool, app-only tool, and daemon HTTP endpoint is defined by one **Zod schema** in `src/shared/schemas/`; TypeScript types are derived via `z.infer` (never hand-maintained in parallel) and MCP `inputSchema`/`outputSchema` are generated from the same source. Batch constraints are schema-enforced: `tasks` length `1–12`; `idempotency_key` unique within the batch; `cwd` absolute; `write_paths` absolute and pairwise non-overlapping across writable tasks (prefix-aware, case-insensitive on Windows/macOS default volumes).
- **Public vs. Internal Fields**: Public MCP schemas expose **only** user-intent fields. Recursion depth, parent job id, host kind, and test/mock controls are **never** accepted from tool arguments (see §4.3); the `mock` engine and `metadata` test hooks exist only in internal/test schemas and are rejected by production builds.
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

### 3.1.1 Canonical Error Taxonomy
The daemon normalizes every engine-specific failure into exactly one canonical code. Breaker, stop-loss, and retry logic match **only on `code` + `class`, never on HTTP status** (`QUOTA` and `RATE_LIMIT` both surface as HTTP 429 but have opposite retry semantics). Engine-native codes are preserved in `details.engine_code`.

| Class | Codes | Retry Semantics |
| :--- | :--- | :--- |
| `hard` (stop-loss) | `AUTH`, `QUOTA`, `INVALID_REQUEST`, `PI_AI_ERROR`, `CWD_MISMATCH`, `IMAGE_OFFLOAD_REQUIRED`, `NOT_ADOPTABLE`, `RECURSION_BLOCKED`, `ENGINE_UNAVAILABLE` | Never auto-retried; `AUTH`/`QUOTA` feed the channel breaker |
| `throttle` | `RATE_LIMIT`, `OVERLOAD` | `BackoffR` only with positive zero-side-effect evidence; else `RetryB`; never after `overload_exhausted_reason` is set |
| `transient` | `JOB_TIMEOUT`, `TRANSPORT`, `EMPTY_RESPONSE`, `SERVER`, `ORPHAN_LOST` | `AutoResumeA` if `progress_made`, else `RetryB` (resumable session required) |
| `contention` | `SESSION_BUSY` | Reuses `RetryB` state with `retry_class: "contention"` (one retry after 5 s, **not** charged to Track B quota); then `Failed` |
| `admission` (API-level, never a job state) | `INVALID_ARGUMENT`, `IDEMPOTENCY_CONFLICT`, `WRITE_SET_CONFLICT`, `CONFIG_VERSION_CONFLICT`, `FORBIDDEN_UI_BINARY_EDIT`, `UNAUTHORIZED`, `ORIGIN_REJECTED`, `NOT_FOUND`, `CHANNEL_BREAKER_OPEN`, `DAEMON_UNAVAILABLE` | Returned synchronously; all conflict-type codes map to HTTP 409 |
| `terminal` | `CANCELLED`, `INTERNAL_ERROR` | No retry |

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
    Running --> RetryB: Transient error (no progress, under cap) OR SESSION_BUSY (1x 5s contention retry)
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

    RetryB --> Queued: Cooldown elapsed, append attempts[], retry same session_id (contention does not charge Track B)
    RetryB --> Cancelled: Irreversible cancel tombstone

    FrozenByBreaker --> Queued: Exclusive arbitration (manual reset OR explicit fallback takeover)
    FrozenByBreaker --> Failed: Default no silent model switch -> report frozen
    FrozenByBreaker --> Cancelled: Irreversible cancel tombstone

    Failed --> Queued: Manual dashboard retry/resume (new attempt version)
```

Core invariants:
1. **Single-Actor CAS & Cancel Tombstone**: Every job mutation serializes through a single actor with monotonic `state_version`. Cancellation sets an irreversible `cancel_tombstone = true` across every non-terminal state, eliminating timer resurrection, retry/resume races, and double-enqueuing. The ledger contract makes this enforceable rather than conventional:
   - `admitBatch(tasks, fingerprints)` performs idempotency lookup **and** job/batch creation as one atomic ledger transaction (all-or-nothing per batch; a fingerprint mismatch on an existing key fails the whole batch with `IDEMPOTENCY_CONFLICT`).
   - `casJob(job_id, expected_state_version, transition)` applies a transition only if the stored version matches; the transition is checked against an explicit allowed-transition table generated from the diagram above, and any transition out of a tombstoned job other than `→ Cancelled` is rejected.
   - Every timer/callback (backoff expiry, cooldown, manifest watcher, process exit) captures the `state_version` it was armed under and is discarded on mismatch.
   - Ledger writes are append-only JSONL with `fsync` + atomic same-directory `rename` for snapshots; crash recovery replays the log.
2. **Transparent Internal Attempts**: Resume/retry rounds record into `job.attempts[]` while the top-level `job.status` stays non-terminal until budgets are exhausted.
3. **TOCTOU-Safe Manifest Early-Exit**: Upon seeing `completed: true` in an agreed `completion_manifest`, the daemon transitions to `VerifyingManifest`, stops the child process tree and awaits full exit, and **re-verifies target file sizes and SHA256 hashes post-exit** before marking `Succeeded`.
4. **Positive-Evidence Zero-Side-Effect Gate (`BackoffR`)**:
   - Verified Tier 1 hard-sandbox `read-only` tasks may retry directly;
   - Writable tasks and Tier 2/3 read-only tasks **never equate truncated/missing stream events with zero writes**. Entry into `BackoffR` requires positive proof: engine rejected before turn start, fail-closed DSH `.zstd` archive verification (§2.3 Engine B, all four steps) with zero tool calls, or complete stream terminator with zero tool calls. Otherwise route explicitly to `RetryB` or `Failed`.
   - **Evidence is recorded, not inferred**: each attempt stores a `side_effect_evidence` object — `{ kind: "rejected_before_turn" | "archive_verified" | "stream_terminated" | "none", tool_call_count, archive_check?: { frames, bytes, checksum_verified, terminator_found }, stream_complete }` — plus `retry_class` and `overload_exhausted_reason`. `BackoffR` admission reads only this object, and the dashboard displays it.
5. **3-State Channel Circuit Breaker (Closed -> Open -> Half-Open)**: Opens after `>= 2` **distinct `job_id`s** (repeated attempts of one job count once) fail with the **same** canonical code (`AUTH` or `QUOTA`, §3.1.1) within a sliding window (default 5 min), freezing queued channel tasks without affecting healthy channels. After cooldown, transitions to `Half-Open` and admits exactly 1 probe job (chosen FIFO from frozen jobs; others stay frozen): probe success → `Closed` with the failure window cleared; probe hard-fails with `AUTH`/`QUOTA` → `Open` with doubled cooldown (capped at 1 h); probe fails for any other reason → stays `Half-Open` and admits the next probe. Manual reset clears the window. **No silent model switching by default**; fallback takeover occurs only when explicitly configured/authorized and is highlighted in outputs and UI.
6. **Hard Stop-Loss**: Never blindly retry any `hard`-class code (§3.1.1), notably step-output/reasoning truncation (`PI_AI_ERROR`) and `AUTH`/`QUOTA`/`INVALID_REQUEST`.

### 4.3 Read-Only Permission Tiers & Anti-Recursion Lock
- **Permissive Execution with Honest Tier Badges**: Engines display `Tier 1 Hard Sandbox` (DSH `headless`, Codex), `Tier 2 Soft Plan-Mode` (v0.2 AGY CLI, Claude Code), or `Tier 3 Prompt-Only` (generic ACP/custom). Under `read-only`, Tier 1/2 enable their strongest native locks; Tier 3 executes with injected read-only prompt guard + visible UI warning badge, and **never qualifies for the unchecked read-only retry fast-path**. An optional `strict_hard_sandbox` toggle is exposed in settings.
- **Physical Anti-Recursion**: Every spawned child receives `SUBAGENT_DEPTH=<current + 1>` and `SUBAGENT_PARENT_JOB=<job_id>`. When `SUBAGENT_DEPTH >= max_nesting_depth` (default `1`), dispatch is physically rejected with `RECURSION_BLOCKED`.
- **Trusted Depth Source**: Depth is **never** read from MCP tool arguments (an LLM could pass `0`). The `sadock mcp` bridge reads `SUBAGENT_DEPTH` / `SUBAGENT_PARENT_JOB` from **its own process environment** at startup and forwards them on an internal bridge→daemon channel. The daemon additionally cross-checks: if `SUBAGENT_PARENT_JOB` names a job it owns, effective depth is `max(env_depth, ledger_depth(parent) + 1)`; a bridge claiming an unknown parent job is treated as depth `max_nesting_depth` (fail closed). Children also receive a per-job capability token and dispatches carrying it are attributed to that parent job, so the check does not depend solely on the child preserving its environment.

---

## 5. Dual-Mode Dashboard GUI & Security Boundaries

### 5.1 Single Frontend, Dual Transport Adapters
One self-contained HTML bundle (`< 1.5 MiB`, zero external CDNs, CSP-compliant `default-src 'none'`, no `localStorage`/`cookie`, no reliance on window `teardown` hooks) built on **React 19 + `shadcn/ui` (`@radix-ui/*`) + Tailwind CSS v4 + `lucide-react`** (see [docs/UI_REDESIGN.md](./UI_REDESIGN.md)) switches transport automatically:
- **AGY `ui://` Sidebar (`aux_pane` with `hideFloatingComposer: true` + `global`)**: Uses `@modelcontextprotocol/ext-apps` `postMessage` to call `app_*` tools via **single-flight incremental polling** (1.5s active / 5s idle, strictly 1 request in flight, merging job deltas by `job_id`) + cursor-paginated `app_job_logs`.
- **Local Web GUI (`http://127.0.0.1:<port>/`)**: Same-origin HTTP API + **SSE live stream** (automatic fallback to single-flight polling on disconnect).

### 5.2 Local Web Security Hardening
1. **No UI Binary-Path Editing (Anti-RCE)**: Visual settings allow read-only inspection of detected engine binaries/versions and triggering safe default re-discovery, but **never accept custom executable paths or launch arguments over HTTP or `app_save_config`**. Custom binary overrides are restricted strictly to local CLI (`sadock config set-bin <engine> <path>`) or environment variables.
2. **Zero Token Leakage to LLM Context or Process Lists**: MCP tool outputs never include auth tokens (only bare `http://127.0.0.1:<port>/`). `sadock ui` never places a long-lived token in a URL: it mints a **single-use, 60-second launch code** and opens `http://127.0.0.1:<port>/#code=<code>`. Because the browser launcher's `argv` is visible to other local processes, the code alone is useless after first use; the frontend strips it via `history.replaceState`, exchanges it once over `POST /auth/exchange` for a memory-held session bearer, and the daemon invalidates the code on use or expiry. Fallback: a one-time terminal code typed into the page.
3. **Memory Bearer + Strict Host/Origin Validation on Every Endpoint (No Loopback Cookies)**: Loopback cookies are avoided because browsers share them across ports on `127.0.0.1`. **All** HTTP endpoints except `GET /` (static shell), `GET /healthz` (returns only `{ ok, version }`), and `POST /auth/exchange` (authenticated instead by a single-use 60-second launch code + exact `Host`/`Origin` validation) require the memory-held `X-Sadock-Token` — this explicitly includes **read** APIs (snapshot, job logs, prompts, `final_answer`, config view), since these carry user code and prompts and any local process can reach loopback. SSE uses short-lived single-use tickets minted by an authenticated request. Every request must present exact `Host: 127.0.0.1:<port>` (DNS-rebinding defense); requests carrying an `Origin` header must match `http://127.0.0.1:<port>` exactly, and `Origin: null` (sandboxed iframes, `file://`, some redirects) is **always rejected**. Responses set `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, a strict CSP, and no CORS headers. The daemon token file (§6.1) is readable only by the current user.
4. **Optimistic Config Locking**: All config writes require monotonic `config_version` to prevent AGY sidebar and browser tabs from silently overwriting each other.

### 5.3 Core Views (`v0.1.x` Powertools-Aligned 4-Tab Architecture)
Full visual & interaction specification lives in [docs/UI_REDESIGN.md](./UI_REDESIGN.md):
- **Overview (`概览`)**: `1040px` centered breathing layout (fluid in narrow `aux_pane`), time-window pill selector, 3 KPI cards with SVG sparkline trends, switchable (`Tasks` / `Tokens` / `Duration`) activity heatmap, Model & Channel health timeline, and active running/waiting job spotlight.
- **Job Events (`任务事件`)**: Pill search & Radix `Select` filter bar, borderless high-density table (responsive card list in narrow `aux_pane`), one-click cancel single/all & manual retry, and a right slide-over `shadcn Sheet` inspector drawer (4 tabs: Output & Diagnosis, Live Logs, Attempt Evidence Trail, Modified Files with native AGY `toggle-aux-pane` preview).
- **Channels & Engines (`通道与引擎`)**: Read-only DSH/Codex binary discovery & sandbox tier cards (`Tier 1/2/3`) with async re-probe, plus real-time channel concurrency utilization & 3-state circuit-breaker matrix with one-click reset.
- **Visual Settings (`设置`)**: Backed by atomic `~/.subagent-dock/config.yaml` with secondary sub-tabs (`General & Appearance`, `Model Allowlist`, `Channels & Breakers`, `Resilience & Daemon`), cross-tab instant search, flat row-based `Switch`/`Select`/`Slider` controls with debounced optimistic-locked auto-save, and persisted `ui` theme + streaming glow (`beam`) palette & live preview.

---

## 6. Cross-Platform Baseline & `sadock setup`

### 6.1 macOS + Windows Engineering Baseline
- **Process Launch**: `cross-spawn` everywhere (Windows `.cmd` prompts routed over `stdin`).
- **Process-Tree Cleanup**: macOS/Linux detached process groups (`kill(-pgid)`, `SIGTERM` → grace → `SIGKILL`). Windows: Node has no built-in Job Object API, so `v0.1` uses a **pure-JS, zero-native-dependency** strategy: spawn children through a tiny bundled PowerShell/`cmd` launcher shim that assigns them to a Job Object with `KILL_ON_JOB_CLOSE` via `Add-Type` P/Invoke, falling back to `taskkill /PID <pid> /T /F` plus fingerprint-verified (`pid` + start time) sweeps when the shim is unavailable (e.g., constrained language mode). An optional prebuilt native addon may be added in `v0.2+` but is never required. The active strategy is surfaced in engine probe metadata and verified by the Windows real-machine smoke gate.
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
- **`v0.1` Release Gates (all must pass in CI on `macos-latest` + `windows-latest`, Node `22.15.0` + `24`)**:
  1. Committed `package-lock.json`; CI uses `npm ci`; `npm test` runs a non-empty `node --test` suite.
  2. zstd conformance corpus (§2.3 Engine B) — every truncation offset must yield `false`.
  3. Codex Sandbox Conformance (two-tier): in offline CI, argument-builder unit tests + Fake-CLI probe downgrade verification; real two-turn Codex read-only sandbox conformance runs in the pre-release real-machine smoke gate (alongside the Windows real-machine smoke gate).
  4. State-machine property tests: random interleavings of cancel / timer expiry / process exit / retry never resurrect a tombstoned job or violate the allowed-transition table.
  5. Schema tests: tool arguments containing depth / parent / mock fields are rejected; `tasks` outside `1–12` rejected.
  6. Web security tests: every non-static endpoint returns `401` without token, `403` on wrong `Host`, mismatched `Origin`, or `Origin: null`.
  7. Packaging: `npm pack` contents match `files`; the installed `sadock` bin runs on Windows (`.cmd` shim), through symlinks, and from paths containing spaces (entry point must not compare `import.meta.url` against a hand-built `file://` string; use `fileURLToPath` + `realpath`, or a dedicated always-executing bin file).
- **`v0.2` (Expansion)**: Introduce `@enderfga/claw-orchestrator` (under §2.3 Engine A guardrails) for optional `codex app-server`, AGY CLI, and additional coding CLIs (Claude Code / OpenCode / Grok), native sidebar shells for Codex desktop and DSH Cordis (reusing the same frontend), and opt-in advanced toolsets.
- **Explicit Non-Goals**: No 89-tool sprawl, no replacing DSH batch execution with ACP, no form-based dispatch workbench in the dashboard, and no mandatory Git repository requirement.

---

## Appendix A: v1.0.2 Change Log & Verification Evidence

v1.0.2 incorporates a four-reviewer heterogeneous cross-review of v1.0.1 plus first-hand verification (2026-12-13). Evidence legend: **[R]** reproduced locally, **[S]** confirmed by reading upstream source, **[D]** design decision.

| # | Section | Change | Evidence |
| :-: | :--- | :--- | :--- |
| 1 | §2.3 Engine B, §4.2 inv. 4 | Replaced `bytesWritten`/EOF-based zstd inspection with frame-structure walker + per-frame decode + checksum + semantic terminator. | **[R]** Node `v24.15.0`: truncation at every tested offset returns 0 bytes with no error; `createZstdDecompress` ends cleanly; checksum-flagged frame missing 2 trailing bytes still returns full payload; multi-frame sync decode returns first frame only. |
| 2 | §2.3 Engine A | Corrected root-export claim (~25 groups + `export *`, not 3). | **[S]** `@enderfga/claw-orchestrator@8.11.0` `dist/src/index.d.ts`. |
| 3 | §2.3 Engine A | `workspaceLock: "off"` removed as a mechanism; `sadock` `write_paths` admission owns parallel-write safety. | **[S]** `WorkspaceLocks` referenced only in `session-manager.js`; low-level session classes never read it. |
| 4 | §2.3 Engine A | `sadock`-owned `codex exec` driver; `--sandbox` before `resume` + `-c sandbox_mode` + `-c approval_policy="never"` every turn; per-version sandbox conformance probe. | **[R]** `codex-cli 0.177.1`: `exec --sandbox X resume` parses, `exec resume --sandbox X` rejected; `-c` marked Deprecated. **[S]** upstream resume path uses only `-c sandbox_mode`; upstream comment documents read-only escalation without `approval_policy="never"` since Codex 0.174. |
| 5 | §2.2 | Two-phase race-free idle shutdown; passive SSE no longer pins daemon. | **[D]** |
| 6 | §2.2 | Crash-restart reconciliation: fingerprint persisted before `Running`, file-backed child logs, adopt-or-`orphan_lost`. | **[D]** |
| 7 | §3.1 | Zod as single schema source; `tasks` 1–12; internal-only depth/mock fields. | **[D]** |
| 8 | §3.1.1 | Canonical error taxonomy aligned with breaker/stop-loss names (`AUTH`, `QUOTA`, `INVALID_REQUEST`, …); retry logic never keys on HTTP status. | **[D]** fixes naming drift vs. `src/shared/errors.ts`. |
| 9 | §4.2 inv. 1 | Ledger contract: atomic `admitBatch`, `casJob(expected_state_version)`, transition table, version-guarded timers. | **[D]** |
| 10 | §4.2 inv. 4 | Recorded `side_effect_evidence` per attempt. | **[D]** |
| 11 | §4.2 inv. 5 | Breaker counts distinct `job_id`s with same code; explicit Half-Open probe rules. | **[D]** |
| 12 | §4.3 | Recursion depth from bridge process env + ledger cross-check; never from tool args. | **[D]** |
| 13 | §5.2 | Token required on read APIs; `Origin: null` rejected; single-use 60 s launch code replaces `#token=` in argv. | **[D]** |
| 14 | §6.1 | Windows Job Object via zero-native-dependency launcher shim with `taskkill` + fingerprint fallback. | **[D]** |
| 15 | §7 | Seven explicit `v0.1` CI release gates (lockfile, zstd corpus, two-tier Codex sandbox verification, state-machine property tests, schema, web security, packaging/bin entry). | **[D]** |
| 16 | §2.3 Engine A, §7 | Deferred `@enderfga/claw-orchestrator` runtime dependency (and optional `codex app-server`) to `v0.2`; `v0.1` ships lean `sadock`-owned `codex exec` + DSH `headless` drivers. | **[D]** |
| 17 | §3.1.1, §4.2 | Mapped `SESSION_BUSY` (`contention`) onto `RetryB` with `retry_class: "contention"` (1x 5 s retry, not charged to Track B quota). | **[D]** |
| 18 | §5.2 | Explicitly listed `POST /auth/exchange` alongside `GET /` and `GET /healthz` as bearer-exempt (authenticated by single-use 60 s launch code + strict `Host`/`Origin`). | **[D]** |

**Code follow-ups required to match v1.0.2** (tracked separately; `src/shared` and `package.json` currently reflect v1.0.1): remove `@enderfga/claw-orchestrator` from `v0.1` `package.json`; rename/add error codes & classes per §3.1.1; add `admitBatch`/`casJob`/`reconcile` to `ILedgerStore`; unify `/healthz` and add `/auth/exchange` in `DAEMON_ROUTES`; add `side_effect_evidence`, `retry_class` (incl. `'contention'`), `overload_exhausted_reason` to attempts and process fingerprint to `JobRecord`; remove `subagent_depth`/`parent_job_id`/`metadata`/`mock` from public request types; introduce Zod schemas; fix `src/cli.ts` entry detection; commit lockfile and a first test; drop or create `skills/` in `package.json#files`.
