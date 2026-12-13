# subagent-dock (`sadock`)

[简体中文](./README.md) | **English**

> **Status**: Early scaffold (`v0.0.1`) — Product & architecture specification finalized in [docs/PRD.md](./docs/PRD.md). Implementation of `v0.1` is underway.

**`subagent-dock`** is an open-source, cross-platform (**macOS + Windows**) multi-engine subagent orchestrator designed for users working across **Antigravity (AGY)**, **OpenAI Codex**, and **DeepSeek Harness (DSH)**.

Instead of exposing dozens of bloated tools or forcing main LLMs to memorize hundreds of lines of prompt rules, `subagent-dock` brings together:

- **6 Orthogonal MCP Tools** (`sadock_list_models`, `sadock_validate`, `sadock_dispatch`, `sadock_wait`, `sadock_detail`, `sadock_dashboard`) — clean context footprint with zero tool bloat, plus optional toolset expansion hooks for future releases.
- **Server-Side Orchestration Brain** — per-channel concurrency limits and sliding-window queues, 3-state circuit breakers (Closed / Open / Half-Open), positive-evidence zero-side-effect `429/503` backoff, stream-idle watchdogs, transparent auto-resume, atomic completion-manifest SHA256 verification (stop-then-reverify against TOCTOU), idempotency ledger, and physical anti-recursion locks (`SUBAGENT_DEPTH`).
- **Dual-Engine Core** — lean, zero-upstream-runtime-dependency **`codex exec`** and **DSH `headless`** cross-platform drivers in `v0.1`, preserving hard `read-only` sandboxing, explicit per-turn sandbox/approval guards, per-job stream-idle patching, and fail-closed multi-frame `zstd` archive verification; `v0.2` adds isolated [`@enderfga/claw-orchestrator`](https://github.com/Enderfga/claw-orchestrator) (MIT) integration for optional `codex app-server`, AGY CLI, and additional coding CLIs.
- **Single Local Daemon + Unified Bilingual Dashboard** — one on-demand local daemon (`127.0.0.1`, memory-held Bearer auth, zero telemetry) shared across AGY, Codex, and DSH so tasks survive host restarts; one self-contained frontend powers both the **Antigravity native `ui://` MCP App sidebar** and a **cross-host local Web GUI** (live monitor + light controls + safe visual settings without editing YAML).
- **Safe Cross-Host Setup (`sadock setup`)** — zero-symlink real file copies, format-preserving config patching with automatic backups, `180s` host tool-timeout alignment, and strict DSH `desktop`-only mounting.

## Requirements

- **Node.js >= 22.15.0** (Node 24 LTS recommended; per-frame `node:zlib` zstd decoding with `sadock`'s fail-closed frame-structure & checksum verifier)
- **macOS** or **Windows**
- At least one supported local agent CLI installed (DeepSeek Harness `dsh` and/or OpenAI `codex`)

## Roadmap

- **`v0.1` (MVP)**: Cross-platform local daemon, DSH `headless` + Codex dual-engine drivers, 6 core MCP tools, full CAS server-side resilience engine, bilingual AGY `ui://` sidebar + local Web GUI (monitor + visual settings), and `sadock setup`.
- **`v0.2` (Ecosystem)**: Isolated `@enderfga/claw-orchestrator` integration for optional `codex app-server`, AGY CLI, and additional coding CLIs (Claude Code / OpenCode / Grok), native sidebar shells for Codex desktop and DSH Cordis, and opt-in advanced toolsets.

See [docs/PRD.md](./docs/PRD.md) for the complete architecture specification, state machine, security boundaries, and MCP tool contracts.

## License & Acknowledgments

Released under the [MIT License](./LICENSE).

Built with respect and gratitude to the open-source ecosystem, including [`@enderfga/claw-orchestrator`](https://github.com/Enderfga/claw-orchestrator) (MIT). See [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md).
