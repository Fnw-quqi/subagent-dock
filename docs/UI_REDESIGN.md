# `subagent-dock` 前端重构与体验升级规格说明书（Powertools 对标版）

> **关联文档**: [docs/PRD.md](./PRD.md) §5  
> **定位**: 将前端体验升级正式纳入 `subagent-dock` 核心优化目标，全面借鉴 `agy-powertools`（MIT）与 `shadcn/ui` 成熟生态，用现成工业级开源组件替代手写原生样式，彻底消除类名脱节、原生裸控件与增量快照覆盖缺陷。

---

## 1. 现状诊断与根因归档（v0.1.0 基线）

通过对 `src/ui/client/`、`src/core/orchestrator.ts` 与 `dist/ui/dashboard.html` 的全量审计，定位出导致 v0.1.0 界面粗糙及数据异常的五大根因：

1. **样式表与 TSX 组件类名严重脱节（Split-Brain CSS）**：`styles.css` 与 `app.tsx` / `monitor-view.tsx` / `settings-view.tsx` / `inspector-drawer.tsx` 存在 40+ 处类名不一致（如 `.sd-btn`、`.sd-topbar-status`、`.sd-setting-field` 等未定义），导致品牌标题退化为浏览器默认蓝字下划线链接，`<input>`、`<select>`、`<button>` 暴露为未美化的系统原生表单控件。
2. **增量快照覆盖历史任务缺陷（Delta Wipeout Bug）**：`orchestrator.appSnapshot({ since_version })` 在增量轮询时仅返回版本变更后的差量 `jobs`，而前端 `DashboardStore.acceptSnapshot()` 直接用差量数组覆盖了整个 `snapshot.jobs`，导致打开面板 5 秒后第 2 次轮询即清空任务列表（出现顶部 KPI 显示「任务总计 8」但下方显示「暂无子代理任务」的矛盾现象）。
3. **快照摘要字段缺失**：账本 `JobRecord` 已持久化 `created_at`、`started_at`、`ended_at` 与 `usage`（输入/输出/总 Token），但 `orchestrator.summary()` 组装 `JobSummaryView` 时未透传上述字段，且遗漏了 `duration_ms` 计算，导致前端无法展示真实耗时与时序图表。
4. **零浏览器存储下的外观配置丢失**：受 MCP App 与安全门禁约束，前端禁止访问 `localStorage` / `cookie`，而 `UiSafeConfigSchema` 仅持久化了 `language`，未保存主题与动效偏好，每次重开侧边栏均会重置外观。
5. **版心、信息架构与色调割裂**：旧版顶栏堆砌了连接文本与两个原生下拉框，主区缺乏居中留白版心，且 `Warm Paper` 暖黄米色/紫色调与 Antigravity 2.0 宿主及 Powertools 清爽的冷灰纯白（Zinc）视觉体系存在割裂感。

---

## 2. 技术底座与“少造轮子”选型

在严格遵守 **离线单文件 HTML（零外部 CDN、`CSP: default-src 'none'`、零 `localStorage`/`sessionStorage`/`indexedDB`/`cookie`）** 与 **双宿主传输（AGY `ui://` `@modelcontextprotocol/ext-apps` + 本地浏览器 HTTP/SSE）** 的前提下，采用成熟 React 开源组件栈：

| 层级 | 选型方案 | 复用收益与体积边界 |
| :--- | :--- | :--- |
| **视图框架** | **React 19** (`react`, `react-dom/client`) + `useSyncExternalStore` | 无缝对接现有无框架 `DashboardStore` 与全部官方 Radix / shadcn 组件 |
| **样式引擎** | **Tailwind CSS v4**（构建期编译内联至 `<style id="sd-styles">`） | 彻底消灭手写 CSS 类名漂移，统一设计令牌、间距与容器查询响应式 |
| **无头交互与组件** | **官方 `shadcn/ui` 体系**（`@radix-ui/react-tabs`、`select`、`switch`、`slider`、`dialog` [Sheet]、`tooltip`、`popover` + `class-variance-authority` + `clsx` + `tailwind-merge`） | 零重复造轮子实现无障碍胶囊下拉框、滑出抽屉、开关、滑块与悬浮提示 |
| **图标体系** | **`lucide-react`**（按需 Tree-shaking 内联 SVG） | 统一线性图标视觉，零外部字体文件请求，100% 兼容严格 CSP |
| **单文件包体门禁** | `MAX_BUNDLE_BYTES` 从 `512 KiB` 调整为 **`1.5 MiB` (`1,572,864 bytes`)** | 远低于 Antigravity `ui://` 官方 `10 MiB` 上限，本地环回/内存加载毫秒级 |

---

## 3. 视觉系统、版心与顶层信息架构

### 3.1 Powertools 同源 Zinc 冷灰纯白 / 深邃暗黑令牌
- **基底与语义色**：摒弃旧版暖黄米色，切换为 `shadcn/ui` 标准 **Zinc 冷灰纯白（Light: `#FFFFFF` / `#FAFAFA` 卡片、`#F4F4F5` 胶囊、`#E4E4E7` 1px 细线边框）与深邃暗黑（Dark: `#09090B` / `#121215` / `#27272A`）**，搭配科技蓝主色（`#2563EB` / `#3B82F6`）、翡翠绿成功色（`#16A34A`）、琥珀色预警（`#D97706`）与绯红错误色（`#DC2626`）。
- **宿主无缝融合**：在 Antigravity `ui://` 且外观设为 `跟随系统/宿主 (system)` 时，自动桥接 `@modelcontextprotocol/ext-apps` 下发的 `--color-background-*`、`--color-text-*`、`--color-border-*` 与 `--font-sans`；手动指定 `light` / `dark` 时优先应用用户显式覆盖。
- **数据排版**：所有数值、耗时、Token、百分比统一启用 `tabular-nums`（等宽数字对齐）。

### 3.2 双态自适应版心与极简顶栏
- **居中留白版心**：在全屏页面（AGY 左侧栏 `global` 入口及浏览器 `sadock ui`）采用 **`max-width: 1040px`** 居中容器与充裕呼吸留白；在 AGY 右侧分屏窄边栏（`aux_pane`，容器宽度 `< 720px`）下通过 CSS `@container` 自动流式铺满并折叠次要列。
- **极简顶栏（Header Bar）**：
  - **左侧**：柔和底色品牌图标徽章 + 加粗 **Subagent Dock** 标题 + 实时连接状态呼吸圆点（悬停 Radix `Tooltip` 展示当前模式：`AGY ui:// 增量轮询` 或 `127.0.0.1 SSE 实时流` 及快照版本号）。
  - **右侧**：**四栏胶囊分段导航（`概览` / `任务事件` / `通道与引擎` / `设置`）** + **圆形刷新图标按钮**。原顶栏裸露的「语言」与「外观」下拉框统一收拢至 `设置 -> 常规与外观`。

---

## 4. 四大核心视图设计规格

### 4.1 概览（Overview）—— 对标 Powertools「概览」看板
1. **顶部时间窗口与引擎胶囊栏**：自定义圆角胶囊 `Select` 切换统计时间窗口（`近 24 小时` / `今日` / `近 7 天` / `全部记录`）与引擎过滤（`全部引擎` / `DSH` / `Codex`），右侧附时间跨度副标题。
2. **三张带微缩趋势线（Sparkline）的 KPI 卡片**：
   - **并发槽位（Active Slots）**：大号 `active / max` 数字、右上角柔和图标徽章、12 槽位矩阵指示点 + 排队数拆解。
   - **任务执行（Total Jobs）**：窗口内总任务数、`• 成功  • 失败  • 运行中` 圆点语义拆解 + 底部平滑 SVG 面积趋势线。
   - **累计 Token（Token Usage）**：紧凑单位格式化（如 `100.65K` / `1.42M`）、输入/输出 Token 拆解、单任务均耗 Token + 底部平滑 SVG 面积趋势线。
3. **调度与用量热力图（Activity Heatmap）**：右上角分段胶囊切换 `任务数` / `Token` / `耗时`，以圆角方块热力矩阵呈现时间分桶活跃度，悬停 `Tooltip` 展示分桶精确明细。
4. **模型与通道健康时间线（Health Timeline）**：按活跃模型/通道横向排列圆角状态色块（绿=成功、黄=退避/重试恢复、红=硬错误/熔断、灰=空闲）与右侧成功率百分比。
5. **当前活跃任务焦点区（Active Spotlight）**：当存在非终态任务（运行中 / 排队 / 退避等待）时，以带流光边框（按用户 `ui.beam_*` 配置渲染）的紧凑卡片置顶展示实时预览行与快捷取消按钮。

### 4.2 任务事件（Jobs）—— 对标 Powertools「请求事件」页
1. **胶囊筛选工具栏**：左侧带放大镜图标的圆角胶囊搜索框（检索任务名、Job ID、Batch ID、模型、通道），右侧依次排列 Radix `Select` 胶囊筛选器：`全部引擎`、`全部通道`、`全部批次`、`全部状态`，有活跃任务时右侧展示两段式确认「全部取消」按钮。
2. **无竖线高密度数据表（窄侧栏自动切换紧凑卡片流）**：
   - 列定义：`时间` | `任务 / 批次` | `引擎 · 模型` | `状态`（圆点语义态 `• 成功` + Tier 只读沙箱徽标） | `尝试 / 耗时`（双行排版） | `输入 / 输出 Token` | `操作`（取消 / 重试 / 恢复）。
   - 空状态：精致居中图标卡片 + 一键复制/了解 `sadock_dispatch` 提示文案（筛选无结果时提供「清空筛选条件」按钮）。
3. **右侧滑出式 `shadcn Sheet` 宽幅详情抽屉**（宽屏 `540px` 右侧滑出，不挤压 `1040px` 主表；窄侧栏自动切换为底部抽屉）：
   - 抽屉头部：任务标题、`job_id` / `batch_id` 一键复制、引擎路由标签、状态徽标与操作按钮（刷新日志、重试/取消、关闭）。
   - 内置四栏二级 `Tabs`：
     - **输出与诊断**：`final_answer` 格式化内容区、规范化错误码释义与原始错误堆栈；
     - **实时日志**：支持自动追尾（Auto-follow）、按 `stdout` / `stderr` / `event` 过滤着色及游标分页「加载更多」的等宽终端视图；
     - **重试证据链**：时间轴展示 `attempts[]` 每轮耗时、`retry_class` 与零副作用正证据（`tool_call_count`、`.zstd` 帧数与 `XXH64` 校验结果）；
     - **变更文件**：展示 `modified_files` 清单；在 AGY `ui://` 宿主下点击文件路径可调用 `com.google.antigravity/toggle-aux-pane`（`tabType: "fileView"`）直接在宿主侧栏预览文件（不支持时优雅回退为复制绝对路径）。

### 4.3 通道与引擎（Channels & Engines）
1. **双引擎探测与沙箱卡片（DSH / Codex）**：展示可用性徽标、探测版本号、发现来源、只读沙箱等级（`Tier 1 硬件级沙箱` / `Tier 2` / `Tier 3 提示词级预警`）、只读解析路径以及 `sadock config set-bin` 一键复制命令盒，支持顶部「重新探测引擎」异步刷新。
2. **通道并发与三态熔断矩阵**：集中展示所有活跃/已配置通道的实时槽位占用条（`active / max_concurrent` + `queued`）、熔断器状态徽标（`正常 Closed` / `半开探测 Half-Open` / `已熔断 Open`）、近期硬错误计数，以及对异常通道的一键「重置熔断」按钮。

### 4.4 设置（Settings）—— 对标 Powertools「设置」页
1. **二级胶囊标签栏 + 右上角即时搜索框**：
   - 二级分组：`常规与外观` | `模型白名单` | `通道与熔断` | `容错与守护进程`。
   - 右侧「搜索设置...」胶囊输入框：输入关键字时跨所有分组即时过滤匹配设置项。
2. **「左文案、右控件」扁平列表行（Row-Based Settings）**：
   - 每行左侧为加粗设置项标题 + 浅灰说明文字，右侧为 `shadcn Switch`、`Select`、`Slider` 或紧凑数值框。
   - **常规与外观**：界面语言（简体中文 / English）、外观模式（跟随宿主 / 浅色 / 深色）、**运行中任务流光动效开关**、**流光配色色板芯片**（`Gemini` / `极光` / `炫彩` / `霓虹` / `主题色` / `琥珀色`）、**流光速度滑块**（`0.5x – 2.0x`）以及**行内实时流光预览条 +「▶ 试用预览」按钮**。
3. **即时生效 + 防抖乐观锁自动保存**：
   - 切换开关、下拉框、滑块时**前端即时生效**，并在后台通过 `350ms` 防抖自动调用 `app_save_config(config_version, patch)` 落盘，顶栏/设置角标展示轻量「已自动保存 / 保存中」状态提示。
   - 新增/编辑多字段的「模型白名单条目」与「通道通配符规则」提供清爽的行内折叠卡片/弹层确认；若并发修改触发 `409 CONFIG_VERSION_CONFLICT`，顶部弹出冲突横幅支持「重新加载最新配置」或「合并变更并重试」。

---

## 5. 向后兼容契约扩展清单

1. **`JobSummaryViewSchema`（`src/shared/schemas/common.ts` & `src/core/orchestrator.ts`）**：
   - 补齐 `duration_ms` 实时计算（终态取 `ended_at - started_at` 或末轮耗时累加，运行中取 `now - started_at`）；
   - 新增可选字段：`created_at?: Timestamp`、`started_at?: Timestamp`、`ended_at?: Timestamp`、`usage?: TokenUsageSummary`。
2. **`UiPreferencesSchema`（`src/shared/schemas/config.ts` & `src/storage/config-store.ts`）**：
   - 在 `UiSafeConfigSchema` 中新增带完整默认值的 `ui` 配置节（旧版无 `ui` 字段的 `~/.subagent-dock/config.yaml` 解析时自动补齐默认值，100% 向后兼容）：
     ```yaml
     ui:
       theme: system          # system | light | dark
       beam_enabled: true     # 运行中/等待中任务流光动效
       beam_palette: gemini   # gemini | aurora | vivid | neon | theme | amber
       beam_speed: 1          # 0.5 ~ 2.0
     ```
3. **`DashboardStore`（`src/ui/client/store.ts`）**：
   - 修复 `acceptSnapshot`：当 `since_version !== undefined` 时按 `job_id` 合并差量任务并按创建时间倒序排列；检测到守护进程 `pid` / `started_at` 变化或手动强刷时自动全量拉取；
   - 支持四栏 `activeTab: 'overview' | 'jobs' | 'channels' | 'settings'`（兼容 `'monitor'` 别名映射至 `'overview'`）；
   - 启动时自动加载 `config` 同步 `language` 与 `ui` 个性化偏好，并提供防抖自动保存队列（单飞串行携带最新 `config_version`，防止连续点击自触发版本冲突）。
