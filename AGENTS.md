# 仓库工程规范（`subagent-dock`）

本仓库为**公开开源仓库**（MIT 协议）。所有在此工作区内协作的编程代理（Antigravity、Codex、DeepSeek Harness 等）必须严格遵循以下规范，并在启动变更、准备提交、更新文档或筹备发版时**主动引导维护者**按标准开源社区流程推进。

---

## 1. 开源隐私与中立性（硬规则）

严禁将当前环境、Shell 或宿主配置中的任何个人或本机上下文泄漏到受跟踪文件（源码、UI 预设、国际化文案、注释、文档、提交说明或测试夹具）中：

- **禁止密钥与内网地址**：严禁提交 API Key、令牌、密码、私钥或私网/内网 IP 地址。
- **禁止本机路径与真实用户名**：测试中统一使用 `os.tmpdir()` 或隔离临时目录；文档与示例仅允许使用显式虚构路径，例如 `/Users/example/project` 与 `C:\Users\example\project`。
- **禁止私有渠道/中转商名与内部模型代号**：统一使用中性、通用的匿名占位符，例如 `provider-a`、`relay/*`、`fragile-relay/*`、`model-a` 与 `sk-example-not-real`。
- **保持中立的用户体验**：内置 UI 默认项、预设模板与文档示例必须面向全体社区用户，不绑定特定个人环境或私有服务商。
- **公开安全的 Git 身份**：在首次提交/推送或将仓库转为公开前，主动提醒维护者核对 `git config user.email` 是否为公开安全地址（推荐启用 GitHub 的 noreply 邮箱：*Settings → Emails → Keep my email addresses private*）。

---

## 2. 分支、提交与发版卫生

- **保持 `main` 干净且随时可发布**：不要将大型、不相关或未收尾的改动直接堆叠在 `main` 上。在 `main`（或脏工作区）开展非琐碎开发时，建议切出短生命周期分支（如 `feat/<topic>`、`fix/<topic>`、`docs/<topic>`、`refactor/<topic>`、`chore/<topic>`）。
- **约定式提交（Conventional Commits）**：使用清晰、带作用域的中文提交信息，格式为 `type(scope): 中文描述`（例如 `feat(ui): ...`、`fix(engines): ...`、`docs(skill): ...`、`chore: ...`）。
- **单一职责与语义化版本（SemVer）纪律**：每次提交或 PR 仅聚焦一项内聚改动；不要将重大新特性静默塞入已冻结的发布版本，切新版本时按 SemVer 规范升级版本号。
- **收尾自检与人工确认后再提交/推送**：结束前必须检查 `git status --short` 与 `git diff --stat`，确认无多余临时文件、异常文件权限或无关改动。除非维护者明确要求，AI **严禁自动执行 `git commit` 或 `git push`**——应汇报变动摘要与建议中文提交文案，交由维护者审阅后手动提交。

---

## 3. 验证命令、双语文档同步与语言规范（完成定义 DoD）

### 必跑验证门禁
- **提交 / 合并 / 发版前必跑**：
  ```bash
  npm run typecheck
  npm run build
  npm test
  ```
- 修改 `package.json`、`scripts/`、`skills/` 或构建产物时，还须执行 `npm pack --dry-run`，核验打包清单已排除 `src/` 与 `test/`，且 `dist/` 产物中不含任何构建机本地绝对路径。

### 中文优先（内外有别）语言规范
- **文档与注释**：`README.md` 为简体中文主档（同步维护英文副档 `README.en.md`）；仓内工程文档（`AGENTS.md`、`docs/`）与源码内部逻辑/防坑注释优先使用中文（保留专业英文技术术语）；双语技能文件（`skills/subagent-dock/SKILL.md`）采用「中文 / English」中文在前。
- **Git 提交**：遵循 `type(scope): 中文描述`（如 `feat(ui): ...`、`fix(engines): ...`、`docs(skill): ...`），AI 不自动执行 `git commit` / `git push`，收尾汇报变动摘要与建议中文提交文案。
- **代码与协议边界**：代码标识符、Zod/MCP 协议字段、错误码与跨平台 CLI 报错信息保持英文（或既定双语帮助输出），确保工具链与协议层跨平台一致。

### 文档同步要求
- **双语 README 同步**：凡涉及 CLI 命令、参数标志、宿主集成、UI 架构或文档声明的配额/限额变更，必须在同一改动中**同步更新** `README.md`（简体中文）与 `README.en.md`（英文）。
- **未发布包不提前宣称**：在对应版本正式上线包仓库之前，不得将尚未发布的注册表安装命令（例如 `npm install -g subagent-dock`）写成首选已验证安装方式；应明确标注待发布状态或以源码安装为主。
- **第三方声明同步**：引入任何第三方开源项目的代码、内嵌逻辑或需署名的设计资产时，同步更新 `THIRD_PARTY_NOTICES.md`。
- **紧凑技能契约**：保持 `skills/subagent-dock/SKILL.md` 与 6 个核心 MCP 工具严格对齐，并满足 `test/cli-and-pack.test.ts` 强制校验的紧凑双语契约。

---

## 4. 项目专属架构与安全不变量

- **运行环境与跨平台兼容**：Node.js `>= 22.15.0`（ESM，`"type": "module"`），面向 **macOS + Windows** 双平台（见 `.github/workflows/ci.yml`）。避免仅适用于 POSIX 的假设，妥善处理含空格路径与符号链接。
- **契约单一真源**：MCP/应用工具与配置 Schema 统一在 `src/shared/schemas/` 中以 Zod 定义，并直接推导 TypeScript 类型，禁止平行维护重复类型定义。
- **便携离线 UI 产物**：看板必须保持单文件自包含 HTML 打包形态，零外部 CDN 依赖、严格 CSP，且禁用 `localStorage` / `sessionStorage` / `cookie`；生成的模板产物不得携带构建机本地绝对路径。
- **安全与隔离边界**：
  - 严禁在 MCP 工具返回内容或持久化 URL 中暴露长生命周期鉴权令牌。
  - 保留对回环地址 `Host`/`Origin` 的严格校验（拒绝 `Origin: null`），并对非豁免守护进程接口强制执行 Bearer 鉴权。
  - 严禁通过 HTTP/UI 接口修改可执行二进制路径或启动参数。
  - 严格维持 `sadock setup` / `uninstall` 保障：零软链接、保留原格式的宿主配置补丁、变更前 `0600`（或仅当前用户 ACL）备份以及失败自动回滚。
- **架构与发版门禁**：参见 `docs/PRD.md` 与 `test/release-gates-audit.test.ts`（`v0.1.x` 阶段严禁将 `@enderfga/claw-orchestrator` 加入运行时依赖）。

---

## 5. 上线与发版前检查清单

在将仓库转为公开、打标签发版或执行 `npm publish` 之前，主动引导维护者逐项核验：

1. **仓库干净与 CI 全绿**：工作区无未提交变动，目标改动已推送至 `main`，且 macOS 与 Windows 双平台 CI 均通过。
2. **历史与内容脱敏审计**：对工作区及完整 Git 历史执行扫描，确认无密钥、私有渠道/中转名、本机绝对路径及非预期的私人提交邮箱。*（如需重写 Git 历史清理邮箱或路径，必须在将仓库由私有转为公开**之前**完成。）*
3. **版本号一致**：`package.json`、`package-lock.json`、CLI `--version` 输出与 `README` / Release Notes 版本号完全对齐。
4. **构建、测试与打包门禁**：`npm run typecheck && npm run build && npm test && npm pack --dry-run` 全部无报错通过。
5. **社区门面与安全配置**：完善 GitHub 仓库简介、Topics、开源协议与 Release Notes，并在 GitHub 侧启用 Secret scanning、Push protection 与 Dependabot alerts。
