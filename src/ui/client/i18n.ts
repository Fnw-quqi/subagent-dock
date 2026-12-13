import type {
  AppJobActionType,
  BreakerState,
  DashboardTab,
  EngineKind,
  JobFilterStatus,
  JobLogEntry,
  JobStatus,
  PermissionMode,
  ReadonlyTier,
  RetryClass,
  SadockErrorCode,
  SideEffectEvidence,
  TranslateFn,
  TransportConnectionState,
  UiLanguage,
} from './types.js';

type Label = readonly [zh: string, en: string];
type RequiredKey =
  | `status.${JobStatus}`
  | `error.${SadockErrorCode}`
  | `tier.${ReadonlyTier}`
  | `breaker.${BreakerState}`
  | `evidence.${SideEffectEvidence['kind']}`
  | `action.${AppJobActionType}`
  | `tab.${DashboardTab}`
  | `filter.${JobFilterStatus}`
  | `conn.${TransportConnectionState}`
  | `engine.${EngineKind}`
  | `log.${JobLogEntry['stream']}`
  | `retry.${RetryClass}`
  | `permission.${PermissionMode}`;

// Keep zh-CN and en paired side-by-side so no key can ever ship in only one language.
const labels = {
  'app.title': ['Subagent Dock', 'Subagent Dock'],
  'app.subtitle': ['多引擎子代理调度台', 'Multi-engine subagent dashboard'],
  'app.navigation': ['主导航', 'Main navigation'],
  'app.monitor': ['实时监控', 'Live monitor'],
  'app.settings': ['可视化设置', 'Settings'],
  'app.language': ['语言', 'Language'],
  'app.theme': ['外观', 'Theme'],
  'app.system': ['跟随系统', 'System'],
  'app.light': ['浅色', 'Light'],
  'app.dark': ['深色', 'Dark'],
  'app.refresh': ['刷新快照', 'Refresh snapshot'],
  'app.updatedAt': ['更新于 {time}', 'Updated at {time}'],
  'app.version': ['版本 {version}', 'Version {version}'],
  'app.daemon': ['本机守护进程', 'Local daemon'],
  'app.web': ['本机网页端', 'Local web'],
  'app.agy-mcp': ['AGY 侧边栏', 'AGY MCP app'],

  'language.zhCN': ['简体中文', '简体中文'],
  'language.en': ['English', 'English'],

  'host.agy': ['AGY 侧边栏 (ui://)', 'AGY Sidebar (ui://)'],
  'host.web': ['本机网页 (127.0.0.1)', 'Local Web (127.0.0.1)'],

  'auth.title': ['连接本机守护进程', 'Connect to local daemon'],
  'auth.description': ['输入一次性启动口令以解锁控制台会话。', 'Enter a one-time launch code to unlock this dashboard session.'],
  'auth.expiryHint': ['一次性启动口令有效期为 60 秒，验证后立即失效，访问凭证仅驻留内存。', 'One-time launch codes expire in 60 seconds, redeem once, and keep credentials strictly in memory.'],
  'auth.hint': ['请直接打开终端输出的最新启动链接，或在下方粘贴备用启动口令。', 'Open the latest launch link printed in your terminal, or paste the fallback launch code below.'],
  'auth.code': ['启动口令', 'Launch code'],
  'auth.launchCode': ['一次性启动口令', 'One-time launch code'],
  'auth.placeholder': ['粘贴 sadock ui 输出的启动口令', 'Paste launch code from sadock ui'],
  'auth.submit': ['验证并连接', 'Verify & connect'],
  'auth.needs_code': ['需要一次性启动口令', 'One-time launch code required'],
  'auth.exchanging': ['正在核验启动口令…', 'Verifying launch code…'],
  'auth.authenticated': ['已通过内存鉴权', 'Authenticated'],
  'auth.error': ['口令验证未通过，请在终端重新运行 sadock ui 获取新口令。', 'Verification failed. Run sadock ui in your terminal for a fresh launch code.'],
  'auth.expired': ['会话凭证已失效，请输入新的一次性启动口令重新连接。', 'Session expired. Enter a fresh one-time launch code to reconnect.'],
  'auth.errorMessage': ['{message}', '{message}'],

  'conn.connecting': ['正在连接…', 'Connecting…'],
  'conn.live_sse': ['实时流已连接', 'Live stream'],
  'conn.polling': ['增量轮询中', 'Polling'],
  'conn.daemon_stopped': ['守护进程已停止', 'Daemon stopped'],
  'conn.disconnected': ['未连接', 'Disconnected'],
  'conn.stopReason': ['停止原因：{reason}', 'Stop reason: {reason}'],
  'conn.reconnect': ['重新连接', 'Reconnect'],
  'conn.reason.idle_shutdown': ['空闲超时自动休眠', 'Idle timeout reached'],
  'conn.reason.shutdown': ['收到关闭指令', 'Shutdown requested'],
  'conn.reason.daemon_stopping': ['守护进程正在退出', 'Daemon is exiting'],

  'offline.title': ['本机守护进程已停止运行', 'Local daemon has stopped'],
  'offline.hint': ['在终端运行下方命令即可重新唤醒守护进程并恢复控制台连接。', 'Run the command below in your terminal to wake the daemon and reconnect.'],

  'feedback.title': ['操作反馈', 'Action status'],
  'feedback.message': ['{message}', '{message}'],

  'tab.monitor': ['实时监控', 'Monitor'],
  'tab.settings': ['设置', 'Settings'],

  'kpi.total': ['任务总数', 'Total jobs'],
  'kpi.jobs': ['任务总计', 'Total jobs'],
  'kpi.active': ['活跃任务', 'Active jobs'],
  'kpi.running': ['运行中', 'Running'],
  'kpi.queued': ['排队中', 'Queued'],
  'kpi.succeeded': ['已成功', 'Succeeded'],
  'kpi.failed': ['已失败', 'Failed'],
  'kpi.cancelled': ['已取消', 'Cancelled'],
  'kpi.slots': ['并发槽位池', 'Concurrency slots'],
  'kpi.slotUsage': ['占用 {active} / {max}', '{active} of {max} in use'],
  'kpi.slotProgress': ['已占用 {active} / {max} 个槽位，排队 {queued} 个任务', '{active} of {max} slots active, {queued} queued'],
  'kpi.channels': ['通道与熔断器', 'Channels & breakers'],
  'kpi.tokens': ['Token 总计', 'Total tokens'],
  'kpi.inputTokens': ['输入 Token', 'Input tokens'],
  'kpi.outputTokens': ['输出 Token', 'Output tokens'],
  'kpi.totalTokens': ['Token 总数', 'Total tokens'],
  'kpi.successRate': ['成功率', 'Success rate'],

  'monitor.search': ['搜索任务名称、ID、模型或通道…', 'Search by job name, ID, model, or channel…'],
  'monitor.emptyTitle': ['暂无子代理任务', 'No subagent jobs yet'],
  'monitor.emptyHint': ['在主会话中调用 sadock_dispatch 派发子代理任务，执行状态、槽位占用与实时日志将在此同步呈现。', 'Call sadock_dispatch in your chat session to launch subagent jobs and follow their live progress here.'],
  'monitor.noMatches': ['没有符合当前筛选条件的任务', 'No jobs match the active filters'],
  'monitor.clearFilters': ['清除筛选条件', 'Clear filters'],

  'filter.search': ['搜索任务', 'Search jobs'],
  'filter.placeholder': ['按任务名称、ID、模型或通道筛选', 'Filter by job name, ID, model, or channel'],
  'filter.status': ['任务状态', 'Job status'],
  'filter.allStatuses': ['全部状态', 'All statuses'],
  'filter.engine': ['执行引擎', 'Engine'],
  'filter.allEngines': ['全部引擎', 'All engines'],
  'filter.all': ['全部', 'All'],
  'filter.active': ['进行中', 'Active'],
  'filter.waiting': ['退避 / 待续跑', 'Waiting / retrying'],
  'filter.succeeded': ['已成功', 'Succeeded'],
  'filter.failed': ['已失败', 'Failed'],
  'filter.cancelled': ['已取消', 'Cancelled'],
  'filter.clear': ['清除筛选', 'Clear filters'],

  'engine.dsh': ['DSH', 'DSH'],
  'engine.codex': ['Codex', 'Codex'],

  'job.title': ['任务列表', 'Jobs'],
  'job.empty': ['暂无任务记录。', 'No jobs recorded yet.'],
  'job.noMatches': ['没有符合筛选条件的任务。', 'No jobs match the active filters.'],
  'job.count': ['共 {count} 个任务', '{count} jobs'],
  'job.name': ['任务', 'Job'],
  'job.id': ['任务 ID', 'Job ID'],
  'job.batchId': ['批次 ID', 'Batch ID'],
  'job.sessionId': ['会话 ID', 'Session ID'],
  'job.status': ['状态', 'Status'],
  'job.engine': ['引擎', 'Engine'],
  'job.model': ['模型', 'Model'],
  'job.provider': ['提供方', 'Provider'],
  'job.channel': ['通道', 'Channel'],
  'job.duration': ['耗时', 'Duration'],
  'job.attempts': ['尝试轮次', 'Attempts'],
  'job.permission': ['权限模式', 'Permission mode'],
  'job.readonlyTier': ['只读隔离等级', 'Read-only tier'],
  'job.preview': ['最新输出预览', 'Live output preview'],
  'job.finalAnswer': ['最终答复', 'Final answer'],
  'job.error': ['错误', 'Error'],
  'job.replayed': ['幂等复用', 'Idempotent replay'],
  'job.actions': ['操作', 'Actions'],
  'job.details': ['查看详情', 'Inspect job'],

  'permission.read-only': ['只读模式', 'Read-only'],
  'permission.workspace-write': ['工作区可写', 'Workspace write'],
  'permission.danger-full-access': ['完全访问（高危）', 'Full access (unrestricted)'],

  'status.queued': ['排队中', 'Queued'],
  'status.running': ['运行中', 'Running'],
  'status.backoff_r': ['限流退避（R）', 'Throttle backoff (R)'],
  'status.auto_resume_a': ['自动续跑（A）', 'Auto-resuming (A)'],
  'status.retry_b': ['瞬态重试（B）', 'Retrying (B)'],
  'status.verifying_manifest': ['校验完工清单', 'Verifying manifest'],
  'status.frozen_by_breaker': ['熔断冻结', 'Frozen by breaker'],
  'status.succeeded': ['已成功', 'Succeeded'],
  'status.failed': ['已失败', 'Failed'],
  'status.cancelled': ['已取消', 'Cancelled'],

  'retry.backoff_r': ['R 路 · 零副作用退避', 'Backoff R · Zero-side-effect'],
  'retry.track_a': ['A 路 · 有进展自动续跑', 'Track A · Progress resume'],
  'retry.track_b': ['B 路 · 瞬态故障重试', 'Track B · Transient retry'],
  'retry.contention': ['会话占用等待重试', 'Session contention retry'],

  'error.message': ['{message}', '{message}'],
  'error.AUTH': ['引擎身份鉴权未通过，请检查对应 CLI 的登录状态或 API 密钥配置。', 'Engine authentication failed. Check the CLI sign-in state or API key configuration.'],
  'error.QUOTA': ['账户可用配额已耗尽，请检查额度余额、切换备用模型或等待配额周期重置。', 'Account quota is exhausted. Check your balance, switch fallback models, or wait for quota reset.'],
  'error.INVALID_REQUEST': ['上游服务拒绝了请求参数，请核对模型名称、推理强度与输入内容。', 'The upstream service rejected the request parameters. Check the model name, effort level, and prompt.'],
  'error.PI_AI_ERROR': ['模型输出发生步骤截断或适配器异常（已触发硬止损，不盲目重试），请查看日志。', 'Model output truncated or adapter failed (hard-stopped without blind retry). Inspect the logs.'],
  'error.CWD_MISMATCH': ['当前工作目录与原会话不一致，请切回原会话目录或重新派发新任务。', 'Working directory differs from the original session. Switch back or dispatch a fresh job.'],
  'error.IMAGE_OFFLOAD_REQUIRED': ['请求包含需先行落盘的图像内容，请将图像转存为本地文件后再提交。', 'Image payload must be saved to disk first before dispatching this job.'],
  'error.NOT_ADOPTABLE': ['目标会话当前无法被接管，请确认会话归属与任务状态。', 'This session cannot be adopted. Verify session ownership and current job state.'],
  'error.RECURSION_BLOCKED': ['已触发物理防套娃硬锁（SUBAGENT_DEPTH 达到嵌套上限），禁止子代理递归派发。', 'Physical anti-recursion lock triggered (SUBAGENT_DEPTH limit reached). Nested dispatch blocked.'],
  'error.ENGINE_UNAVAILABLE': ['本机未检测到可用引擎程序，请检查 CLI 安装并在设置页重新探测。', 'Engine executable is unavailable. Verify the local CLI installation and re-probe in Settings.'],
  'error.RATE_LIMIT': ['触发上游速率限制（429），正在按零副作用证据执行退避等待。', 'Upstream rate limit hit (429). Waiting out backoff cooldown before retrying.'],
  'error.OVERLOAD': ['上游服务高负载繁忙（503），请稍后重试或为通道配置备用模型。', 'Upstream service is overloaded (503). Retry shortly or configure fallback models for this channel.'],
  'error.JOB_TIMEOUT': ['任务总耗时或流空闲看门狗超时，请检查已有进展后决定是否续跑或调大超时阈值。', 'Job duration or stream-idle watchdog timed out. Review progress before resuming or increasing timeouts.'],
  'error.TRANSPORT': ['与引擎或本机守护进程的通信意外中断，请检查进程状态后重试。', 'Communication with the engine or local daemon was interrupted. Check process status and retry.'],
  'error.EMPTY_RESPONSE': ['引擎未返回任何有效内容，请展开运行日志排查输出流。', 'The engine returned an empty response. Inspect the job logs for details.'],
  'error.SERVER': ['上游服务端发生内部故障（5xx），通常属于瞬态抖动，可稍后重试。', 'Upstream server error (5xx). Usually transient; try again shortly.'],
  'error.ORPHAN_LOST': ['守护进程恢复时已无法连接原任务子进程，请先核对已修改文件再决定是否重试。', 'Original child process could not be reattached after recovery. Check modified files before retrying.'],
  'error.SESSION_BUSY': ['目标会话正被另一任务占用，请等待当前执行轮次结束后再试。', 'Target session is locked by another running job. Wait for the active turn to finish.'],
  'error.INVALID_ARGUMENT': ['输入参数未通过校验，请检查字段类型、必填参数与绝对路径格式。', 'Invalid arguments supplied. Check field types, required fields, and absolute path formats.'],
  'error.IDEMPOTENCY_CONFLICT': ['该幂等键已绑定另一组不同请求内容，请更换新的 idempotency_key。', 'This idempotency_key was already used with different input. Supply a new key.'],
  'error.WRITE_SET_CONFLICT': ['可写任务的 write_paths 存在重叠冲突，请确保并发写入路径两两互斥。', 'Writable jobs have overlapping write_paths. Ensure concurrent write directories are mutually exclusive.'],
  'error.CONFIG_VERSION_CONFLICT': ['配置版本冲突（409）：服务端配置已被其他窗口更新，请先核对或合并最新版本。', 'Configuration version conflict (409). Newer settings exist on the server; reload or merge before saving.'],
  'error.FORBIDDEN_UI_BINARY_EDIT': ['安全策略禁止通过图形界面修改可执行程序路径，请在终端运行 sadock config set-bin。', 'Executable paths cannot be edited in the UI for security. Use "sadock config set-bin" in your terminal.'],
  'error.UNAUTHORIZED': ['访问凭证无效或启动口令已过期，请运行 sadock ui 获取新口令。', 'Session token invalid or launch code expired. Run "sadock ui" for a fresh one-time code.'],
  'error.ORIGIN_REJECTED': ['请求来源未通过回环同源校验（仅信任同端口 127.0.0.1），请使用终端生成的本地链接。', 'Request origin failed loopback validation (exact 127.0.0.1 port required). Use the local launch URL.'],
  'error.NOT_FOUND': ['未找到请求的任务或资源，请刷新控制台快照后再试。', 'Requested job or resource was not found. Refresh the snapshot and try again.'],
  'error.CHANNEL_BREAKER_OPEN': ['所属通道处于熔断开启状态，请排查鉴权或配额故障后手动重置，或等待半开探测。', 'Channel circuit breaker is open. Fix auth or quota issues before resetting, or wait for half-open probing.'],
  'error.DAEMON_UNAVAILABLE': ['无法连接本机守护进程，请确认服务正在运行或在终端执行 sadock ui。', 'Cannot reach the local daemon. Ensure it is running or run "sadock ui" in your terminal.'],
  'error.CANCELLED': ['任务已取消，不可逆取消墓碑已写入账本。', 'The job was cancelled and recorded with an irreversible cancel tombstone.'],
  'error.INTERNAL_ERROR': ['守护进程发生内部异常，请查看服务端日志定位原因。', 'An internal daemon error occurred. Check the daemon logs for details.'],

  'tier.1': ['只读 1 级 · 硬沙箱', 'Tier 1 · Hard sandbox'],
  'tier.2': ['只读 2 级 · 计划模式', 'Tier 2 · Soft plan-mode'],
  'tier.3': ['只读 3 级 · 仅提示词', 'Tier 3 · Prompt-only'],

  'breaker.title': ['通道熔断器', 'Channel circuit breakers'],
  'breaker.closed': ['正常', 'Closed'],
  'breaker.open': ['已熔断', 'Open'],
  'breaker.half_open': ['半开探测', 'Half-open'],
  'breaker.recentErrors': ['近期硬错误：{count}', 'Recent hard errors: {count}'],
  'breaker.reset': ['重置熔断', 'Reset breaker'],

  'evidence.title': ['零副作用证据', 'Side-effect evidence'],
  'evidence.rejected_before_turn': ['开轮前已拒绝', 'Rejected before turn'],
  'evidence.archive_verified': ['归档校验通过', 'Archive verified'],
  'evidence.stream_terminated': ['输出流完整结束', 'Stream terminated cleanly'],
  'evidence.none': ['无零副作用证明', 'No zero-side-effect proof'],
  'evidence.toolCalls': ['工具调用次数', 'Tool calls'],
  'evidence.tool_calls': ['工具调用', 'Tool calls'],
  'evidence.frames': ['帧', 'frames'],
  'evidence.verified': ['校验通过', 'verified'],
  'evidence.unverified': ['未通过校验', 'unverified'],
  'evidence.streamComplete': ['输出流完整', 'Stream complete'],
  'evidence.archiveCheck': ['归档完整性核验', 'Archive check'],

  'attempts.empty': ['暂无执行尝试记录', 'No attempts recorded yet'],

  'log.stdout': ['标准输出', 'stdout'],
  'log.stderr': ['标准错误', 'stderr'],
  'log.event': ['调度事件', 'event'],

  'time.ms': ['毫秒', 'ms'],
  'time.seconds': ['秒', 's'],
  'time.minutes': ['分', 'm'],

  'inspector.title': ['任务详情', 'Job details'],
  'inspector.empty': ['点选任意任务以查看执行轨迹、变更文件与实时日志。', 'Select a job to inspect its attempt trail, modified files, and live logs.'],
  'inspector.summary': ['执行概览', 'Overview'],
  'inspector.logs': ['实时运行日志', 'Live logs'],
  'inspector.noLogs': ['暂无日志输出。', 'No log entries yet.'],
  'inspector.loadMore': ['加载更多历史日志', 'Load earlier logs'],
  'inspector.refresh': ['刷新日志', 'Refresh logs'],
  'inspector.refreshLogs': ['刷新日志', 'Refresh logs'],
  'inspector.modifiedFiles': ['已修改文件', 'Modified files'],
  'inspector.noFiles': ['暂未记录到文件变更。', 'No modified files recorded.'],
  'inspector.attempts': ['尝试与容错轨迹', 'Attempt trail'],
  'inspector.attempt': ['第 {attempt} 次尝试', 'Attempt #{attempt}'],
  'inspector.noAttempts': ['暂无尝试记录。', 'No attempts recorded yet.'],
  'inspector.reason': ['触发原因', 'Reason'],
  'inspector.progress': ['已产生进展', 'Progress made'],
  'inspector.evidence': ['零副作用证据', 'Side-effect evidence'],
  'inspector.finalAnswer': ['最终答复', 'Final answer'],
  'inspector.error': ['错误诊断', 'Error diagnostics'],
  'inspector.close': ['关闭详情', 'Close inspector'],

  'action.cancel': ['取消任务', 'Cancel'],
  'action.cancel_all': ['取消全部任务', 'Cancel all jobs'],
  'action.cancelAll': ['取消全部', 'Cancel all'],
  'action.retry': ['手动重试', 'Retry'],
  'action.resume': ['恢复执行', 'Resume'],
  'action.reset_breaker': ['重置熔断器', 'Reset breaker'],
  'action.reset': ['重置', 'Reset'],
  'action.refresh': ['刷新', 'Refresh'],
  'action.close': ['关闭', 'Close'],
  'action.confirmCancel': ['确认取消任务“{name}”吗？', 'Cancel job “{name}”?'],
  'action.confirmCancelAll': ['再次点击确认取消全部', 'Click again to cancel all'],
  'action.confirmReset': ['确认重置通道“{name}”的熔断器吗？', 'Reset circuit breaker for “{name}”?'],
  'action.pending': ['正在执行…', 'Working…'],
  'action.success': ['操作已生效', 'Action completed'],
  'action.failed': ['操作未成功', 'Action failed'],
  'action.done.cancel': ['已发送取消任务指令。', 'Cancellation requested for job.'],
  'action.done.cancel_all': ['已发送取消全部未结束任务指令。', 'Cancellation requested for all unfinished jobs.'],
  'action.done.retry': ['已将任务重新加入调度队列。', 'Job re-queued for execution.'],
  'action.done.reset_breaker': ['通道熔断器已手动重置为正常状态。', 'Channel circuit breaker reset to closed.'],

  'settings.title': ['设置', 'Settings'],
  'settings.subtitle': ['可视化配置多引擎模型白名单、通道限流熔断规则与本机守护进程策略，无需手改 YAML。', 'Configure engine allowlists, channel circuit breakers, and local daemon defaults without editing YAML.'],
  'settings.search': ['搜索设置', 'Search settings'],
  'settings.searchPlaceholder': ['按配置项名称、模型或通道筛选…', 'Filter settings, models, or channels…'],
  'settings.noMatches': ['没有找到匹配的设置项。', 'No settings match your filter.'],
  'settings.general': ['常规', 'General'],
  'settings.appearance': ['界面与外观', 'Appearance'],
  'settings.language': ['界面语言', 'Interface language'],
  'settings.theme': ['配色主题', 'Color theme'],
  'settings.system': ['跟随系统', 'System'],
  'settings.light': ['浅色', 'Light'],
  'settings.dark': ['深色', 'Dark'],
  'settings.configVersion': ['配置版本号', 'Config version'],
  'settings.configVersionValue': ['配置版本：{version}', 'Config version: {version}'],
  'settings.concurrency': ['并发与安全边界', 'Concurrency & safety limits'],
  'settings.resilienceDaemon': ['全局容错、沙箱与守护进程', 'Global Resilience, Sandbox & Daemon'],
  'settings.resilienceDescription': ['管理全局并发池上限、防递归嵌套深度、严格硬沙箱开关、自动续跑配额与守护进程休眠策略。', 'Configure global concurrency limits, anti-recursion depth, strict sandboxing, auto-resume budgets, and daemon lifecycle.'],
  'settings.globalMaxConcurrent': ['全局最大并发数（1–64）', 'Global max concurrency (1–64)'],
  'settings.maxNestingDepth': ['最大子代理嵌套深度', 'Maximum subagent nesting depth'],
  'settings.strictHardSandbox': ['仅允许硬只读沙箱执行只读任务', 'Require strict hard sandbox for read-only jobs'],
  'settings.ledgerRetentionDays': ['本地账本保留天数', 'Ledger retention (days)'],
  'settings.daemon': ['本机守护进程', 'Local daemon'],
  'settings.preferredPort': ['首选监听端口（0 为自动分配）', 'Preferred loopback port (0 = auto)'],
  'settings.idleShutdownMs': ['空闲自动休眠时长（毫秒）', 'Idle auto-shutdown timeout (ms)'],
  'settings.codex': ['Codex 传输驱动', 'Codex transport'],
  'settings.defaultMode': ['默认执行模式', 'Default execution mode'],
  'settings.modeExec': ['单次子进程（exec）', 'One-shot subprocess (exec)'],
  'settings.modeAppServer': ['常驻服务（app-server）', 'Persistent server (app-server)'],
  'settings.autoResume': ['透明自动续跑与重试', 'Transparent auto-resume & retry'],
  'settings.enabled': ['已启用', 'Enabled'],
  'settings.maxTrackARounds': ['A 路有进展续跑轮数上限', 'Max Track A auto-resume rounds'],
  'settings.maxTrackBRetries': ['B 路瞬态故障重试次数上限', 'Max Track B transient retries'],
  'settings.channels': ['通道规则', 'Channel rules'],
  'settings.channelsBreakers': ['通道限流与三态熔断器', 'Channels & Circuit Breakers'],
  'settings.channelDescription': ['按通道名称或通配符配置独立并发上限、流空闲超时、熔断阈值/冷却窗口及降级备用模型。', 'Define per-channel concurrency caps, stream-idle timeouts, circuit-breaker windows, and fallback models.'],
  'settings.fragileRelayPreset': ['一键添加脆弱通道预设：fragile-relay/*（并发上限 2）', 'Add fragile-channel preset: fragile-relay/* (max concurrent: 2)'],
  'settings.channelGlob': ['新增通道匹配规则（支持 * 通配）', 'New channel pattern (supports * glob)'],
  'settings.channelGlobPlaceholder': ['例如 provider/* 或 codex', 'e.g. provider/* or codex'],
  'settings.channel': ['所属通道', 'Channel'],
  'settings.addChannel': ['添加通道规则', 'Add channel rule'],
  'settings.noChannels': ['暂未配置自定义通道规则，当前所有通道均沿用全局默认限流参数。', 'No custom channel rules configured. All channels currently use global defaults.'],
  'settings.reservedChannel': ['该名称属于系统保留标识，请更换其他通道名称。', 'Reserved identifier cannot be used as a channel name.'],
  'settings.channelExists': ['该通道规则已存在，请直接在下方列表中编辑。', 'A rule for this channel already exists below.'],
  'settings.maxConcurrent': ['通道并发上限', 'Channel concurrency cap'],
  'settings.streamIdleTimeoutSec': ['流空闲看门狗超时（秒）', 'Stream idle timeout (s)'],
  'settings.breakerThreshold': ['触发熔断硬错误数', 'Breaker hard-error threshold'],
  'settings.breakerWindowSec': ['熔断滑窗统计周期（秒）', 'Breaker sliding window (s)'],
  'settings.breakerCooldownSec': ['熔断冷却时长（秒）', 'Breaker cooldown (s)'],
  'settings.fallbackModels': ['降级备用模型（英文逗号分隔）', 'Fallback models (comma-separated)'],
  'settings.enginesAllowlist': ['引擎探测与模型白名单', 'Engine Detection & Model Allowlist'],
  'settings.engineDetectionDescription': ['出于安全隔离策略，可执行程序路径在此仅作只读展示；如需指定自定义路径，请复制下方命令在终端执行。', 'For local security, executable paths are read-only in the UI. Copy the CLI command below to configure a custom binary path.'],
  'settings.allowlist': ['模型调度白名单', 'Model dispatch allowlist'],
  'settings.addModel': ['添加白名单模型', 'Add allowlist model'],
  'settings.noModels': ['当前白名单为空，点击右上角“添加白名单模型”以开放子代理调度。', 'No models in the allowlist yet. Click “Add allowlist model” above to enable dispatch.'],
  'settings.model': ['模型标识', 'Model ID'],
  'settings.provider': ['提供方', 'Provider'],
  'settings.displayName': ['展示名称', 'Display name'],
  'settings.maxEffort': ['最高推理强度', 'Max reasoning effort'],
  'settings.engines': ['引擎探测状态', 'Engine detection'],
  'settings.engine': ['引擎', 'Engine'],
  'settings.probe': ['重新探测引擎', 'Re-probe engines'],
  'settings.probing': ['正在探测…', 'Probing…'],
  'settings.available': ['已就绪', 'Available'],
  'settings.unavailable': ['未就绪', 'Unavailable'],
  'settings.resolvedBin': ['已解析可执行路径（只读）', 'Resolved executable path (read-only)'],
  'settings.notDetected': ['未检测到可执行文件', 'Executable not detected'],
  'settings.source': ['发现来源', 'Discovery source'],
  'settings.source.env': ['环境变量', 'Environment variable'],
  'settings.source.config': ['本地配置指定', 'Config override'],
  'settings.source.path': ['系统 PATH', 'System PATH'],
  'settings.source.bundle': ['内置软件包', 'Bundled binary'],
  'settings.source.builtin': ['内置驱动', 'Built-in'],
  'settings.source.missing': ['未检出', 'Not found'],
  'settings.version': ['版本', 'Version'],
  'settings.save': ['保存更改', 'Save changes'],
  'settings.saving': ['正在保存…', 'Saving…'],
  'settings.saved': ['所有更改均已保存', 'All changes saved'],
  'settings.dirty': ['有未保存的更改', 'Unsaved changes'],
  'settings.reset': ['放弃未保存更改', 'Discard changes'],
  'settings.reload': ['重新加载配置', 'Reload configuration'],

  'conflict.title': ['配置版本冲突', 'Configuration version conflict'],
  'conflict.code': ['409 CONFIG_VERSION_CONFLICT', '409 CONFIG_VERSION_CONFLICT'],
  'conflict.message': ['服务端配置已被其他窗口或命令行更新。你的本地草稿仍安全保留，请选择放弃草稿或合并后重新保存。', 'The server configuration was updated elsewhere. Your local edits are still intact—reload the latest file or merge and save.'],
  'conflict.latestVersion': ['服务端最新配置版本：{version}', 'Latest server version: {version}'],
  'conflict.server': ['服务端最新配置', 'Latest server config'],
  'conflict.draft': ['当前未保存草稿', 'Your unsaved draft'],
  'conflict.reload': ['放弃草稿并加载最新配置', 'Discard draft & reload latest'],
  'conflict.reloadLatest': ['放弃草稿并加载最新配置', 'Discard draft & reload latest'],
  'conflict.rebaseSave': ['合并我的修改并保存', 'Merge my edits & save'],
  'conflict.keep': ['继续编辑草稿', 'Keep editing draft'],

  'common.loading': ['正在加载…', 'Loading…'],
  'common.refresh': ['刷新', 'Refresh'],
  'common.retry': ['重试', 'Retry'],
  'common.save': ['保存更改', 'Save'],
  'common.reset': ['重置草稿', 'Reset'],
  'common.confirm': ['确认', 'Confirm'],
  'common.cancel': ['取消', 'Cancel'],
  'common.close': ['关闭', 'Close'],
  'common.add': ['添加', 'Add'],
  'common.remove': ['移除', 'Remove'],
  'common.copy': ['复制命令', 'Copy'],
  'common.copied': ['已复制', 'Copied'],
  'common.yes': ['是', 'Yes'],
  'common.no': ['否', 'No'],
  'common.none': ['无', 'None'],
  'common.unavailable': ['—', '—'],
  'common.unknown': ['未知', 'Unknown'],
  'common.unknownError': ['未识别的错误代码：{code}', 'Unrecognized error code: {code}'],
  'common.error': ['请求异常', 'Error'],
  'common.empty': ['暂无数据', 'No data'],
  'common.loadMore': ['加载更多', 'Load more'],
  'common.search': ['搜索', 'Search'],
  'common.all': ['全部', 'All'],
} satisfies Record<RequiredKey, Label> & Record<string, Label>;

function dictionary(index: 0 | 1): Record<string, string> {
  return Object.fromEntries(Object.entries(labels).map(([key, pair]) => [key, pair[index]]));
}

export const I18N_DICTIONARY: Record<UiLanguage, Record<string, string>> = {
  'zh-CN': dictionary(0),
  en: dictionary(1),
};

const KNOWN_RUNTIME_MESSAGE_KEYS: Readonly<Record<string, keyof typeof labels>> = {
  'Invalid or expired launch code.': 'error.UNAUTHORIZED',
  'Missing or invalid daemon token.': 'error.UNAUTHORIZED',
  'Launch code required': 'auth.needs_code',
  'Missing access token': 'auth.error',
  'Expected the loopback daemon Host.': 'error.ORIGIN_REJECTED',
  'Expected the loopback daemon Origin.': 'error.ORIGIN_REJECTED',
  'Dashboard request failed': 'error.TRANSPORT',
  'MCP app is not connected': 'error.TRANSPORT',
  'Missing response': 'error.EMPTY_RESPONSE',
  'Missing tool result': 'error.EMPTY_RESPONSE',
  'Missing ticket': 'error.EMPTY_RESPONSE',
  'Connection changed': 'error.CANCELLED',
};

export function t(
  lang: UiLanguage,
  key: string,
  params?: Readonly<Record<string, string | number>>,
): string {
  const messages = I18N_DICTIONARY[lang];
  const template = messages[key] ?? messages[key.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase())];
  if (typeof template !== 'string') return key;
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (match, name: string) =>
    Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match,
  );
}

export function createTranslator(lang: UiLanguage): TranslateFn {
  return (key, params) => t(lang, key, params);
}

export function formatStatusLabel(lang: UiLanguage, status: JobStatus): string {
  return t(lang, `status.${status}`);
}

export function formatErrorExplanation(lang: UiLanguage, code?: string): string {
  if (!code) return '';
  return I18N_DICTIONARY[lang][`error.${code}`] ?? t(lang, 'common.unknownError', { code });
}

export function formatRuntimeMessage(lang: UiLanguage, raw?: string | null): string {
  if (!raw) return '';
  const trimmed = raw.trim();
  const mappedKey = KNOWN_RUNTIME_MESSAGE_KEYS[trimmed];
  if (mappedKey) return t(lang, mappedKey);
  const directError = I18N_DICTIONARY[lang][`error.${trimmed}`];
  if (directError) return directError;
  return raw;
}
