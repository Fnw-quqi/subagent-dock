# `subagent-dock` (`sadock`) 产品需求与架构规范（v1.1.0 · AGY-First）

> **规范版本**：v1.1.0（AGY-First 定位收尖与 `v0.1.1` 契约对齐；早期跨模型复核基线见 [附录 A](#附录-a-v102-跨审加固记录与验证证据)）  
> **包名 / CLI / 协议**：`subagent-dock` / `sadock` / **MIT**  
> **运行基线**：**Node.js >= 22.15.0**（推荐 Node 24 LTS；`node:zlib` 仅作逐帧 zstd 解码器，帧完整性由 `sadock` 自研帧遍历器校验），**macOS + Windows**

---

## 1. 产品定位与核心价值

### 1.1 概述（AGY-First）
`subagent-dock`（`sadock`）是一款面向 **Antigravity (AGY) 优先（AGY-First）** 的开源跨平台跨引擎子代理泊坞与可视化看板。它在 AGY 原生 `ui://` 侧边栏中统一调度下游外部本地编码 CLI（**OpenAI Codex CLI**、**DeepSeek Harness (`dsh`)** 等），同时保留本机 Web GUI（`sadock ui`）作为大屏弹出版与其他标准 MCP 客户端的通用兼容入口。项目通过 **6 个正交 MCP 工具**、**服务端 CAS 容错大脑**与**单前端双态中英可视化看板**，为高并发异构子代理编排提供稳定、抗限流且 100% 本地零遥测的运行中枢。

### 1.2 核心差异化对比
| 维度 | 单引擎子代理 MCP | 重型多 CLI 聚合运行时 | `subagent-dock`（AGY-First） |
| :--- | :--- | :--- | :--- |
| **定位与路由** | 绑定单一引擎 | 试图包办一切，与宿主原生子代理重叠 | **AGY-First 跨引擎泊坞**：与宿主内置子代理清晰分工，专攻外部引擎调度与高并发容错 |
| **工具表面积** | 单引擎受限 | 数十个重叠工具，严重挤占上下文 | **`v0.1` 极简 6 个正交 MCP 工具**，保留按需扩展挂点 |
| **编排与容错** | 依赖主模型背诵百行提示词手动轮询 | 缺少渠道并发窗、零副作用退避与完工早退 | **服务端单 Actor CAS 状态机** + 极薄 `SKILL.md`（~39 行） |
| **可观测性** | 黑盒等待 | 仅外部浏览器控制台 | **单前端双态**：AGY 原生 `ui://` 侧边栏 + 本机大屏 Web GUI |
| **配置与模型发现** | 手改脚本 / 硬编码路径 | 手改配置与环境变量 | **零配置自动发现二进制与 Codex `model_catalog_json`** + 内置可视化设置 |
| **双发动机保真** | 常仅支持 POSIX | 通用 ACP 桥接常丢失 `read-only` 硬沙箱 | **零上游依赖自研 `codex exec` + DSH `headless` 双驱动**（`v0.2.0` 引入 `claw-orchestrator` 多 CLI 扩展） |
| **跨平台接入** | 单宿主手工配置 | 多宿主手工改配置易出错 | **macOS + Windows** + AGY 保格式无软链接一键接入 + 通用 `mcp_config.json` |

### 1.3 国际化、隐私与分发基线
- **默认双语（`v0.1`）**：看板一键切换简体中文 / English；`README.md` 为简体中文主档并同步维护英文副档 `README.en.md`；`SKILL.md` 采用中文在前的双语紧凑格式；仓内工程文档优先采用中文。
- **100% 本地、零遥测**：所有配置、锁、账本与备份严格收纳于 `~/.subagent-dock/`（或 `SADOCK_HOME`），绝不硬编码个人终端、私有中转名或本机绝对路径。
- **分发策略**：未正式发布 npm 包前，统一以源码克隆构建安装为主；npm 包待 `v0.2.0` 瘦身稳定后评估发布。

---

## 2. 系统架构

### 2.1 本机单守护大脑 + 轻量 Stdio 桥接 + 下游双发动机内核

```mermaid
flowchart TD
    subgraph Hosts["宿主客户端 (AGY-First + 通用 MCP 客户端兼容)"]
        AGY["Antigravity 主宿主 (独立插件 + 原生 ui:// 侧边栏)"]
        MCP["其他标准 MCP 客户端 (通用 mcp_config.json + 本机 Web GUI)"]
        DEP["Codex / DSH 自动安装器 (Deprecated，计划 v0.2.0 移除)"]
    end

    subgraph Bridges["轻量 Stdio MCP 桥接层 (绝对路径 node + cli.js)"]
        B1["sadock mcp --host=agy"]
        B2["sadock mcp --host=legacy (或 codex/dsh)"]
    end

    subgraph Daemon["本机单守护大脑 sadock-daemon (127.0.0.1 + 内存 Bearer 鉴权)"]
        API["6 个核心 MCP 工具 + 7 个 App-Only 私有工具"]
        FSM["单 Actor CAS 原子状态机与容错大脑"]
        CFG["乐观版本锁配置库 (~/.subagent-dock/config.yaml)"]
        LEDGER["幂等与运行账本 (~/.subagent-dock/ledger/)"]
        UI["单文件双语前端 -> AGY ui:// 单飞轮询 & Web SSE"]
    end

    subgraph Engines["跨平台下游双发动机内核 (macOS + Windows)"]
        E1["Engine A: 自研跨平台 codex exec 驱动 (model_catalog_json 自动发现 / 严格续跑 / 双轮沙箱体检；v0.2.0 多 CLI 扩展)"]
        E2["Engine B: 自研跨平台 DSH headless 驱动 (硬沙箱 / 隔离空闲补丁 / Fail-Closed 多帧 zstd XXH64 核验)"]
    end

    AGY --> B1
    MCP --> B2
    DEP -.-> B2
    B1 --> API
    B2 --> API
    API --> FSM
    FSM --> CFG
    FSM --> LEDGER
    API --> UI
    FSM --> E1
    FSM --> E2
```

### 2.2 单守护大脑生命周期与隔离
- **按需拉起与跨宿主续航**：任一客户端拉起 `sadock mcp` 或 `sadock ui` 时，通过跨平台排他锁文件与健康检查端点探测守护进程；不存在则后台启动 `sadock-daemon`，否则直接复用。默认优先绑定 `127.0.0.1:47621`（冲突时自动回退临时回环端口 `127.0.0.1:0` 并持久化到 `daemon.json`）。所有客户端共享全局并发池、渠道熔断状态、运行账本与本机 Web GUI 地址；宿主重连或重启不会中断运行中的子代理。
- **无竞态两阶段空闲自停**：空闲计时器（默认 30 分钟）在单状态 Actor 内评估。*保活条件*仅包括：存在非终态任务、存在活跃 MCP 桥接连接、或窗口期内有已鉴权 HTTP 请求。**被动挂着的浏览器 SSE 页面绝不保活守护进程**（停机前推送 `daemon_stopping` 事件并提示离线横幅）。停机分两阶段：（1）Actor 进入 `draining`、关闭监听并对新请求返回 `DAEMON_UNAVAILABLE`；（2）复核保活计数，若排水期间出现新活动则中止停机并重开监听。桥接端遇 `DAEMON_UNAVAILABLE` 或连接拒绝时通过锁文件重启守护进程并重试一次。
- **严格状态隔离**：全部运行态与备份均位于 `~/.subagent-dock/`（可由 `SADOCK_HOME` 覆盖），绝不污染 `~/.openclaw` 或宿主私有目录。
- **跨平台孤儿回收与崩溃接管**：通过 `(pid, processStartTime, bootId)` 进程指纹跟踪存活子进程而非 POSIX `/bin/ps` 扫描；每次尝试进入 `Running` 前将指纹持久化进账本，并将子进程 `stdout`/`stderr` 落盘至 `ledger/`。重启时逐条对账非终态任务：指纹存活且匹配则**接管**（重连日志尾读并保留槽位计数）；已退出或失配则记为 `orphan_lost` 并交由常规门禁处理（§4.2 不变量 4），可写任务无正向零副作用证据绝不自动重试。

### 2.3 双发动机集成与探测规则
1. **Engine A — 自研跨平台 `codex exec` 驱动（`v0.1.x`）与 `v0.2.0` `@enderfga/claw-orchestrator` 护栏**：
   - **`v0.1.x` 零上游运行时依赖**：上游 `@enderfga/claw-orchestrator` 的 `PersistentCodexSession` 仅用 `-c sandbox_mode="..."`（已在 `codex-cli 0.177.1` 标记 Deprecated）重申续跑沙箱，且底层 Session 类不使用 `WorkspaceLocks`。为保持最小供应链表面积并牢牢掌控 Tier 1 只读保障，`v0.1.x` 不将其列为运行时依赖，由自研轻量 `codex exec` 驱动负责参数构造与 JSONL 事件流读取；并行多写安全统一由 `sadock` 自有 `write_paths` 互斥准入兜底（不依赖 Git 仓库）。
   - **Codex 自定义模型目录（`model_catalog_json`）自动发现（`v0.1.1`）**：自动读取 `~/.codex/config.toml` 中配置的 `model_catalog_json`，解析用户自定义模型列表与各模型的**真实思考强度上限**（`max_effort`），合并暴露给 `sadock_list_models` 与看板设置页。
   - **Codex 严格续跑、沙箱与审批约束**：经 `codex-cli 0.177.1` 实测，`codex exec --sandbox <mode> resume <id>` 可解析而将 `--sandbox` 放在 `resume` 之后会被拒绝。因此每轮调用必须：（1）将 `--sandbox <mode>` 置于 `resume` 子命令之前；（2）在 CLI 仍接受期间同步重申 `-c sandbox_mode="<mode>"`；（3）显式重申 `-c approval_policy="never"`（防 Codex `0.174+` 继承审批策略导致只读会话提权写盘）。续跑返回线程 ID 必须严格等于 `requested_session_id`，否则 Fail-Closed 返回 `NOT_ADOPTABLE`。Windows `.cmd` 垫片下 Prompt 一律通过 `stdin` 投喂。
   - **逐版本双轮沙箱一致性体检与 `v0.1.1` 探针增强**：可解析不代表真生效。首次发现每个 Codex 版本时，在临时目录执行双轮探测（首轮 `read-only` + 次轮 `resume`，均要求创建文件）；若生成任意文件，该版本自动降级为 `Tier 3`（禁用免检重试快车道并点亮告警徽章）。`v0.1.1` 起，`sadock config probe --verify-sandbox [--codex-model=<slug>]` 默认以**低思考强度 `low`** 运行沙箱探针，并支持在配置中持久化 `codex.probe_model`（规避上游默认模型满载导致探针超时），同时在 `engine-probes.json` 持久化缓存并在看板展示认证状态与**一键复检**入口。
   - **Windows 云同步目录避坑**：Windows 下 Codex 只读沙箱访问云同步目录（cloud-synced folders）可能因文件过滤驱动触发 `Access denied`；文档与排障指引明确建议在本地非同步磁盘目录执行只读任务。
   - **`v0.2.0` `@enderfga/claw-orchestrator` 四大隔离护栏（MIT，不硬分叉）**：引入可选 `codex app-server` 及 AGY CLI / Claude Code / OpenCode / Grok 等外部 CLI 时，必须严格遵守（已核对 `v8.11.0` 源码）：（a）**绝不实例化 `SessionManager`**（其硬编码 `~/.openclaw/session-pids.json` 且强制开启孤儿清扫与 `maxConcurrentSessions = 5`）；（b）**仅导入包根导出符号**（禁止深层导入非根导出符号）；（c）**绝不依赖上游 `workspaceLock`**，坚持 `sadock` 自有 `write_paths` 互斥准入；（d）**包装 `PersistentCodexAppServerSession` 并强制校验 `thread.id === requested_session_id`**（防 `thread/resume` 失败时静默回退 `thread/start`）。
   - **显式二进制发现优先级**：`DSH_BIN` / `CODEX_BIN` 环境变量 → `sadock config set-bin` 本地配置 → `PATH` → 平台默认安装目录（macOS `/Applications/...` 与 Windows `%LOCALAPPDATA%` / `%PROGRAMFILES%` / `%APPDATA%\npm`）。
2. **Engine B — 自研跨平台 DSH `headless` 驱动**：
   - 调用 `dsh --profile headless --json --permission-mode <mode> --approval-policy never`，配合逐任务隔离的空闲超时 `--patch` 文件。
   - **Fail-Closed 多帧 `.zstd` 归档核验**：Node.js `v24.15.0` 实测确认 `zlib.zstdDecompressSync()` 仅解多帧首帧且对截断输入与缺失校验和静默容忍，`createZstdDecompress()` 亦对截断静默触发 `end`。因此 `sadock` 执行四步 Fail-Closed 核验：
     1. **不解压先遍历完整帧结构**：校验魔数（`0xFD2FB528` 及可跳过帧 `0x184D2A50–5F`）、帧头描述符、全部 3 字节块头直至 `Last_Block = 1` 及可选 4 字节校验和，逐字节核对总长等于文件大小；任何截断、保留块或尾随垃圾字节均判 `false`。
     2. **按有界子切片逐帧流式解码**：校验 `Frame_Content_Size` 与纯 TS 实现的 **XXH64 低 32 位校验和**（零原生依赖、不把 64 MiB 负载整块缓存进堆）。
     3. **校验语义终结事件**：解码后的 JSONL 必须包含 DSH 语义终结事件且工具调用数为 `0`。
     4. **仅在子进程树彻底退出后扫描**，防止边写边读竞态。
     完整单/多帧全偏移截断测试集为 `v0.1` 必过发版门禁。

---

## 3. MCP 工具契约与极薄 `SKILL.md`

### 3.1 六大正交核心 MCP 工具（`v0.1`）
- **协议合规**：显式 `initialize` 版本协商；完整 `inputSchema` + `outputSchema`；双轨 `content` + `structuredContent`（严格 `< 128 KiB`）；支持 `_meta.progressToken` 增量进度通知。
- **Zod 单一真源**：全部 MCP 工具、App-Only 私有工具与守护 HTTP 接口统一由 `src/shared/schemas/` 中的 Zod Schema 推导类型与 JSON Schema。强制批次约束：`tasks` 长度 `1–12`、批次内 `idempotency_key` 唯一、`cwd` 为绝对路径、并行多写任务的 `write_paths` 为绝对路径且大小写感知前缀两两互斥。
- **公私字段边界**：公开 MCP Schema 仅暴露用户意图字段，严禁接受嵌套深度、父任务 ID、宿主类型或 `mock`/`metadata` 测试字段（生产构建直接拒绝）。
- **取消语义**：`notifications/cancelled` 不回帧且**仅中止当前 RPC 等待**，绝不误杀后台运行中的子代理；真正终止子进程树必须显式调用 `sadock_wait(cancel: true)` 或在看板点击取消。

| # | 工具名 | 核心职责 | 关键输入 | 输出契约 |
| :-: | :--- | :--- | :--- | :--- |
| 1 | `sadock_list_models` | 跨引擎模型、配额、只读等级与熔断探测 | `force_refresh?`, `include_disabled?` | 白名单与自动发现模型（含 Codex `model_catalog_json` 的 `engine`、`channel`、`max_effort`、`readonly_tier`、`quota`、`breaker_state`）+ 精简未启用摘要 |
| 2 | `sadock_validate` | 零副作用批次参数、互斥写集与幂等预检 | `tasks[]` | 逐任务校验结论、默认解析值与告警（不拉起子进程） |
| 3 | `sadock_dispatch` | 原子准入并派发 1–12 个异构子代理（`session_id` 续跑） | `tasks[]`（必填唯一 `idempotency_key`，可选 `auto_resume?`、`completion_manifest?`）、批次 `wait_timeout_sec?`、`auto_resume?`、`fallback_policy?` | 按宿主超时上限增量等待；返回 `batch_id`、状态、`attempts[]` 计数与**免 Token** 的 `dashboard_url`；重复键确定性返回原批次 |
| 4 | `sadock_wait` | 增量等待运行中任务或非阻塞显式取消 | `job_ids[]`, `wait_timeout_sec?`, `cancel?` | 最新逐任务状态、`all_terminal`、`all_succeeded`、错误/尝试元数据与精简 `final_answer` |
| 5 | `sadock_detail` | 按需游标分页拉取完整输出、轮次链与改文件清单 | `job_id` 或 `session_id`, `sections?`, `cursor?` | 游标分页返回，保护主对话上下文窗口 |
| 6 | `sadock_dashboard` | 声明 `_meta.ui.resourceUri` 与 AGY `aux_pane`（`hideFloatingComposer: true`）/ `global` 入口 | `{}` 或 `batch_id?` | 初始载荷 `< 32 KiB`，**严禁在工具输出中嵌入鉴权 Token** |

- **宿主自适应等待钳制**：`wait_timeout_sec` 上限随 `--host` 自适应（`agy` 等 `180s` 超时宿主钳制为 `150s`；`legacy` 60s 客户端安全回退为 `45s`）。
- **未来工具组**：内部按工具组划分，`v0.1` 仅启用 `@core`，`v0.2+` 支持按配置开启进阶工具组。

### 3.1.1 规范错误码分类（Canonical Error Taxonomy）
守护进程将全部引擎原生报错归一化为唯一规范错误码（原生码保留在 `details.engine_code`）。熔断、止损与重试**仅匹配 `code` + `class`，绝不按 HTTP 状态码分支**（例如 `QUOTA` 与 `RATE_LIMIT` 均为 HTTP 429 但重试语义完全相反）。

| 分类 `class` | 规范错误码 `code` | 重试语义 |
| :--- | :--- | :--- |
| `hard`（硬止损） | `AUTH`, `QUOTA`, `INVALID_REQUEST`, `PI_AI_ERROR`, `CWD_MISMATCH`, `IMAGE_OFFLOAD_REQUIRED`, `NOT_ADOPTABLE`, `RECURSION_BLOCKED`, `ENGINE_UNAVAILABLE` | 绝不自动重试；`AUTH` / `QUOTA` 计入渠道熔断器 |
| `throttle`（限流/过载） | `RATE_LIMIT`, `OVERLOAD` | 具备正向零副作用证据时进 `BackoffR`，否则走 `RetryB`；设置 `overload_exhausted_reason` 后不再重试 |
| `transient`（瞬态故障） | `JOB_TIMEOUT`, `TRANSPORT`, `EMPTY_RESPONSE`, `SERVER`, `ORPHAN_LOST` | 有进展（`progress_made`）进 `AutoResumeA`，否则进 `RetryB`（需可续跑会话） |
| `contention`（会话争用） | `SESSION_BUSY` | 复用 `RetryB` 并标记 `retry_class: "contention"`（5 秒后免费重试 1 次，不扣减 B 轨配额），再败则 `Failed` |
| `admission`（接口准入，非任务态） | `INVALID_ARGUMENT`, `IDEMPOTENCY_CONFLICT`, `WRITE_SET_CONFLICT`, `CONFIG_VERSION_CONFLICT`, `FORBIDDEN_UI_BINARY_EDIT`, `UNAUTHORIZED`, `ORIGIN_REJECTED`, `NOT_FOUND`, `CHANNEL_BREAKER_OPEN`, `DAEMON_UNAVAILABLE` | 同步返回；所有冲突类错误映射为 HTTP 409 |
| `terminal`（终态） | `CANCELLED`, `INTERNAL_ERROR` | 不重试 |

### 3.2 App-Only 私有工具（`visibility: ["app"]`，对主模型隐藏）
- `app_snapshot(since_version?)`：单飞增量快照（槽位、任务、通道健康、Token 统计、引擎沙箱缓存状态）。
- `app_job_logs(job_id, cursor?, limit_bytes?)`：游标分页实时日志、轮次链与改动摘要。
- `app_job_action(action, target_id)`：取消单个/全部任务、手动重试/续跑或重置渠道熔断器。
- `app_get_config` / `app_save_config(config_version, patch)`：乐观版本锁读写安全配置项（含 `codex.probe_model`，**绝不允许修改可执行二进制路径**）。
- `app_probe_engines()`：异步引擎探测与沙箱认证一键复检（与 12 槽位任务池解耦）。

### 3.3 极薄 `SKILL.md` 提示词层（≤ 44 行，留 1 行给版本戳）
1. **第 0 节 · 内置子代理与 `sadock` 路由边界（`v0.1.1` 新增）**：
   - 宿主内置子代理（主线程自主决定，免确认）：仅需当前宿主已有模型的常规/轻量分片直接走内置子代理；
   - 优先 / 必走 `sadock`（走确认流程）：外部引擎/模型必走 `sadock`；同宿主超原生槽位并发、易限流长任务、多写互斥或需统一看板续航时按需升级；
   - 混跑底线：同批并行可写任务禁止混用内置子代理与 `sadock`；内置子代理默认不再递归调用 `sadock`。
2. **第 1 节 · 分片、写集隔离与输出预算**：1–12 分片、绝对 `cwd`、唯一 `idempotency_key`、多写两两互斥 `write_paths`、精简结论预算。
3. **第 2 节 · 默认派发前模型确认**：探测 `sadock_list_models`，按 `N = 6` 分水岭选型（`N <= 6` 逐工位单选；`N > 6` 同构多选 Round-Robin）；AGY 优先使用原生交互卡片，通用 MCP 客户端兼容编号文本确认。
4. **第 3 节 · 显式无人值守直发模式**：仅后台定时或用户显式授权跳过首次选型；`/goal` 首轮仍必弹 1 次总选型卡。

---

## 4. 服务端容错大脑与 CAS 原子状态机

### 4.1 双层并发控制
- 全局并发槽位上限（默认 `12`，可配置）+ 渠道/模型通配符并发上限（如脆弱渠道 `max_concurrent: 2`）。
- 排队任务在守护进程内 1:1 滑窗回填，绝不阻塞健康渠道，也不消耗主模型对话轮次。

### 4.2 完整 CAS 原子状态机

```mermaid
stateDiagram-v2
    [*] --> Queued: 原子准入 + idempotency_key 账本
    Queued --> Running: 获取全局与渠道槽位
    Queued --> FrozenByBreaker: 渠道熔断打开
    Queued --> Cancelled: 不可逆取消墓碑

    Running --> BackoffR: 429/503 + 正向零副作用证据
    Running --> AutoResumeA: 超时/瞬态错误且有进展（未达上限）
    Running --> RetryB: 瞬态错误（无进展且未达上限）或 SESSION_BUSY（1x 5s 争用重试）
    Running --> VerifyingManifest: 清单 completed=true -> 先停进程再复核 SHA256
    Running --> Succeeded: 正常完工
    Running --> Failed: 硬错误 / 单步截断 / 预算耗尽 / 门禁为假且不可续跑
    Running --> Cancelled: 不可逆取消墓碑

    VerifyingManifest --> Succeeded: 进程已退出且目标文件哈希 100% 吻合
    VerifyingManifest --> AutoResumeA: 哈希失配且剩余续跑配额
    VerifyingManifest --> Failed: 哈希失配且无续跑配额
    VerifyingManifest --> Cancelled: 不可逆取消墓碑

    BackoffR --> Queued: 退避到期（总预算 <= 180s）
    BackoffR --> Cancelled: 不可逆取消墓碑

    AutoResumeA --> Queued: 追加 attempts[]，顶层保持非终态，沿原 session_id 续跑
    AutoResumeA --> Cancelled: 不可逆取消墓碑

    RetryB --> Queued: 冷却结束，追加 attempts[]，沿原 session_id 重试（争用不扣 B 轨）
    RetryB --> Cancelled: 不可逆取消墓碑

    FrozenByBreaker --> Queued: 互斥仲裁（手动重置 或 显式授权备选接管）
    FrozenByBreaker --> Failed: 默认绝不静默换模 -> 汇报冻结
    FrozenByBreaker --> Cancelled: 不可逆取消墓碑

    Failed --> Queued: 看板手动重试/续跑（新尝试版本）
```

核心不变量：
1. **单 Actor CAS 与不可逆取消墓碑**：所有任务变更串行经单 Actor + 单调递增 `state_version` 执行。`admitBatch` 以全有或全无事务完成幂等查找与创建；`casJob(job_id, expected_state_version, transition)` 校验版本与合法转移表；所有定时器/回调携带装弹时的 `state_version`，失配即丢弃；取消置位 `cancel_tombstone = true` 后禁止任何复活转移。账本采用追加写 JSONL + `fsync` 与同目录原子 `rename`。
2. **内部尝试透明化**：续跑/重试轮次记入 `job.attempts[]`，预算未耗尽前顶层状态保持非终态。
3. **防 TOCTOU 完工清单早退**：检测到 `completion_manifest` 为 `completed: true` 后先转入 `VerifyingManifest`，终止子进程树并等待完全退出，再二次复核目标文件大小与 SHA256 摘要。
4. **正向证据零副作用门禁（`BackoffR`）**：仅经验证的 Tier 1 硬沙箱只读任务可直接退避；可写任务与 Tier 2/3 任务绝不将流截断等同于零写入，必须具备已落盘的 `side_effect_evidence`（`rejected_before_turn`、`archive_verified` 或零工具调用 `stream_terminated`）方可进入 `BackoffR`。
5. **渠道级三态熔断器（`Closed` → `Open` → `Half-Open`）**：滑动窗口（默认 5 分钟）内 `>= 2` 个**不同 `job_id`** 因相同 `AUTH`/`QUOTA` 失败即打开熔断并冻结同渠道排队任务；冷却后进入 `Half-Open` 仅放行 1 个 FIFO 探测任务（成功则闭合，再因 `AUTH`/`QUOTA` 失败则翻倍冷却至封顶 1 小时）。默认绝不静默换模。
6. **硬止损**：绝不盲目重试任何 `hard` 类错误（尤其是 `PI_AI_ERROR` 截断、`AUTH`、`QUOTA`、`INVALID_REQUEST`）。

### 4.3 诚实只读分级与物理防递归锁
- **诚实分级徽章**：按引擎真实能力标注 `Tier 1 Hard Sandbox`（DSH `headless`、已通过双轮体检的 Codex）、`Tier 2 Soft Plan-Mode`（`v0.2.0` AGY CLI / Claude Code）、`Tier 3 Prompt-Only`（通用 ACP / 沙箱体检未通过版本）。`Tier 3` 永不走免检重试快车道，并支持 `strict_hard_sandbox` 开关严格拦截。
- **物理防递归**：子进程注入 `SUBAGENT_DEPTH=<current+1>`、`SUBAGENT_PARENT_JOB` 与逐任务能力令牌 `SUBAGENT_CAP_TOKEN`。深度绝不信任 MCP 工具参数，由 `sadock mcp` 桥接进程采集自身环境变量并与守护进程账本交叉核验；达到 `max_nesting_depth`（默认 `1`）时物理返回 `RECURSION_BLOCKED`。

---

## 5. 双态可视化看板与安全边界

### 5.1 单前端、双传输适配器
一套基于 **React 19 + `shadcn/ui`（`@radix-ui/*`）+ Tailwind CSS v4 + `lucide-react`** 的单文件 HTML 包（`< 1.5 MiB`、零外部 CDN、严格 CSP `default-src 'none'`、禁用 `localStorage` 与 Cookie，详见 [docs/UI_REDESIGN.md](./UI_REDESIGN.md)）自动切换传输层：
- **AGY `ui://` 侧边栏（`aux_pane` + `global`，主力形态）**：经 `@modelcontextprotocol/ext-apps` `postMessage` 调用 `app_*` 私有工具，执行严格单飞增量轮询（活跃 `1.5s` / 空闲 `5s`）与游标分页日志流。
- **本机大屏 Web GUI（`http://127.0.0.1:<port>/`，弹出版与通用 MCP 兼容形态）**：同源 HTTP API + **SSE 实时事件流**（断线自动降级至单飞轮询）。

### 5.2 本机回环纵深安全防线
1. **严禁 UI 编辑二进制路径（防本机 RCE）**：可视化设置仅允许查看探测结果、配置 `codex.probe_model` 与触发默认安全重扫/沙箱复检，任何经 HTTP 或 `app_save_config` 修改可执行路径或启动参数的请求均以 `FORBIDDEN_UI_BINARY_EDIT`（HTTP 403）硬拦截。
2. **零 Token 泄露至 LLM 上下文或进程命令行**：MCP 输出仅含裸 `http://127.0.0.1:<port>/`；`sadock ui` 仅签发 **60 秒一次性启动码**（`#code=...`），前端立即通过 `history.replaceState` 擦除 URL Hash 并经 `POST /auth/exchange` 兑换内存态 `X-Sadock-Token`（用后即焚）。
3. **读写全端点鉴权 + 严格 `Host`/`Origin` 校验（零回环 Cookie）**：除 `GET /`、`GET /healthz` 与 `POST /auth/exchange` 外，全部读写 API 均强制校验 `X-Sadock-Token`（SSE 使用短期单次票据）；精确校验 `Host: 127.0.0.1:<port>` 与同源 `Origin`（显式拒绝 `Origin: null`）；所有响应附带 `Cache-Control: no-store`、`X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer`、严格 CSP 且无 CORS 头。
4. **乐观配置锁**：所有配置写入携带单调 `config_version`，防止多端并发静默覆盖。

### 5.3 四栏核心视图
- **概览（Overview）**：宽屏 `1040px` 居中留白版心（窄侧栏自动切换紧凑流式布局）、时间窗与引擎筛选、KPI 卡片与趋势线、活跃热力图、通道健康时间线及运行中焦点区。
- **任务事件（Jobs）**：多维胶囊筛选、高密度数据表、一键取消单个/全部与手动重试；右侧滑出详情抽屉（输出诊断、实时日志、对话轮次、重试证据链与变更文件）。
- **通道与引擎（Channels & Engines）**：DSH/Codex 只读二进制探测、沙箱等级（`Tier 1/2/3`）与 **Codex 沙箱认证缓存状态卡片**（支持一键复检），以及通道并发与三态熔断矩阵。
- **设置（Settings）**：由 `~/.subagent-dock/config.yaml` 乐观锁支撑的可视化设置页（常规与外观、模型白名单、通道与熔断规则、`codex.probe_model`、容错与守护参数）。

---

## 6. 跨平台工程基线与接入策略

### 6.1 macOS + Windows 工程基线
- **进程拉起**：全引擎统一 `cross-spawn`（Windows `.cmd` 垫片下 Prompt 走 `stdin`）；打开浏览器使用无 Shell 的 `execFile`。
- **进程树清理**：macOS/Linux 使用独立进程组（`kill(-pgid)`，`SIGTERM` → 宽限 → `SIGKILL`）；Windows 使用零原生编译依赖的内置 Job Object（`KILL_ON_JOB_CLOSE`）垫片，受限环境下自动降级至 `taskkill /PID <pid> /T /F` + 指纹清扫。
- **锁与密钥权限**：`O_CREAT | O_EXCL` 排他锁 + 同目录原子 `rename`；密钥与备份清单在 macOS/Linux 设 `0600`，在 Windows 通过 `icacls` 设为当前用户 SID 独占 ACL。

### 6.2 宿主接入策略（AGY-First + 弃用说明）
1. **绝对可执行路径**：写入解析后的绝对 `node` + 绝对 `cli.js` 路径，规避空 GUI `PATH` 与 Windows `.cmd` 垫片问题。
2. **Antigravity 主宿主（`sadock setup --host=agy`）**：在 `~/.gemini/config/plugins/subagent-dock/` 生成独立插件包（零软链接真实文件复制、`0600` 备份快照、失败事务回滚、`--dry-run` 与 `--sync`），绝不改动 AGY 全局内部文件。
3. **其他标准 MCP 客户端**：直接通过标准 `mcp_config.json` 接入 `sadock mcp --host=legacy`（文档示例统一使用虚构占位路径 `/Users/example/...` 与 `C:\Users\example\...`），配合 `sadock ui` 打开本机 Web 看板。
4. **Deprecated 宿主自动安装器（计划于 `v0.2.0` 移除）**：`--host=codex`、`--host=dsh` 自动配置安装器及 `dsh-plugin-subagent-dock` 伴随插件自 `v0.1.1` 起标记为 Deprecated，仅保留平滑卸载与过渡兼容，计划于 `v0.2.0` 正式移除（Codex CLI 与 DSH CLI 下游执行引擎继续一等维护）。

---

## 7. 发版路线图、发版门禁与明确非目标

- **`v0.1.0`（已发布基线）**：macOS + Windows 单守护大脑、自研 `codex exec` + DSH `headless` 双驱动、6 大核心工具、CAS 容错大脑、AGY `ui://` 侧边栏 + 本机 Web GUI、保格式安全接入与实机冒烟验证。
- **`v0.1.1`（当前 AGY-First 迭代）**：
  - 定位收尖为 **AGY-First**，补充内置子代理与 `sadock` 路由边界，标注 `--host=codex` / `--host=dsh` 自动安装器及 `dsh-plugin-subagent-dock` 为 Deprecated（计划 `v0.2.0` 移除）；
  - 新增 Codex `config.toml` `model_catalog_json` 自定义模型目录自动发现与真实思考强度上限识别；
  - 增强 `sadock config probe --verify-sandbox [--codex-model=<slug>]`（默认 `low` 强度、支持持久化 `codex.probe_model`）及看板沙箱认证缓存状态展示与一键复检；
  - 补充通用 `mcp_config.json` 配置示例与 Windows 云同步目录只读沙箱避坑指引。
- **`v0.1.x` CI 发版门禁（`macos-latest` + `windows-latest`，Node `22.15.0` + `24` 全绿）**：
  1. 提交 `package-lock.json`、CI 使用 `npm ci`、`npm test` 执行完整 `node --test` 测试套件且零 `@enderfga/claw-orchestrator` 运行时依赖。
  2. `.zstd` 多帧全偏移截断测试集全部返回 `false`。
  3. Codex 双层沙箱校验（CI 跑参数构造与 Fake-CLI 降级测试；发版前实机跑双轮只读沙箱冒烟）。
  4. 状态机属性测试：随机交错取消/超时/退出/重试绝不复活墓碑任务或越界转移。
  5. Schema 测试：拒绝含嵌套深度/父任务/`mock` 字段的公开请求及超出 `1–12` 的批次大小。
  6. Web 安全测试：非静态豁免端点缺 Token 返 `401`，错 `Host` / 错 `Origin` / `Origin: null` 返 `403`。
  7. 打包与入口校验：`npm pack` 清单排除 `src/` 与 `test/`；`sadock` 入口兼容 Windows `.cmd`、软链接与含空格路径；`SKILL.md` 满足 25–45 行紧凑契约与精确 6 工具名校验；隐私卫兵零命中。
- **`v0.2.0`（瘦身稳定与多 CLI 生态扩展）**：
  - 移除已弃用的 `--host=codex` / `--host=dsh` 自动安装器与 `dsh-plugin-subagent-dock`，瘦身稳定后评估发布 npm 包；
  - 按 §2.3 四大隔离护栏引入 `@enderfga/claw-orchestrator`（MIT），扩展可选 `codex app-server`、AGY CLI 与 Claude Code / OpenCode / Grok 等下游编码 CLI，并支持按配置开启进阶工具组。
- **明确非目标（Non-Goals）**：不做数十个重叠工具膨胀；不以 ACP 替代 DSH 批量 `headless` 执行；不在看板内做表单式派发工作台；不承诺“Codex 桌面原生侧边栏”；不强制要求目标工作区为 Git 仓库。

---

## 附录 A：v1.0.2 跨审加固记录与验证证据

v1.0.2 汇总了四位异构模型评审意见与本地实测证据（2026-12-13）。证据图例：**[R]** 本地复现，**[S]** 阅读上游源码确认，**[D]** 架构设计决策。

| # | 章节 | 关键加固变更 | 证据 |
| :-: | :--- | :--- | :--- |
| 1 | §2.3 Engine B, §4.2 | 以帧结构遍历 + 逐帧解码 + XXH64 校验 + 语义终结符替代 `bytesWritten`/EOF zstd 检测。 | **[R]** Node `v24.15.0` 实测截断流与缺失校验和均静默通过，同步接口仅解首帧。 |
| 2 | §2.3 Engine A | 修正上游根导出符号规模（约 25 组 + `export *`）。 | **[S]** `@enderfga/claw-orchestrator@8.11.0` `dist/src/index.d.ts`。 |
| 3 | §2.3 Engine A | 移除 `workspaceLock: "off"` 假设，并行多写完全由 `sadock` `write_paths` 准入兜底。 | **[S]** `WorkspaceLocks` 仅存在于 `session-manager.js`。 |
| 4 | §2.3 Engine A | 自研 `codex exec` 驱动；`--sandbox` 前置 `resume` + 双重重申 + 逐版本双轮沙箱体检。 | **[R]/[S]** `codex-cli 0.177.1` 实测与上游 0.174 审批提权记录。 |
| 5 | §2.2 | 两阶段无竞态空闲自停；被动 SSE 不再钉死守护进程。 | **[D]** |
| 6 | §2.2 | 崩溃重启接管：入 `Running` 前落盘指纹与子进程日志，重启自动接管或记 `orphan_lost`。 | **[D]** |
| 7 | §3.1 | Zod 单一 Schema 真源；`tasks` 限制 `1–12`；公私字段严格隔离。 | **[D]** |
| 8 | §3.1.1 | 规范错误码分类与熔断/止损完全对齐，绝不按 HTTP 状态码分支。 | **[D]** |
| 9 | §4.2 | 账本强制 `admitBatch` 原子准入、`casJob` 乐观版本转移表与版本守卫定时器。 | **[D]** |
| 10 | §4.2 | 逐次尝试显式落盘 `side_effect_evidence` 对象供 `BackoffR` 与看板消费。 | **[D]** |
| 11 | §4.2 | 熔断按不同 `job_id` + 相同错误码计数，明确 `Half-Open` 单探测放行规则。 | **[D]** |
| 12 | §4.3 | 防递归深度取自桥接进程环境与账本交叉核验，绝不取自工具参数。 | **[D]** |
| 13 | §5.2 | 读写全端点鉴权、拒绝 `Origin: null`、60 秒一次性启动码替代 URL 长期 Token。 | **[D]** |
| 14 | §6.1 | Windows 零原生依赖 Job Object 垫片 + `taskkill`/指纹降级清扫。 | **[D]** |
| 15 | §7 | 七项 `v0.1` 双平台 CI 发版门禁。 | **[D]** |
| 16 | §2.3, §7 | `v0.1.x` 零 `@enderfga/claw-orchestrator` 运行时依赖，延至 `v0.2.0` 受控引入。 | **[D]** |
| 17 | §3.1.1, §4.2 | `SESSION_BUSY` 映射至 `RetryB`（`retry_class: "contention"`，5s 免费重试 1 次）。 | **[D]** |
| 18 | §5.2 | 明确 `POST /auth/exchange` 与 `GET /`、`GET /healthz` 同为 Bearer 豁免端点（改用一次性启动码 + 严格 `Host`/`Origin` 校验）。 | **[D]** |
