# subagent-dock (`sadock`)

**简体中文** | [English](./README.en.md)

> **当前版本**：`v0.1.x`（`v0.1.1` AGY-First 迭代）· **开源协议**：[MIT](./LICENSE) · **运行环境**：Node.js `>= 22.15.0`（推荐 Node 24 LTS）· **支持平台**：macOS & Windows

**`subagent-dock`**（`sadock`，子代理泊坞）是一款面向 **Antigravity (AGY) 优先（AGY-First）** 的开源跨平台跨引擎子代理泊坞与可视化看板。

它在 **AGY 原生 `ui://` 侧边栏**中无缝托管下游外部编码引擎（**OpenAI Codex CLI**、**DeepSeek Harness (`dsh`)** 等），同时保留本机 Web GUI（`sadock ui`）作为大屏弹出版与其他标准 MCP 客户端的通用兼容入口。`subagent-dock` 不向主对话倾倒数十个臃肿工具，也不强迫主模型背诵数百行脆弱的提示词规则，而是通过 **6 个正交 MCP 工具 + 全自动服务端 CAS 容错大脑 + 单前端双态中英可视化看板**，把本地异构 Agent CLI 收口为稳定、抗限流、可观测且 100% 本地零遥测的高并发子代理调度中枢。

---

## 核心差异化优势

| 维度 | 单引擎子代理 MCP | 重型多 CLI 聚合运行时 | `subagent-dock` (`v0.1.x` · AGY-First) |
| :--- | :--- | :--- | :--- |
| **定位与路由** | 仅绑定单一引擎 | 试图包办一切，与宿主内置子代理冲突 | **AGY-First 跨引擎泊坞**：与宿主内置子代理清晰分工，专攻外部引擎调度与高并发容错 |
| **工具表面积** | 单引擎受限 | 动辄数十个重叠工具，严重挤占上下文 | **极简 6 个正交核心 MCP 工具**，结构化返回严格 `< 128 KiB` |
| **容错与调度** | 靠主模型背诵长篇 Prompt 手动轮询重试 | 缺乏渠道级并发窗、零副作用证据门禁与完工早退 | **服务端单 Actor CAS 状态机** + ~39 行极薄 `SKILL.md` |
| **可视化与交互** | 黑盒等待，无法中途干预 | 仅外部独立网页控制台 | **一套单文件前端，双运行形态**：AGY 原生 `ui://` 侧边栏 + 本机大屏 Web GUI |
| **配置与模型发现** | 手改脚本或硬编码私有路径 | 手写配置文件与环境变量 | **零配置自动发现二进制与 Codex 自定义模型目录** + 免手改 YAML 可视化设置页 |
| **双发动机保真** | 常仅支持 POSIX | 通用 ACP 桥接常丢失只读硬沙箱 | **零上游重依赖自研 `codex exec` + DSH `headless` 双驱动**（保留硬只读沙箱与多帧 `.zstd` 校验） |

---

## 与宿主内置子代理的路由分工边界

`subagent-dock` 并非取代宿主原生子代理，而是与其明确分工（与 `skills/subagent-dock/SKILL.md` 严格对齐）：

- **宿主内置子代理（主线程自主决定，免确认）**：仅需当前宿主已有模型的常规或轻量分片任务，直接调用宿主内置子代理即可，无需强制绕道 `sadock`。
- **优先 / 必走 `sadock`（经 `N = 6` 分水岭确认后派发）**：
  - 需要调用当前宿主没有的**外部引擎或外部模型**（如从 AGY 调度 Codex / DSH 进行跨引擎实现、异构盲审、跨模型对比）时**必走 `sadock`**；
  - 同宿主模型遇到**超原生并发槽位**、**易限流长任务**、**强制互斥多写（`write_paths`）**，或需要**统一看板可观测性与断连续航**时，按需升级走 `sadock`。
- **混跑底线**：同一批并行可写任务**禁止**混用宿主内置子代理与 `sadock`（防止 `write_paths` 漏检导致并发踩写）；宿主内置子代理默认不再递归调用 `sadock`。

---

## 系统架构亮点

```mermaid
flowchart TD
    subgraph Hosts["宿主客户端 (AGY-First + 标准 MCP 客户端兼容)"]
        AGY["Antigravity (主宿主：独立 AGY 插件 + 原生 ui:// 侧边栏)"]
        MCP["其他标准 MCP 客户端 (通用 mcp_config.json + 本机 Web GUI)"]
        DEP["Codex / DSH 自动安装器 (Deprecated，计划 v0.2.0 移除)"]
    end

    subgraph Bridges["轻量 Stdio MCP 桥接层 (绝对路径 node + dist/cli.js)"]
        B1["sadock mcp --host=agy"]
        B2["sadock mcp --host=legacy (或 codex/dsh)"]
    end

    subgraph Daemon["本机单守护大脑 sadock-daemon (127.0.0.1 + 内存 Bearer 鉴权)"]
        API["6 大正交 MCP 工具 + 7 个 App-Only 私有面板工具"]
        FSM["单 Actor CAS 容错状态机 (R/A/B 三轨 + 三态熔断器 + 双层并发池)"]
        CFG["乐观版本锁配置库 (~/.subagent-dock/config.yaml)"]
        LEDGER["幂等与运行账本 (~/.subagent-dock/ledger/)"]
        UI["单文件双语前端 -> AGY ui:// 单飞轮询 & Web SSE 实时流"]
    end

    subgraph Engines["跨平台下游双发动机内核 (macOS + Windows)"]
        E1["Engine A: codex exec 驱动 (model_catalog_json 自动发现 + 双轮沙箱一致性自检)"]
        E2["Engine B: DSH headless 驱动 (隔离空闲补丁 + Fail-Closed 多帧 zstd XXH64 核验)"]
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

- **按需单守护大脑与跨宿主续航**：任一客户端调用 `sadock mcp` 或 `sadock ui` 时，通过跨平台排他锁（`daemon.lock`）按需拉起或复用单一 `sadock-daemon`（默认绑定 `127.0.0.1:47621`，端口占用时自动回退临时回环端口并持久化至 `daemon.json`）。所有客户端共享同一全局并发池、渠道熔断状态与幂等账本；宿主重连或重启不会中断后台运行中的子代理。
- **无竞态两阶段空闲自停与崩溃接管**：默认 `30 分钟` 无活跃任务、无连接桥接且无鉴权请求时进入两阶段 `draining` 优雅退出（被动挂着的浏览器 SSE 标签页**不会**钉死守护进程）。每次子代理尝试在进入 `Running` 前持久化 `(pid, processStartTime, bootId)` 指纹并将子进程日志落盘；守护进程重启后自动接管存活子进程，或按零副作用门禁安全收敛孤儿任务。
- **100% 本地状态隔离**：所有配置、锁文件、账本与备份均严格收纳于 `~/.subagent-dock/`（可通过 `SADOCK_HOME` 或 `--home` 覆盖），绝不污染宿主私有目录，零遥测、零云端上报。

```text
~/.subagent-dock/
├── config.yaml         # 带 config_version 乐观锁的本地配置（含 codex.probe_model）
├── daemon.json         # 当前守护进程 PID、回环端口与版本元数据
├── daemon.lock         # O_CREAT|O_EXCL 排他锁（含死锁指纹回收机制）
├── daemon.token        # 0600 / 当前用户独占 ACL 的守护鉴权密钥
├── engine-probes.json  # 逐版本引擎探测与 Codex 沙箱认证缓存
├── ledger/             # 追加写 JSONL 幂等账本与逐次尝试落盘日志
└── backups/            # sadock setup / uninstall 自动生成的 0600 备份快照与 manifest.json
```

---

## 环境要求与快速上手

### 环境要求

- **Node.js `>= 22.15.0`**（推荐 **Node 24 LTS**；利用 `node:zlib` 逐帧解码，并配合 `sadock` 自研 Fail-Closed 多帧结构与 XXH64 校验器）
- **macOS** 或 **Windows**
- 本机已安装至少一款受支持的下游编码 Agent CLI：**OpenAI Codex (`codex`)** 和/或 **DeepSeek Harness (`dsh`)**

### 安装与构建

> **安装说明**：在 npm 包正式发布前，请通过**源码克隆构建**方式安装（npm 包计划待 `v0.2.0` 瘦身稳定后评估发布）。

```bash
# 从源码克隆构建（当前唯一推荐方式）
git clone https://github.com/Fnw-quqi/subagent-dock.git
cd subagent-dock
npm ci
npm run build
npm link
```

### 宿主接入指南（AGY-First + 通用 MCP 客户端）

#### 1. Antigravity（推荐主宿主）：`sadock setup --host=agy`

`sadock setup` 将解析后的 **`node` 绝对路径 + `dist/cli.js` 绝对路径**写入插件配置（彻底规避 GUI 宿主空 `PATH` 或 Windows `.cmd` 垫片失效问题），并严格执行**零软链接真实文件复制**、**变更前 `0600` 快照备份**与**中途异常自动回滚**：

```bash
# 1. 零副作用预演：预览将要写入或修改的全部文件与差异（零磁盘写入、零新建目录）
sadock setup --host=agy --dry-run

# 2. 一键接入 Antigravity 插件（生成独立目录 ~/.gemini/config/plugins/subagent-dock/）
sadock setup --host=agy

# 3. 版本升级后仅刷新带版本戳的真实 SKILL.md 模板（不改动 MCP 配置）
sadock setup --host=agy --sync

# 4. 安全卸载插件（同样支持 --dry-run）
sadock uninstall --host=agy
```

接入后可在 Antigravity 插件管理面板一键确认启用（`customization://subagent-dock`），绝不篡改 AGY 内部全局配置文件。

#### 2. 其他标准 MCP 客户端：通用 `mcp_config.json` 配置

任意支持标准 stdio MCP 的客户端均可直接接入 `sadock`，并配合 `sadock ui` 在浏览器打开大屏可视化看板（以下路径为虚构示例，请替换为本机实际路径）：

```json
{
  "mcpServers": {
    "subagent-dock": {
      "command": "/Users/example/.nvm/versions/node/v24.0.0/bin/node",
      "args": [
        "/Users/example/subagent-dock/dist/cli.js",
        "mcp",
        "--host=legacy"
      ]
    }
  }
}
```

Windows 示例路径（同样请替换为本机实际路径）：

```json
{
  "mcpServers": {
    "subagent-dock": {
      "command": "C:\\Program Files\\nodejs\\node.exe",
      "args": [
        "C:\\Users\\example\\subagent-dock\\dist\\cli.js",
        "mcp",
        "--host=legacy"
      ]
    }
  }
}
```

#### 3. 已弃用的宿主自动安装器（Deprecated，计划于 `v0.2.0` 移除）

> [!WARNING]
> 为聚焦 AGY-First 体验并降低跨宿主配置维护负担，以下自动安装器与伴随插件自 `v0.1.1` 起标注为 **Deprecated，计划于 `v0.2.0` 移除**：
> - `sadock setup --host=codex` / `sadock uninstall --host=codex`
> - `sadock setup --host=dsh` / `sadock uninstall --host=dsh`
> - DSH 原生右侧栏伴随插件 `dsh-plugin-subagent-dock`
>
> **注意**：弃用仅针对上述宿主的**自动配置安装器**；**Codex CLI 与 DSH CLI 作为下游执行引擎将继续作为核心一等公民长期维护**。仍需在 Codex 或 DSH 中作为 MCP 客户端调用 `sadock` 的用户，请改用上方通用 `mcp_config.json` / 标准 MCP 配置方式，并配合 `sadock ui` 使用本机 Web 看板。

---

## `v0.1.1` 新特性与跨平台避坑指南

1. **Codex 自定义模型目录（`model_catalog_json`）自动发现**：
   - 自动解析 `~/.codex/config.toml` 中声明的 `model_catalog_json` 自定义模型目录，补全模型清单与**真实思考强度上限**（`max_effort`），无需再手工把自定义模型逐一写入白名单。
2. **Codex 沙箱认证探针增强与看板缓存状态**：
   - 新增 `sadock config probe --verify-sandbox [--codex-model=<slug>]`，允许显式指定轻量/稳定探针模型（默认使用低思考强度 `low` 执行双轮只读沙箱一致性体检），避免上游默认模型临时满载（`Selected model is at capacity`）导致沙箱验证超时。
   - 支持将选定的探针模型持久化至配置字段 `codex.probe_model`；看板「通道与引擎」与「设置」页同步展示 Codex 沙箱认证缓存状态并提供**一键复检**入口。
3. **Windows 下 Codex 只读沙箱与云同步目录避坑**：
   - 在 Windows 平台上，当 Codex 只读沙箱（`read-only`）访问位于**云同步目录**（cloud-synced folders，如各类网盘挂载/按需同步目录）内的工作区时，系统文件过滤驱动可能触发 `Access denied` 权限拒绝错误。
   - **建议**：在 Windows 下运行 Codex 只读或可写子代理任务时，优先将工作区放在本地非同步磁盘目录（例如 `C:\Users\example\projects\...`）。

---

## 5 大 CLI 子命令速查

| 命令 | 说明与常用参数 |
| :--- | :--- |
| `sadock setup` | 宿主安全接入与技能同步：`[--host=agy\|all\|codex\|dsh]`（`codex`/`dsh` 已 Deprecated，计划 `v0.2.0` 移除）、`[--dry-run]`、`[--sync]`、`[--home=<dir>]` |
| `sadock uninstall` | 保格式移除宿主接入与受管空目录：`[--host=agy\|all\|codex\|dsh]`、`[--dry-run]`、`[--home=<dir>]` |
| `sadock ui` | 确保守护大脑就绪，签发 60 秒一次性启动口令并打开本机大屏 Web 看板：`[--no-open]`、`[--port=<n>]`、`[--home=<dir>]` |
| `sadock config` | 管理本地配置与引擎探测：<br>• `sadock config show [--home=<dir>]`（输出当前生效配置 JSON）<br>• `sadock config probe [--verify-sandbox] [--codex-model=<slug>] [--home=<dir>]`（探测 `dsh` / `codex` 二进制、版本、自定义模型目录与沙箱认证状态；`--verify-sandbox` 默认低思考强度 `low`，配合配置 `codex.probe_model` 持久化）<br>• `sadock config set-bin <dsh\|codex> <absPath\|--clear> [--home=<dir>]`（唯一受信任的自定义二进制覆盖入口） |
| `sadock mcp` | 启动轻量 stdio MCP 桥接进程（通常由宿主自动拉起）：`[--host=agy\|legacy\|codex\|dsh]`、`[--home=<dir>]` |

**常用环境变量覆盖**：
- `SADOCK_HOME`：自定义 `sadock` 状态与备份根目录（默认 `~/.subagent-dock`）
- `AGY_CONFIG_DIR` / `CODEX_HOME` / `DSH_HOME`：自定义宿主或引擎配置根目录（便于多环境与隔离测试）
- `DSH_BIN` / `CODEX_BIN`：最高优先级的引擎可执行文件绝对路径覆盖

---

## 6 大正交 MCP 工具与服务端 CAS 容错大脑

### 6 大核心 MCP 工具（`@core`）

所有工具输入输出均由 `src/shared/schemas/` 中的单一 **Zod Schema** 驱动生成，`structuredContent` 严格限制 `< 128 KiB`，并按宿主超时自动钳制单次等待窗口（`agy` 等配置 `180s` 工具超时的宿主自动钳制为 `150s`；`legacy` 客户端安全回退至 `45s`）：

| # | 工具名 | 核心职责 | 关键输入与安全契约 |
| :-: | :--- | :--- | :--- |
| 1 | `sadock_list_models` | 跨引擎模型、配额与健康探测 | 支持 `force_refresh?`、`include_disabled?`；返回白名单与自动发现模型（含 Codex `model_catalog_json`）的引擎、渠道、真实最大推理强度、只读沙箱等级（`Tier 1/2/3`）、实时配额与熔断器状态 |
| 2 | `sadock_validate` | 零副作用批次参数与互斥写集预检 | 校验 `1–12` 个任务的绝对路径 `cwd`、大小写感知前缀互斥 `write_paths` 及 `idempotency_key` 冲突状态，不拉起任何子进程 |
| 3 | `sadock_dispatch` | 原子准入并并发派发 `1–12` 个异构子代理 | 强制唯一 `idempotency_key`（重复键确定性返回原批次）；支持 `session_id` 会话续接、任务级/批次级 `auto_resume`、`completion_manifest` 与 `fallback_policy`；返回**不含任何鉴权 Token** 的纯净 `dashboard_url` |
| 4 | `sadock_wait` | 增量等待运行中任务或显式取消 | 传入 `job_ids[]`、`wait_timeout_sec?`、`cancel?`；宿主断连触发的 `notifications/cancelled` 仅结束当前 RPC 等待而不误杀后台任务，只有 `cancel: true` 或面板点击取消才真正终止子进程树 |
| 5 | `sadock_detail` | 按需分页拉取完整输出与审计轨迹 | 按 `job_id` 或 `session_id` + 游标 `cursor` 分页读取完整输出、对话轮次链、`attempts[]` 重试证据与文件变更列表，保护主对话上下文窗口 |
| 6 | `sadock_dashboard` | 唤醒原生侧边栏或获取本机看板入口 | 声明 `_meta.ui.resourceUri`（`ui://subagent-dock/dashboard.html`）与 AGY `aux_pane`（`hideFloatingComposer: true`）/ `global` 挂载元数据；初始载荷严格 `< 32 KiB`，**绝不在工具输出中夹带 Token** |

### 服务端 CAS 容错大脑核心机制

1. **双层并发调度与 1:1 滑窗回填**：
   - 全局并发槽位上限（默认 `12`）+ 渠道 / 模型通配符级并发上限（如脆弱渠道限制 `max_concurrent: 2`）。受限渠道任务在守护进程内平滑排队回填，绝不阻塞健康渠道，也不消耗主模型对话轮次。
2. **单 Actor CAS 原子状态机与不可逆取消墓碑**：
   - 所有批次准入（`admitBatch`）与状态跃迁（`casJob`）均绑定单调递增的 `state_version` 并通过追加写 JSONL + `fsync` 落盘。一旦触发取消即打上不可逆 `cancel_tombstone = true`，任何在途退避定时器、清单轮询器或进程退出回调均因版本失配被丢弃，彻底消灭“死灰复燃”与双入队竞态。
3. **R / A / B 三轨分级自愈与硬止损**：
   - **R 轨（`BackoffR`，零副作用退避，总预算 `<= 180s`）**：针对 `RATE_LIMIT` / `OVERLOAD`。经验证的 `Tier 1` 硬沙箱只读任务可直接退避；**可写任务与 `Tier 2/3` 任务绝不把“流截断/无事件”等同于零写入**，必须具备已记录的正向零副作用证据（`side_effect_evidence`：`rejected_before_turn`、零工具调用完整流终结符，或通过 **`.zstd` 多帧 XXH64 归档核验**）方可进入 `BackoffR`。
   - **`.zstd` 多帧 XXH64 零副作用门禁（Fail-Closed）**：Node.js 原生 `node:zlib` 对截断的 zstd 流及缺失尾部校验和静默容忍且同步接口仅解首帧。`sadock` 在子进程树完全退出后，先不解压直接遍历多帧魔数（`0xFD2FB528` 与可跳过帧）、帧头与全部 3 字节块头直至 `Last_Block = 1` 并核对文件总长；再按有界子切片逐帧流式解码，用纯 TS 实现的 **XXH64 低 32 位校验和**与 `Frame_Content_Size` 逐帧验真，最后确认 JSONL 含 DSH 语义终结事件且工具调用数为 `0`。任何一字节截断或校验失配均判定为 `false`。
   - **A 轨（`AutoResumeA`，有进展自动续跑）**：遇到 `JOB_TIMEOUT`、`TRANSPORT` 等瞬态中断且已产生实质进展（或完工清单哈希复核未通过且仍有续跑配额）时，自动沿原 `session_id` 透明续跑，内部轮次计入 `attempts[]`。
   - **B 轨（`RetryB`，无进展瞬态重试 & 会话争用退让）**：未产生进展的瞬态错误按冷却窗口重试；若遇 `SESSION_BUSY`（`retry_class: "contention"`），自动延迟 `5s` 免费重试 1 次且不扣减 B 轨配额。
   - **硬止损（`hard` 类错误绝不盲目重试）**：`AUTH`、`QUOTA`、`INVALID_REQUEST`、`PI_AI_ERROR`（推理/单步输出截断）、`CWD_MISMATCH`、`NOT_ADOPTABLE`、`RECURSION_BLOCKED`、`ENGINE_UNAVAILABLE` 立即止损失败。
4. **渠道级三态熔断器（`Closed` → `Open` → `Half-Open`）**：
   - 滑动窗口（默认 5 分钟）内若有 `>= 2` 个**不同 `job_id`** 因相同 `AUTH` 或 `QUOTA` 错误失败，立即熔断该渠道并冻结队列中同渠道任务（健康渠道不受影响）。冷却期满转入 `Half-Open` 仅放行 1 个 FIFO 探测任务：成功则闭合清零，再次硬失败则翻倍冷却（封顶 1 小时）。**默认绝不静默偷换模型**，仅在用户显式开启授权备选接管时执行透明切换并高亮标注。
5. **防 TOCTOU 完工清单早退（`VerifyingManifest`）**：
   - 监测到约定 `completion_manifest` 标记 `completed: true` 时，先转入 `VerifyingManifest` **终止子进程树并等待其彻底退出**，随后二次复核全部目标文件大小与 **SHA256** 摘要 100% 吻合才判定 `Succeeded`，杜绝子进程退出前最后一刻覆写破坏文件。
6. **诚实只读沙箱分级（`Tier 1/2/3`）与物理防递归硬锁**：
   - 界面与工具输出如实标注 `Tier 1 Hard Sandbox`、`Tier 2 Soft Plan-Mode` 或 `Tier 3 Prompt-Only`（`Tier 3` 绝不享受免检重试快车道，并支持在设置中开启 `strict_hard_sandbox` 严格拦截）。
   - 子进程自动注入 `SUBAGENT_DEPTH=<current+1>`、`SUBAGENT_PARENT_JOB` 与逐任务能力令牌 `SUBAGENT_CAP_TOKEN`。深度值**绝不从 MCP 工具参数读取**，而是由 `sadock mcp` 桥接进程直接采集自身环境变量并与守护进程账本交叉核验；一旦达到 `max_nesting_depth`（默认 `1`），物理拒绝派发（`RECURSION_BLOCKED`）。

---

## 双态中英可视化看板与本机安全模型

一套基于 **React 19 + `shadcn/ui`（`@radix-ui/*`）+ Tailwind CSS v4 + `lucide-react`** 构建的单文件前端（包体上限 `< 1.5 MiB`，零外部 CDN、严格兼容 CSP、禁用 `localStorage` 与 Cookie、支持**简体中文 / English 一键切换**与浅色/深色/跟随宿主主题），自适应驱动两种主力运行形态：

1. **Antigravity 原生 `ui://` 侧边栏（`aux_pane` + `global`，主力入口）**：
   - 通过 `@modelcontextprotocol/ext-apps` `postMessage` 调用对主模型隐藏的 `app_*` 私有工具（`visibility: ["app"]`），采用严格单飞增量轮询（活跃 `1.5s` / 空闲 `5s`，同时最多 1 个在途请求）与游标分页日志/对话记录流。
2. **本机大屏 Web GUI（`http://127.0.0.1:<port>/`，大屏弹出版 & 通用 MCP 客户端兼容入口）**：
   - 同源 HTTP API + **SSE 实时事件流**（断线自动无缝降级至单飞轮询）。
   - *(注：DSH 原生右侧栏伴随插件 `dsh-plugin-subagent-dock` 已标记为 Deprecated，计划于 `v0.2.0` 移除。)*

内置 **四栏响应式视图**（宽屏居中留白版心，窄侧栏自动切换紧凑流式卡片与伴随视图，详见 [docs/UI_REDESIGN.md](./docs/UI_REDESIGN.md)）：
- **概览（Overview）**：时间窗口与引擎筛选、并发槽位/任务执行/累计 Token KPI 卡片与趋势线、调度活跃热力图、模型与通道健康时间线及活跃任务焦点区。
- **任务事件（Jobs）**：多维胶囊筛选与数据表、一键取消单个/全部与手动重试；右侧滑出详情抽屉覆盖输出诊断、实时日志、对话轮次记录、重试证据链（含 `.zstd` XXH64 标签）与变更文件列表。
- **通道与引擎（Channels & Engines）**：DSH / Codex 只读二进制探测、沙箱等级（`Tier 1/2/3`）与 **Codex 沙箱认证缓存状态卡片**（支持一键复检），以及通道并发占用与三态熔断矩阵（支持一键重置熔断）。
- **设置（Settings）**：乐观锁（`config_version`）保护下的免手改 YAML 可视化设置，涵盖常规与外观（含主题与流光动效）、模型白名单、通道与熔断规则（含通用 `fragile-relay/*` 预设模板）、`codex.probe_model` 探针模型配置及容错与守护进程参数。

### 本机回环（Loopback）纵深安全防线

- **60 秒一次性启动口令，零 Token 泄露**：MCP 工具输出永远只含裸 `http://127.0.0.1:<port>/`。`sadock ui` 绝不在浏览器命令行参数中传递长期密钥，而是签发 **60 秒单次有效启动码**（`#code=...`）；前端加载瞬间通过 `history.replaceState` 抹除 URL Hash，向 `POST /auth/exchange` 兑换仅保存在页面内存中的 `X-Sadock-Token`（启动码用后即焚，且全程**不使用任何 Cookie**，彻底规避 `127.0.0.1` 跨端口 Cookie 共享风险）。
- **读写全端点鉴权 + 防 DNS Rebinding**：除静态壳 `GET /`、最小探活 `GET /healthz` 与启动码兑换 `POST /auth/exchange` 外，**包括读取快照、日志与配置在内的全部 API** 均强制校验 `X-Sadock-Token`（SSE 采用短期单次票据）；所有请求强制精确核验 `Host: 127.0.0.1:<port>` 与同源 `Origin`（显式拒绝 `Origin: null` 沙箱 iframe / `file://` 请求）。
- **严禁 UI 编辑可执行文件路径（防本机 RCE）**：Web 界面与 `app_save_config` 仅允许查看已探测二进制信息与触发默认安全重扫/沙箱复检，任何通过 HTTP / UI 修改二进制路径或启动参数的请求均以 `FORBIDDEN_UI_BINARY_EDIT`（HTTP 403）硬拦截；自定义二进制路径仅限本机终端 `sadock config set-bin` 或环境变量配置。

---

## 跨平台工程保障（macOS + Windows）

- **跨平台进程拉起与 `.cmd` 安全投喂**：统一通过 `cross-spawn` 启动子进程；Windows `.cmd` 垫片下的长 Prompt 一律走 `stdin` 管道投喂，规避命令行转义与长度截断；`sadock ui` 打开浏览器直接采用无 Shell 的 `execFile`（防止 `#` / `&` 注入）。
- **零原生编译依赖的进程树彻底清理**：macOS / Linux 采用独立进程组（`kill(-pgid)`，`SIGTERM` 宽限期后 `SIGKILL`）；Windows 采用零 C++ 原生依赖的内置 Job Object（`KILL_ON_JOB_CLOSE`）启动垫片，并在受限环境下自动降级至 `taskkill /PID <pid> /T /F` + `(pid, startTime)` 指纹清扫。
- **Codex 逐版本双轮沙箱一致性自检**：首次发现每个 Codex CLI 版本时，在临时目录自动执行首轮 `read-only` + 次轮 `resume` 写入探测（默认采用低思考强度 `low`，支持 `--codex-model=<slug>` 与 `codex.probe_model`）；同时在每次调用中显式前置 `--sandbox <mode> resume <id>`、重申 `-c sandbox_mode` 与 `-c approval_policy="never"`，若某版本沙箱失效则自动降级至 `Tier 3` 并点亮告警徽章。
- **跨平台锁、密钥权限与入口识别**：排他锁支持基于进程指纹的崩溃死锁安全回收；密钥与备份清单在 macOS / Linux 下强制 `0600`，在 Windows 下通过 `icacls` 收紧为当前用户 SID 独占 ACL；CLI 入口采用 `fileURLToPath` + `realpathSync`，兼容全局软链接、含空格目录与 Windows `.cmd` 垫片。

---

## 版本路线图

- **`v0.1.0`（已发布基线）**：macOS + Windows 单后台守护大脑、自研轻量 `codex exec` + DSH `headless` 双发动机、6 大正交 MCP 工具与 7 个 App-Only 私有工具、单 Actor CAS 容错状态机与 `.zstd` 多帧 XXH64 门禁、基于 React 19 / `shadcn/ui` 的四栏双语单文件看板（AGY `ui://` 侧边栏 + 本机 Web GUI）与保格式安全接入。
- **`v0.1.1`（当前 AGY-First 迭代）**：
  - 定位收尖为 **AGY-First**，明确与宿主内置子代理的路由分工边界，标注 `--host=codex`、`--host=dsh` 自动安装器及 `dsh-plugin-subagent-dock` 为 Deprecated（计划 `v0.2.0` 移除）；
  - 新增 Codex `config.toml` `model_catalog_json` 自定义模型目录自动发现与真实思考强度上限识别；
  - 增强 `sadock config probe --verify-sandbox [--codex-model=<slug>]`（默认低思考强度 `low`，支持配置持久化 `codex.probe_model`），并在看板提供 Codex 沙箱认证缓存状态展示与一键复检；
  - 补充通用 MCP 客户端 `mcp_config.json` 配置示例与 Windows 云同步目录只读沙箱避坑指引。
- **`v0.2.0`（瘦身聚焦与多 CLI 生态扩展）**：
  - 正式移除已弃用的 `--host=codex` / `--host=dsh` 自动安装器与 `dsh-plugin-subagent-dock`，瘦身稳定后评估发布 npm 包；
  - 在四大隔离护栏（禁用上游 `SessionManager`、仅用根导出符号、坚持 `sadock` 自有 `write_paths` 互斥准入、强制校验 `thread.id === requested_session_id`）下引入 [`@enderfga/claw-orchestrator`](https://github.com/Enderfga/claw-orchestrator)（MIT），扩展可选 `codex app-server`、AGY CLI 以及 Claude Code / OpenCode / Grok 等更多下游编码 CLI，并支持按配置开启进阶工具组。

完整的状态机转移表、错误码规范、架构论证与安全边界详见 [docs/PRD.md](./docs/PRD.md)。

---

## 开源协议与致谢

本项目基于 [MIT 协议](./LICENSE) 开源。

诚挚感谢开源社区与生态项目带来的启发与支持，包括 Model Context Protocol / MCP Apps 生态及 [`@enderfga/claw-orchestrator`](https://github.com/Enderfga/claw-orchestrator)（MIT）。第三方依赖许可声明详见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)。
