---
name: subagent-dock
description: "subagent-dock (sadock) AGY 优先多引擎子代理双语编排协议：路由边界、写集隔离、N=6 选型确认与无人值守直发。 / AGY-first bilingual orchestration protocol for subagent-dock (sadock): native vs. sadock routing, write-set isolation, N=6 confirmation, and autopilot dispatch."
---

# subagent-dock (`sadock`) 子代理编排指南 / Orchestration Guide

仅在需要跨引擎或受管高并发编排时调用以下 6 个正交 MCP 工具（重试、熔断与防递归均由服务端自动保障）：
Use `sadock`'s 6 orthogonal MCP tools for cross-engine or managed concurrent orchestration (retries, circuit breakers, and anti-recursion run server-side).

## 0. 内置子代理与 sadock 路由边界 / Native vs. sadock Routing
- **宿主内置子代理（主线程自主决定，免确认）**：仅需当前宿主已有模型的常规/轻量分片，可直接走宿主内置子代理，不强制走 `sadock`。 / **Host native subagents (autonomous, no card)**: use directly for routine/lightweight shards on models already built into the host.
- **优先 / 必走 `sadock`（走下方确认）**：需调用当前宿主没有的外部引擎/模型（跨引擎调用、异构盲审、跨模型对比）必走 `sadock`；同宿主模型遇超原生槽位并发、易限流长任务、强制互斥多写或需统一看板与断连续航时，亦按需升级走 `sadock`。 / **Prefer / require `sadock` (confirm below)**: required for external engines/models unavailable in the host (cross-engine runs, heterogeneous reviews, comparisons); also escalate for over-slot concurrency, rate-limited long jobs, strict multi-writer isolation, or unified dashboard/resume.
- **混跑底线**：同一批并行可写任务禁止混用内置子代理与 `sadock`（防 `write_paths` 漏检踩写）；宿主内置子代理默认不再递归调用 `sadock`。 / **No-mix guardrail**: never mix native subagents and `sadock` in the same parallel writable batch (prevents unchecked `write_paths` races); native subagents do not recursively call `sadock`.

## 6 个核心工具 / Core MCP Tools
- `sadock_list_models` — 探测白名单模型、只读等级、配额与渠道熔断状态。 / Probe allowlisted models, read-only tiers, quotas, and channel breaker states.
- `sadock_validate` — 零副作用预检批次参数、互斥写集与幂等状态。 / Dry-run batch schemas, mutually-exclusive `write_paths`, and `idempotency_key` state.
- `sadock_dispatch` — 原子准入并派发 1–12 个子任务（传 `session_id` 续跑）。 / Atomically admit & dispatch 1–12 tasks (`session_id` resumes an existing thread).
- `sadock_wait` — 增量等待运行中任务，或显式传 `cancel: true` 取消。 / Poll running jobs or explicitly terminate via `cancel: true`.
- `sadock_detail` — 按需分页拉取完整日志、轮次链与改文件清单。 / Fetch cursor-paginated full logs, turn chain, `attempts[]`, and modified files on demand.
- `sadock_dashboard` — 打开 AGY `ui://` 侧边栏或获取免令牌本机 Web 看板链接。 / Surface the AGY `ui://` sidebar or token-free local Web GUI link.

## 1. 任务分片、写集隔离与输出预算 / Sharding, Write Isolation & Budgets
- 按模块拆分为 1–12 个独立分片，每个任务提供绝对路径 `cwd` 与唯一 `idempotency_key`。 / Split into 1–12 independent shards with clear ownership, an absolute `cwd`, and a unique `idempotency_key` per task.
- 并行多写任务必须显式声明非空且两两互斥的绝对 `write_paths`（单写任务可省略）；审查/调研使用 `read-only`，复杂批次先调 `sadock_validate`。 / Multiple writers MUST declare non-empty mutually-exclusive absolute `write_paths` (single writer optional); use `read-only` for audits/research and preflight complex batches via `sadock_validate`.
- 约束子代理回复字数预算（精简结论+改动清单），大段日志按需用 `sadock_detail` 分页拉取。 / Cap each subagent's `final_answer` budget (concise summary + changed files); pull verbose diffs or logs only via `sadock_detail`.

## 2. 默认派发前模型确认 / Default Pre-Dispatch Model Confirmation
- 先调 `sadock_list_models` 获取可用引擎、配额、只读等级与熔断状态，并向用户汇报分片草案。 / First call `sadock_list_models` to inspect engines, quotas, read-only tiers, and circuit breakers; present the draft shard plan.
- 按总工位数 **`N = 6`** 分水岭选型： / Apply the **`N = 6` threshold** (total shard slots `N`):
  - **`N <= 6`**：逐工位单选指定模型。 / Per-slot single-select model assignment.
  - **`N > 6`**：同构分片合并为多选 Round-Robin 组，专职异构工位保持单选。 / Merge homogeneous shards into multi-select Round-Robin groups; keep specialized heterogeneous slots single-select.
- **AGY** 优先使用原生交互卡片选型（通用 MCP 客户端兼容精简编号文本确认），确认后再调用 `sadock_dispatch`。 / Prefer native interactive selection cards on **AGY** (concise numbered text confirmation on generic MCP clients); dispatch only after user confirmation.

## 3. 显式无人值守直发模式 / Explicit Autopilot / Unattended Mode
- 仅后台定时触发或用户显式声明“免选型/直接按推荐派发”时跳过首次选型；带 `/goal` 启动时开机首轮仍必弹 1 次总选型卡，拍板后全波次再进入无人值守续跑。 / Skip initial model confirmation ONLY on scheduled background runs or when the user explicitly requests it; `/goal` still requires one upfront pipeline confirmation before running remaining waves unattended.
- 仍须遵守熔断与写集互斥校验，按本地默认路由直接调用 `sadock_dispatch`。 / Still respect circuit breakers and write-set isolation, dispatching directly via configured default routing profiles.
- 完成后汇报 `batch_id`、各分片结果与看板链接；渠道熔断冻结时禁止私自静默换模。 / Report `batch_id`, per-shard outcomes, and token-free `sadock_dashboard` URL upon completion; never silently fall back on frozen channels.
