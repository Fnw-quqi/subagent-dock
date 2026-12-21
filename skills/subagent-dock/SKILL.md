---
name: subagent-dock
description: "subagent-dock (sadock) 多引擎子代理双语编排协议：任务分片、写集隔离、N=6 模型确认与无人值守直发。 / Bilingual orchestration protocol for subagent-dock (sadock) across AGY, Codex, and DSH: sharding, write-set isolation, N=6 model confirmation, and autopilot dispatch."
---

# subagent-dock (`sadock`) 子代理编排指南 / Orchestration Guide

并行拆解或异构模型交叉审查时调用以下 6 个正交 MCP 工具（重试、熔断与防递归均由服务端自动保障）：
Use `sadock`'s 6 orthogonal MCP tools whenever splitting work across parallel or heterogeneous subagents (retries, circuit breakers, and anti-recursion run server-side).

## 6 个核心工具 / Core MCP Tools
- `sadock_list_models` — 探测白名单模型、只读等级、配额与渠道熔断状态。 / Probe allowlisted models, read-only tiers, quotas, and channel breaker states.
- `sadock_validate` — 零副作用预检批次参数、互斥写集与幂等状态。 / Dry-run batch schemas, mutually-exclusive `write_paths`, and `idempotency_key` state.
- `sadock_dispatch` — 原子准入并派发 1–12 个子任务（传 `session_id` 续跑）。 / Atomically admit & dispatch 1–12 tasks (`session_id` resumes an existing thread).
- `sadock_wait` — 增量等待运行中任务，或显式传 `cancel: true` 取消。 / Poll running jobs or explicitly terminate via `cancel: true`.
- `sadock_detail` — 按需分页拉取完整日志、轮次链与改文件清单。 / Fetch cursor-paginated full logs, turn chain, `attempts[]`, and modified files on demand.
- `sadock_dashboard` — 打开 AGY `ui://` 侧边栏或获取免令牌本机 Web 看板链接。 / Surface the AGY `ui://` sidebar or token-free local Web GUI link.

## 1. 任务分片、写集隔离与输出预算 / Sharding, Write Isolation & Budgets
- 按模块拆分为 1–12 个独立分片，每个任务提供绝对路径 `cwd` 与唯一 `idempotency_key`。 / Split into 1–12 independent shards with clear ownership, an absolute `cwd`, and a unique `idempotency_key` per task.
- 并行多写任务必须显式声明非空且两两互斥的绝对 `write_paths`（单写任务可省略）；审查/调研使用 `read-only`，复杂批次先调 `sadock_validate`。 / With multiple writers in a batch, each MUST declare a non-empty set of absolute `write_paths` disjoint from all others (a single writer may omit it); use `read-only` for audits/research and run `sadock_validate` before complex batches.
- 约束子代理回复字数预算（精简结论+改动清单），大段日志按需用 `sadock_detail` 分页拉取。 / Cap each subagent's `final_answer` budget (e.g., concise summary + changed file list); pull verbose diffs or logs only via `sadock_detail`.

## 2. 默认派发前模型确认 / Default Pre-Dispatch Model Confirmation
- 先调 `sadock_list_models` 获取可用引擎、配额、只读等级与熔断状态，并向用户汇报分片草案。 / First call `sadock_list_models` to inspect available engines, quotas, read-only tiers, and open circuit breakers; present the draft shard plan to the user.
- 按总工位数 **`N = 6`** 分水岭选型： / Apply the **`N = 6` threshold** (total shard slots `N`):
  - **`N <= 6`**：逐工位单选指定模型。 / Per-slot single-select model assignment.
  - **`N > 6`**：同构分片合并为多选 Round-Robin 组，专职异构工位保持单选。 / Merge homogeneous shards into multi-select Round-Robin model groups; keep specialized heterogeneous slots single-select.
- **AGY** 使用原生交互卡片选型，**Codex / DSH** 使用精简编号文本确认，确认后再调用 `sadock_dispatch`。 / Use native interactive selection cards on **AGY**, or concise numbered text confirmation on **Codex / DSH**; dispatch only after user confirmation.

## 3. 显式无人值守直发模式 / Explicit Autopilot / Unattended Mode
- 仅后台定时触发或用户显式声明“免选型/直接按推荐派发”时跳过首次选型；带 `/goal` 启动时开机首轮仍必弹 1 次总选型卡，拍板后全波次再进入无人值守续跑。 / Skip initial model confirmation ONLY on scheduled background runs or when the user explicitly asks to skip model selection; `/goal` still requires one upfront pipeline model confirmation before running all remaining waves unattended.
- 仍须遵守熔断与写集互斥校验，并按本地已配置的默认路由策略直接调用 `sadock_dispatch`。 / Still probe `sadock_list_models` (or respect circuit breakers), validate write-set isolation, and dispatch directly using the user's configured default routing profiles.
- 完成后汇报 `batch_id`、各分片结果与看板链接；渠道熔断冻结时禁止私自静默换模。 / Report the `batch_id`, per-shard outcomes, and token-free `sadock_dashboard` URL upon completion; never fabricate silent model fallbacks when a channel is frozen.
