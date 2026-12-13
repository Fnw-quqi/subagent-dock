# subagent-dock (`sadock`)

**简体中文** | [English](./README.en.md)

> **当前状态**：项目骨架初始化阶段（`v0.0.1`）—— 完整产品需求与架构规格书已定稿于 [docs/PRD.md](./docs/PRD.md)，即将进入 `v0.1` 分阶段研发。

**`subagent-dock`**（子代理泊坞）是一款面向 **Antigravity (AGY)**、**OpenAI Codex** 与 **DeepSeek Harness (DSH)** 多栖用户的开源跨平台（**macOS + Windows**）多引擎子代理编排器。

它用 **极简 6 工具 + 全自动服务端容错大脑 + 双态可视化看板**，把零散的本地编码 Agent CLI 收口成稳定、透明、抗限流的高并发子代理调度中枢：

- **极简 6 个正交 MCP 工具**（`sadock_list_models`、`sadock_validate`、`sadock_dispatch`、`sadock_wait`、`sadock_detail`、`sadock_dashboard`）：彻底告别工具膨胀，不占主对话上下文，并预留后续按配置解锁进阶工具组的扩展位。
- **全自动后台容错大脑（规则彻底下沉代码）**：渠道级并发上限与滑窗排队、三态熔断器（闭合 / 打开 / 半开探测）、正向证据零副作用 `429/503` 退避、流假死看门狗、透明自动续跑、完工清单先停进程后复核 SHA256 早退、幂等账本，以及环境变量 `SUBAGENT_DEPTH` 物理防跨宿主套娃硬锁。
- **底层双发动机**：`v0.1` 采用零上游运行时依赖的自研轻量跨平台 **DSH `headless`** 与 **`codex exec`** 双驱动，完整保留硬只读沙箱、每轮沙箱/审批显式约束、流空闲补丁与 Fail-Closed 多帧 `zstd` 归档结构核验；`v0.2` 再隔离引入 [`@enderfga/claw-orchestrator`](https://github.com/Enderfga/claw-orchestrator)（MIT）扩展 `codex app-server`、AGY CLI 等更多官方 CLI。
- **单后台大脑 + 原生中英双语看板**：按需拉起单一本机守护服务（仅绑定 `127.0.0.1`，内存持有 Bearer 鉴权，100% 本地零遥测），AGY / Codex / DSH 三端共享同一并发池与限流状态，宿主重启不断任务；一套单文件前端同时输出 **Antigravity 原生 `ui://` 侧边栏**与**三端通用本机网页 GUI**（含实时监控轻控制与免手改 YAML 的安全可视化设置页）。
- **三端一键安全接入（`sadock setup`）**：零软链接真实文件复制、保格式补丁写入与自动备份、同步写入 `180s` 宿主超时防止中途截杀，且 DSH 严格仅挂 `desktop` 模式防止递归。

## 环境要求

- **Node.js >= 22.15.0**（推荐 Node 24 LTS；`node:zlib` 逐帧 zstd 解码 + 自研 Fail-Closed 帧结构与校验和核验）
- **macOS** 或 **Windows**
- 本机已安装至少一款受支持的 Agent CLI（DeepSeek Harness `dsh` 和/或 OpenAI `codex`）

## 版本规划

- **`v0.1`（精悍首发）**：Mac / Windows 单后台大脑、DSH `headless` + Codex 双发动机、6 个正交 MCP 工具、CAS 原子容错状态机、双语 AGY `ui://` 侧边栏 + 通用本机网页 GUI（监控轻控制 + 可视化配置页）、`sadock setup` 三端安全安装。
- **`v0.2`（生态扩展）**：隔离引入 `claw-orchestrator` 接入可选 `codex app-server`、AGY CLI 与更多编码 CLI（Claude Code / OpenCode / Grok）、推进 Codex 桌面生态与 DSH Cordis 原生侧边栏壳、按配置开放进阶工具组。

完整架构设计、状态机定义、安全红线与工具契约请阅读 [docs/PRD.md](./docs/PRD.md)。

## 开源协议与致谢

本项目采用 [MIT 协议](./LICENSE) 开源。

衷心致谢底层依赖与开源社区贡献，包括 [`@enderfga/claw-orchestrator`](https://github.com/Enderfga/claw-orchestrator)（MIT）。完整第三方许可声明见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)。
