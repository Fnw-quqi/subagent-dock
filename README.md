# subagent-dock (`sadock`)

**简体中文** | [English](./README.en.md)

> **当前版本**：`v0.1.0` 正式版 · **开源协议**：[MIT](./LICENSE) · **运行环境**：Node.js `>= 22.15.0`（推荐 Node 24 LTS）· **支持平台**：macOS & Windows

**`subagent-dock`**（`sadock`，子代理泊坞）是一款面向 **Antigravity (AGY)**、**OpenAI Codex** 与 **DeepSeek Harness (DSH)** 多栖开发者的开源跨平台多引擎子代理编排器。

它不向主对话倾倒数十个臃肿工具，也不依赖让主模型背诵数百行脆弱的提示词规则，而是通过 **6 个正交 MCP 工具 + 全自动服务端 CAS 容错大脑 + 单前端双态中英可视化看板**，把本地异构编码 Agent CLI 收口成稳定、抗限流、可观测且 100% 本地零遥测的高并发子代理调度中枢。

---

## 核心差异化优势

| 维度 | 单引擎子代理 MCP | 重型多 CLI 聚合运行时 | `subagent-dock` (`v0.1.0`) |
| :--- | :--- | :--- | :--- |
| **工具表面积** | 仅绑定单一引擎 | 动辄数十个重叠工具，严重挤占上下文 | **极简 6 个正交核心 MCP 工具**，结构化返回严格 `< 128 KiB` |
| **容错与调度** | 靠主模型背诵长篇 Prompt 手动轮询重试 | 缺乏渠道级并发窗、零副作用证据门禁与完工早退 | **服务端单 Actor CAS 状态机** + ~35 行极薄 `SKILL.md` |
| **可视化与交互** | 黑盒等待，无法中途干预 | 仅外部独立网页控制台 | **一套单文件前端，双宿主形态**：AGY 原生 `ui://` 侧边栏 + 本机 Web GUI |
| **配置体验** | 手改脚本或硬编码私有路径 | 手写配置文件与环境变量 | **零配置自动发现二进制 + 内置免手改 YAML 安全可视化设置页** |
| **双发动机保真** | 常仅支持 POSIX | 通用 ACP 桥接常丢失只读硬沙箱 | **零上游重依赖自研 `codex exec` + DSH `headless` 双驱动**（保留硬只读沙箱与多帧 `.zstd` 校验） |
| **三端接入体验** | 单宿主手工配置 | 多端手工改 TOML / YAML 易破坏注释与标签 | **`sadock setup` 一键保格式接入**（零软链接、自动 `0600` 备份、异常事务回滚、`180s` 超时对齐） |

---

## 系统架构亮点

```mermaid
flowchart TD
    subgraph Hosts["多宿主客户端 (零软链接配置 + 180s 工具超时对齐)"]
        AGY["Antigravity (AGY 插件)"]
        CDX["OpenAI Codex (config.toml)"]
        DSH["DSH Desktop / Web (desktop/web profile + 原生侧栏插件)"]
    end

    subgraph Bridges["轻量 Stdio MCP 桥接层 (绝对路径 node + dist/cli.js)"]
        B1["sadock mcp --host=agy"]
        B2["sadock mcp --host=codex"]
        B3["sadock mcp --host=dsh"]
    end

    subgraph Daemon["本机单守护大脑 sadock-daemon (127.0.0.1 + 内存 Bearer 鉴权)"]
        API["6 大正交 MCP 工具 + 7 个 App-Only 私有面板工具"]
        FSM["单 Actor CAS 容错状态机 (R/A/B 三轨 + 三态熔断器 + 双层并发池)"]
        CFG["乐观版本锁配置库 (~/.subagent-dock/config.yaml)"]
        LEDGER["幂等与运行账本 (~/.subagent-dock/ledger/)"]
        UI["单文件双语前端 -> AGY ui:// 单飞轮询 & Web SSE 实时流"]
    end

    subgraph Engines["跨平台双发动机内核 (macOS + Windows)"]
        E1["Engine A: codex exec 驱动 (严格每轮沙箱/审批显式约束 + 双轮沙箱一致性自检)"]
        E2["Engine B: DSH headless 驱动 (隔离空闲补丁 + Fail-Closed 多帧 zstd XXH64 核验)"]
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

- **按需单守护大脑与跨宿主续航**：任一宿主调用 `sadock mcp` 或 `sadock ui` 时，通过跨平台排他锁（`daemon.lock`）按需拉起或复用单一 `sadock-daemon`（默认绑定 `127.0.0.1:47621`，端口占用时自动回退临时回环端口并持久化至 `daemon.json`）。AGY、Codex 与 DSH 共享同一全局并发池、渠道熔断状态与幂等账本；宿主重连或重启不会中断后台运行中的子代理。
- **无竞态两阶段空闲自停与崩溃接管**：默认 `30 分钟` 无活跃任务、无连接桥接且无鉴权请求时进入两阶段 `draining` 优雅退出（被动挂着的浏览器 SSE 标签页**不会**钉死守护进程）。每次子代理尝试在进入 `Running` 前持久化 `(pid, processStartTime, bootId)` 指纹并将子进程日志落盘；守护进程重启后自动接管存活子进程，或按零副作用门禁安全收敛孤儿任务。
- **100% 本地状态隔离**：所有配置、锁文件、账本与备份均严格收纳于 `~/.subagent-dock/`（可通过 `SADOCK_HOME` 或 `--home` 覆盖），绝不污染宿主私有目录，零遥测、零云端上报。

```text
~/.subagent-dock/
├── config.yaml      # 带 config_version 乐观锁的本地配置
├── daemon.json      # 当前守护进程 PID、回环端口与版本元数据
├── daemon.lock      # O_CREAT|O_EXCL 排他锁（含死锁指纹回收机制）
├── daemon.token     # 0600 / 当前用户独占 ACL 的守护鉴权密钥
├── ledger/          # 追加写 JSONL 幂等账本与逐次尝试落盘日志
└── backups/         # sadock setup / uninstall 自动生成的 0600 备份快照与 manifest.json
```

---

## 环境要求与快速上手

### 环境要求

- **Node.js `>= 22.15.0`**（推荐 **Node 24 LTS**；利用 `node:zlib` 逐帧解码，并配合 `sadock` 自研 Fail-Closed 多帧结构与 XXH64 校验器）
- **macOS** 或 **Windows**
- 本机已安装至少一款受支持的编码 Agent CLI：**DeepSeek Harness (`dsh`)** 和/或 **OpenAI Codex (`codex`)**

### 安装与构建

```bash
# 从源码克隆构建（当前推荐；npm 包尚未正式发布）
git clone https://github.com/Fnw-quqi/subagent-dock.git
cd subagent-dock
npm ci
npm run build
npm link

# 全局 npm 安装（即将发布，当前尚未上线）
# npm install -g subagent-dock
```

### 三端一键安全接入：`sadock setup`

`sadock setup` 将解析后的 **`node` 绝对路径 + `dist/cli.js` 绝对路径**写入宿主配置（彻底规避 GUI 宿主空 `PATH` 或 Windows `.cmd` 垫片失效问题），并严格执行**零软链接真实文件复制**、**变更前 `0600` 快照备份**与**中途异常自动回滚**：

```bash
# 1. 零副作用预演：预览将要写入或修改的全部文件与差异（绝对零磁盘写入、零新建目录）
sadock setup --dry-run

# 2. 一键接入全部三端（Antigravity + Codex + DSH Desktop）
sadock setup

# 3. 仅接入指定宿主（支持逗号分隔或重复传入 --host）
sadock setup --host=codex,dsh

# 4. 版本升级后仅刷新各端带版本戳的真实 SKILL.md 模板（不改动宿主 MCP 配置）
sadock setup --sync

# 5. 安全卸载宿主接入配置（同样支持 --host 与 --dry-run，保格式还原宿主配置）
sadock uninstall --dry-run
sadock uninstall --host=all
```

#### 三端定制化安全补丁策略

1. **Antigravity (`--host=agy`)**：
   - 在 `~/.gemini/config/plugins/subagent-dock/` 下生成独立完整的插件包（`plugin.json`、`mcp_config.json`、`assets/logo.svg`、`README.md` 与带版本戳的真实 `skills/subagent-dock/SKILL.md`），**绝不篡改** AGY 内部全局配置文件。
   - 接入后可在 Antigravity 插件管理面板一键确认启用（`customization://subagent-dock`）。
2. **OpenAI Codex (`--host=codex`)**：
   - 对 `~/.codex/config.toml` 执行**保格式分区补丁 + TOML 往返解析校验**，精准写入 `[mcp_servers.subagent-dock]`（`--host=codex`）并对齐 **`tool_timeout_sec = 180`**，同时安装 `~/.codex/skills/subagent-dock/SKILL.md`。
   - 完整保留用户原有的注释、排版与其他 MCP Server 配置；若原有文件为 `0600` 等严格权限，更新后原样保持权限位并用 `lstat` 复验非软链接。
3. **DeepSeek Harness (`--host=dsh`)**：
   - 采用 **YAML 1.2 CST（具体语法树）无损补丁**（完整保留原文件注释、`!!js` 标签及 `"off"` 等特殊键名），向 `~/.dsh/profiles/desktop/`（以及已存在时的 `web/`）挂载独立 MCP 条目（`cordis.patch.yml`，`--host=dsh`，`180s` 超时），在存在 `package.json` 时同步安装原生右侧栏伴随插件 `dsh-plugin-subagent-dock`，并复制 `~/.dsh/skills/subagent-dock/SKILL.md`。
   - **绝不覆盖** `mcp-manager`，且**绝不触碰** `headless` 与 `acp` profile，从源头杜绝 DSH 子代理反向挂载 `sadock` 引发跨进程死循环。

每次真实产生文件变更前，`sadock` 都会在 `~/.subagent-dock/backups/<setup|uninstall>-<紧凑UTC时间戳>-<随机后缀>/` 下保存原文件字节、权限模式与 `0600` 的 `manifest.json`；若写入中途发生任何 I/O 异常，立即按刚记录的快照全量回滚已触碰文件。

---

## 5 大 CLI 子命令速查

| 命令 | 说明与常用参数 |
| :--- | :--- |
| `sadock setup` | 三端安全接入配置：`[--host=all\|agy\|codex\|dsh]`（支持 `codex,dsh` 逗号分隔或多次传入）、`[--dry-run]`、`[--sync]`、`[--home=<dir>]` |
| `sadock uninstall` | 保格式移除宿主接入与受管空目录：`[--host=all\|agy\|codex\|dsh]`、`[--dry-run]`、`[--home=<dir>]` |
| `sadock ui` | 确保守护大脑就绪，签发 60 秒一次性启动口令并打开本机 Web 看板：`[--no-open]`、`[--port=<n>]`、`[--home=<dir>]` |
| `sadock config` | 管理本地配置与引擎路径：<br>• `sadock config show [--home=<dir>]`（输出当前生效配置 JSON）<br>• `sadock config probe [--home=<dir>]`（强制探测 `dsh` / `codex` 二进制、版本与沙箱等级）<br>• `sadock config set-bin <dsh\|codex> <absPath\|--clear> [--home=<dir>]`（唯一受信任的自定义二进制覆盖入口） |
| `sadock mcp` | 启动轻量 stdio MCP 桥接进程（通常由宿主自动拉起）：`[--host=agy\|codex\|dsh\|legacy]`、`[--home=<dir>]` |

**常用环境变量覆盖**：
- `SADOCK_HOME`：自定义 `sadock` 状态与备份根目录（默认 `~/.subagent-dock`）
- `AGY_CONFIG_DIR` / `CODEX_HOME` / `DSH_HOME`：自定义三端宿主配置根目录（便于多环境与隔离测试）
- `DSH_BIN` / `CODEX_BIN`：最高优先级的引擎可执行文件绝对路径覆盖

---

## 6 大正交 MCP 工具与服务端 CAS 容错大脑

### 6 大核心 MCP 工具（`@core`）

所有工具输入输出均由 `src/shared/schemas/` 中的单一 **Zod Schema** 驱动生成，`structuredContent` 严格限制 `< 128 KiB`，并按宿主超时自动钳制单次等待窗口（`agy` / `codex` / `dsh` 配合 `180s` 宿主超时自动钳制为 `150s`；`legacy` 客户端安全回退至 `45s`）：

| # | 工具名 | 核心职责 | 关键输入与安全契约 |
| :-: | :--- | :--- | :--- |
| 1 | `sadock_list_models` | 跨引擎模型、配额与健康探测 | 支持 `force_refresh?`、`include_disabled?`；返回白名单模型的引擎、渠道、最大推理强度、只读沙箱等级（`Tier 1/2/3`）、实时配额与熔断器状态 |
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

一套基于 **React 19 + `shadcn/ui`（`@radix-ui/*`）+ Tailwind CSS v4 + `lucide-react`** 构建的单文件前端（包体上限 `< 1.5 MiB`，零外部 CDN、严格兼容 CSP、禁用 `localStorage` 与 Cookie、支持**简体中文 / English 一键切换**与浅色/深色/跟随宿主主题），自适应驱动多种宿主运行形态：

1. **Antigravity 原生 `ui://` 侧边栏（`aux_pane` + `global`）**：
   - 通过 `@modelcontextprotocol/ext-apps` `postMessage` 调用对主模型隐藏的 `app_*` 私有工具（`visibility: ["app"]`），采用严格单飞增量轮询（活跃 `1.5s` / 空闲 `5s`，同时最多 1 个在途请求）与游标分页日志/对话记录流。
2. **DeepSeek Harness 原生右侧栏插件（`dsh-plugin-subagent-dock`）**：
   - 由 `sadock setup --host=dsh` 自动安装至 `desktop`（及已存在时的 `web`）profile，在 `sandbox="allow-scripts"` 的隔离 `iframe` 中复用同一单文件看板，通过宿主 RPC 桥接 `app_*` 工具并支持窄边栏伴随视图与对话轮次检查（`app_thread_detail`）。
3. **三端通用本机 Web GUI（`http://127.0.0.1:<port>/`）**：
   - 同源 HTTP API + **SSE 实时事件流**（断线自动无缝降级至单飞轮询）。

内置 **四栏响应式视图**（宽屏居中留白版心，窄侧栏自动切换紧凑流式卡片与伴随视图，详见 [docs/UI_REDESIGN.md](./docs/UI_REDESIGN.md)）：
- **概览（Overview）**：时间窗口与引擎筛选、并发槽位/任务执行/累计 Token KPI 卡片与趋势线、调度活跃热力图、模型与通道健康时间线及活跃任务焦点区。
- **任务事件（Jobs）**：多维胶囊筛选与数据表、一键取消单个/全部与手动重试；右侧滑出详情抽屉覆盖输出诊断、实时日志、对话轮次记录、重试证据链（含 `.zstd` XXH64 标签）与变更文件列表。
- **通道与引擎（Channels & Engines）**：DSH / Codex 只读二进制探测与沙箱等级（`Tier 1/2/3`）卡片、异步重扫，以及通道并发占用与三态熔断矩阵（支持一键重置熔断）。
- **设置（Settings）**：乐观锁（`config_version`）保护下的免手改 YAML 可视化设置，涵盖常规与外观（含主题与流光动效）、模型白名单、通道与熔断规则（含通用 `fragile-relay/*` 预设模板）及容错与守护进程参数。

### 本机回环（Loopback）纵深安全防线

- **60 秒一次性启动口令，零 Token 泄露**：MCP 工具输出永远只含裸 `http://127.0.0.1:<port>/`。`sadock ui` 绝不在浏览器命令行参数中传递长期密钥，而是签发 **60 秒单次有效启动码**（`#code=...`）；前端加载瞬间通过 `history.replaceState` 抹除 URL Hash，向 `POST /auth/exchange` 兑换仅保存在页面内存中的 `X-Sadock-Token`（启动码用后即焚，且全程**不使用任何 Cookie**，彻底规避 `127.0.0.1` 跨端口 Cookie 共享风险）。
- **读写全端点鉴权 + 防 DNS Rebinding**：除静态壳 `GET /`、最小探活 `GET /healthz` 与启动码兑换 `POST /auth/exchange` 外，**包括读取快照、日志与配置在内的全部 API** 均强制校验 `X-Sadock-Token`（SSE 采用短期单次票据）；所有请求强制精确核验 `Host: 127.0.0.1:<port>` 与同源 `Origin`（显式拒绝 `Origin: null` 沙箱 iframe / `file://` 请求）。
- **严禁 UI 编辑可执行文件路径（防本机 RCE）**：Web 界面与 `app_save_config` 仅允许查看已探测二进制信息与触发默认安全重扫，任何通过 HTTP / UI 修改二进制路径或启动参数的请求均以 `FORBIDDEN_UI_BINARY_EDIT`（HTTP 403）硬拦截；自定义二进制路径仅限本机终端 `sadock config set-bin` 或环境变量配置。

---

## 跨平台工程保障（macOS + Windows）

- **跨平台进程拉起与 `.cmd` 安全投喂**：统一通过 `cross-spawn` 启动子进程；Windows `.cmd` 垫片下的长 Prompt 律走 `stdin` 管道投喂，规避命令行转义与长度截断；`sadock ui` 打开浏览器直接采用无 Shell 的 `execFile`（防止 `#` / `&` 注入）。
- **零原生编译依赖的进程树彻底清理**：macOS / Linux 采用独立进程组（`kill(-pgid)`，`SIGTERM` 宽限期后 `SIGKILL`）；Windows 采用零 C++ 原生依赖的内置 Job Object（`KILL_ON_JOB_CLOSE`）启动垫片，并在受限环境下自动降级至 `taskkill /PID <pid> /T /F` + `(pid, startTime)` 指纹清扫。
- **Codex 逐版本双轮沙箱一致性自检**：首次发现每个 Codex CLI 版本时，在临时目录自动执行首轮 `read-only` + 次轮 `resume` 写入探测；同时在每次调用中显式前置 `--sandbox <mode> resume <id>`、重申 `-c sandbox_mode` 与 `-c approval_policy="never"`，若某版本沙箱失效则自动降级至 `Tier 3` 并点亮告警徽章。
- **跨平台锁、密钥权限与入口识别**：排他锁支持基于进程指纹的崩溃死锁安全回收；密钥与备份清单在 macOS / Linux 下强制 `0600`，在 Windows 下通过 `icacls` 收紧为当前用户 SID 独占 ACL；CLI 入口采用 `fileURLToPath` + `realpathSync`，兼容全局软链接、含空格目录与 Windows `.cmd` 垫片。

---

## 版本路线图

- **`v0.1.0`（当前版本）**：macOS + Windows 单后台守护大脑、自研轻量 `codex exec` + DSH `headless` 双发动机、6 大正交 MCP 工具与 7 个 App-Only 私有工具、单 Actor CAS 容错状态机与 `.zstd` 多帧 XXH64 门禁、基于 React 19 / `shadcn/ui` 的四栏双语单文件看板（AGY `ui://` 侧边栏 + DSH 原生右侧栏插件 + 本机 Web GUI）、`sadock setup` / `uninstall` 三端保格式安全接入。
- **`v0.1.x`（近期体验与稳定性优化）**：为 `sadock config probe --verify-sandbox` 增加可选 `--codex-model <slug>` 参数（及低推理强度/轻量探针模型策略），避免默认模型遇到上游临时满载（`Selected model is at capacity`）时导致 Codex 双轮只读沙箱体检超时而无法写入 `engine-probes.json` 缓存；同步在看板设置页补充沙箱认证缓存状态展示与一键复检入口。
- **`v0.2`（多 CLI 生态扩展）**：在四大隔离护栏（禁用上游 `SessionManager`、仅用根导出符号、坚持 `sadock` 自有 `write_paths` 互斥准入、强制校验 `thread.id === requested_session_id`）下引入 [`@enderfga/claw-orchestrator`](https://github.com/Enderfga/claw-orchestrator)（MIT），扩展可选 `codex app-server`、AGY CLI 以及 Claude Code / OpenCode / Grok 等更多编码 CLI；复用同一单文件前端推进 Codex 桌面端原生侧边栏壳，并支持按配置开启进阶工具组。

完整的状态机转移表、错误码规范、架构论证与安全边界详见 [docs/PRD.md](./docs/PRD.md)。

---

## 开源协议与致谢

本项目基于 [MIT 协议](./LICENSE) 开源。

诚挚感谢开源社区与生态项目带来的启发与支持，包括 Model Context Protocol / MCP Apps 生态及 [`@enderfga/claw-orchestrator`](https://github.com/Enderfga/claw-orchestrator)（MIT）。第三方依赖许可声明详见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)。
