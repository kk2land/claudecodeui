# CloudCLI Worker 插件

> **父会话范围：** CloudCLI 的 DSH app provider 已移除，因此宿主只接入 Codex app-server 父会话。
> 插件自身以 Pi、Codex、Codex Magpie（`codex-magpie`）、Antigravity（`agy`）和按启动能力启用的 macOS
> GeminiDock（`geminidock`）执行子任务（agy 由插件直接启动 CLI，不依赖 app provider）。
> DSH 已停止作为 Worker 执行引擎：旧的 DSH Worker、运行、通知、日志与原生数据保留在 SQLite/磁盘原位，
> 但不再出现在任何 Worker 列表、历史分页或通知视图里，也不能新建配置、派发或续接。

支持 Codex app-server 父会话，插件在现有「插件」页签中运行，把父会话拆出的任务交给 Pi、Codex、
Codex Magpie、Antigravity（`agy`）或启用时的 macOS GeminiDock（`geminidock`）子任务执行，并在独立
进程中记录运行、原始事件与结果。插件负责执行与记录；任务拆分、review 和 Git 集成仍由父会话与用户
授权的主代理负责。插件保存主会话维护的 Markdown 计划；启用批任务工具时，另以内置任务账本记录版本、
依赖、验收与产物，并按依赖自动放行就绪任务，但不做 Git 集成。旧宿主或未启用批任务时，仍使用原有
计划与 `worker_start`/`worker_resume` 流程。

## 启用与 skill 部署

插件随 CloudCLI 分发，在插件列表中启用后出现在项目的 Worker 页签。Worker 的自带 skill 位于：

    plugins/worker/skills/cloudcli-workers/SKILL.md

需要让 Codex 发现该 skill 时，由用户把整个目录软链到自己的 Codex skill 目录：

    mkdir -p "${CODEX_HOME:-$HOME/.codex}/skills"
    ln -s /absolute/path/to/cloudcli/plugins/worker/skills/cloudcli-workers \
      "${CODEX_HOME:-$HOME/.codex}/skills/cloudcli-workers"

Pi 或 agy 可将同一个 skill 软链到项目 `.agents/skills/cloudcli-workers`；已有目录或链接也应先核对，
避免覆盖。DSH 的 skill 与全局指令安装入口已随 Worker 执行引擎移除。

宿主不会自动注入、复制或安装这个 skill。目标已存在时保留它，部署时核对并手动处理旧链接或目录。
分流、回退与角色要求见 `plugins/worker/CLOUDCLI-WORKERS.md`。计划、派发和合并后
清理见 `plugins/worker/skills/cloudcli-workers/SKILL.md`。运行对应脚本安装全局引用块：

- Codex：`plugins/worker/install-codex-instructions.sh`，写入 `${CODEX_HOME:-$HOME/.codex}/AGENTS.md`。

脚本只维护 `<!-- cloudcli-workers:start -->` 与 `<!-- cloudcli-workers:end -->` 之间的内容，保留块外原文，
重复运行不重复添加；目录或文件缺失时创建，脚本或文档搬移后重新运行会更新引用路径。脚本仅依赖 POSIX sh，
不部署 skill，也不改动其他配置。

使用 skill 前的正常门槛是上面的全局引用块。通过入口检查后加载 `cloudcli-workers` 技能，
技能只写通过门槛后的做法。仅软链 skill 而没有引用块时按技能内的简短回退处理，
无需先补装引用块。Pi/agy 默认加载全局及项目 `AGENTS.md`，如需仅对某个项目生效，
也可在项目 `AGENTS.md` 中添加对上述文档的引用。

MCP 连接由运行时临时注入，不在用户配置中预置：Codex app-server 通过 CLI `-c` 临时声明 Worker MCP URL
并设 `enabled=false`，无需在 `config.toml` 预置；`thread/start` 与 `resume` 注入专属 owner 凭证，预测线程
不启用 Worker MCP。DSH ACP 父会话注入已随 app provider 一并移除，当前不会发生。
Codex 原生预测 fork 会继承父线程 MCP 且拒绝配置覆盖；启用 Worker 工具的会话明确显示预测暂不可用，
避免预测线程获得父会话的 Worker 凭证。未启用 Worker 的会话继续使用原生预测。
当前服务的 Codex 配置中显式禁用 `cloudcli-workers` 后，宿主不再为该项目会话接入 Worker MCP；
已打开会话的 MCP 请求也会读取当前技能状态并拒绝调用，避免旧工具列表或全局指令继续创建任务。
同名技能存在多个副本时，任一可见副本被显式禁用都阻止接入；重新启用后恢复。该设置不取消已接受的任务，
已有任务仍可在 Worker 页签查看和管理。
决定委派前，若 skill 未启用，或当前会话的 Worker MCP 未启用、未连接、缺少所需工具，主代理应跳过
该 skill 并用普通工具直接完成原任务，不要以「请连接 MCP 后重试」为前提报告阻塞。只有已进入 Worker
委派流程后的持续调用失败才报告具体阻塞；任何情况下都不要绕到 shell、`pi`/`agy` 或复制 runner
启动/管理 worker。

## 使用

按整个用户任务判断，默认委派 CloudCLI Worker。直接处理限于能用已有信息回答、一次明确查询即可确认，或在已知位置
按明确指示做可直接核对的机械修改等极简单任务。需要调研、排查原因、评估影响、选择改法、代码审查或运行测试的任务
都走 Worker，即使只涉及一个文件。难以判定是否极简单时也默认委派。用户明确指定的执行方式和委派范围优先。
查看、续接或取消已有 Worker 使用对应 MCP 工具。

一旦选用 Worker，本次任务的调研、实现、测试、修复等执行性子任务全部交给 Worker；主代理负责需求与
方案决策、拆分调度、review、集成和最终验收。分工覆盖共享接口、串行步骤和收尾修复，依赖就绪后再派发，
不能因为子任务较小、共享文件或正在等待结果而改由主会话执行。集成或验收发现需要改代码时，也交给原
Worker 或后续 Worker。用户明确要求只委派部分工作时，按指定范围执行。

范围明确且可一次验收的任务可用单 Worker 和一条计划记录交接。多条实现线按可独立实现和验收的交付物识别，
各线工作量足够、读写范围可隔离且共享契约可明确时，优先拆给不同 Worker 并行（如不同 provider 或组件）。
强耦合或拆分协调成本更高的任务用单 Worker。共享接口指定唯一负责人，先明确或落地最小契约再放行依赖。

决定委派且满足 skill/MCP 启用条件后，在开始实质工作前调用一次 `worker_context` 确认真实父会话、项目和可用状态。
实施范围取决于调研结果时，可先派发只读调研。同一轮内复用上下文，范围变化或需要恢复上下文时再查。
返回的 `plan` 可用于恢复计划，并须结合实际 Worker 状态核对。
`worker_context` 只返回协调元数据；`settings` 暴露只读启动能力 `geminidockEnabled`，但不包含
`codex.env`、`codex.legacyExtraArgs`、`blockedProjectIds` 或 `codexMagpieExtraArgs`，Codex 配置仅保留
`codex.modelProvider`；完整配置仅保留在受保护 UI `GET /state`、持久化与原生执行路径中，避免把可能含
凭证或代理配置的值送入父模型上下文。MCP `worker_start` 的 `type` 枚举仅在 `geminidockEnabled` 为 true
时包含 `geminidock`；`worker_context({ view: "capabilities" })` 仍只返回 `taskGraph` 等工具能力标志。
每次 `worker_start` 都必须显式选择工作区：

- `worktree`：插件创建隔离 worktree，并在接受请求时解析 Git 基线（默认 `HEAD`）。源目录脏默认拒绝；
  只有明确传 `allowDirtySource: true` 才放行。
- `existing`：在已存在目录（默认项目根目录）中运行。同项目共享目录下，已声明 `writePaths` 相交的
  legacy 与批任务通常按 FIFO 排队（等待不占并发）；不相交的任务、独立 worktree 可并行。若一个写任务
  因另一个父会话在同一逻辑目标项目的主 Git 根目录占用相交写范围而排队，且它满足下文的自动 worktree
  条件，调度会在 owner/paused、并发、AGY 额度与 Magpie profile 等门禁之后把它提升为插件 worktree；
  其余重叠仍留在普通队列/锁路径。停用配置只阻止之后的新建和续接，已接受的运行（含已排队任务）继续。

自动 worktree 提升只适用于 `existing` 主 checkout：有提交、cwd 即顶层仓库根目录、`writePaths` 非空且
全部为仓内相对路径、无原生续接身份，且独占写冲突来自同一逻辑目标项目的另一个父会话（同会话或跨项目
混合冲突不提升）。提升保留 Worker/Run ID，固定当前 `HEAD`，`setup: false`，允许源目录有脏改动但不复制
其暂存/未暂存/未跟踪内容，并在提示词中告知实际 cwd、基线提交、源仓库与排除说明。批任务仅在没有上游
`dependsOn`、同一父会话/项目范围内（跨计划）没有下游消费者、没有 `verificationKey` 且不是 `followUp`
时才符合条件；有上游或下游链接的任务留在 existing 锁/handoff 路径，避免提升后丢弃已验收产物。提升前
先复核目标项目映射、写入路径与任务 preflight，未通过就不创建或变更 worktree；创建后从持久化工作区重新
进入调度选择，重新计算 AGY 额度/模型决定、FIFO 与最终启动前校验，且不会因同一运行再次提升而循环。源
checkout 可检测的绝对/越界/
符号链接越界保持在普通队列；只有新 checkout 才暴露的已提交符号链接越界以 `WORKTREE_WRITE_ESCAPE`
失败，并删除未启动 worktree 或记录实际工作区供 `worker_cleanup` 管理。继续返工保留已提升 worktree，
fresh 返工重新评估提升条件。

本机其它项目通过 `workspace.projectId` 选择（`CLOUDCLI_PROJECTS_FILE` 中已启用的目录 ID），任务的
归属仍是源项目与父会话；目标被列入设置里的 `blockedProjectIds` 时拒绝启动。新建 `worktree` 可显式传
`setup: true`，按目标源仓库的本机预设执行初始化/拷贝/清理并分配端口；不传时保持原有行为。详见下文
「本机跨项目工作区」与「worktree 自动准备」。

`writePaths` 是相对 cwd 的已声明范围，`[]` 表示只读任务，不占用写范围。它只影响调度排队，不构成
OS 文件权限，也不提供文件锁。`worker_start`/`worker_resume` 是异步派发：接受请求（包括进入排队）后立即返回，Worker 在后台继续，
父会话可以接收新的用户提示词。父会话只剩等待 Worker 时，应报告「已派发/后台进行」并结束当前派发回合、
交还输入权，不要用重复 `worker_list`/`worker_wait` 让回合保持 Processing，也不要把已派发
说成验收完成。运行预算提醒与终态由 outbox 自动通知，届时再检查实际进展或验收。`worker_wait` 只在用户明确要求
当前回合同步等待时调用一次，最长 25 秒。`worker_cancel` 取消，`worker_resume` 用原 worker 继续并保留 cwd、home 与原生会话
身份，但创建新的 runId，可显式覆盖模型/effort。

查询或验收时，用户明确要求查看状态才用 `worker_list` 定位；通知到达后按需查一次 `worker_context` 匹配该通知的 worker/run，再按 `runId` 读 `worker_logs` 并核对 diff 与验证证据；已有响应足够就复用，通知 ID 批量
`worker_ack`。证据不足时再增量读取相关日志；局部检查通过后，仅有新改动、失败或未决问题时重跑。

主会话为每次新任务按其主要交付物标注单一 `taskRole`，不根据提示词关键词猜测：`testing`（测试）、
`development`（开发）、`ui_design`（UI 设计）、`plan_research`（方案调研）、`plan_review`（方案审核）、`code_review`（代码审核）。
新建时服务端在这轮输入前加入该角色的短内置职责和回报首句约定，正文按需补充验收信息；交接不必重复角色说明。
角色也是配置倾向，不是硬限制：显式 `configId` 或 `type` 可覆盖，未匹配时回退默认配置。省略 `configId`
时，只在已启用且 `roles` 包含该角色的配置中选择：按配置列表顺序取第一个在当前 `(parentSessionId, projectId,
configId)` 键下仍有并发空位的匹配项，前一个匹配项满载时顺延到后面的匹配项（未受显式 type 或原生选项
限制时可跨引擎）；所有匹配项都满载时在第一个通过额度检查的匹配项按原有 FIFO 排队，不因容量改用不含
该角色的配置（仅当匹配项都因 AGY 额度不可用时才回退后续候选）。默认配置不覆盖排在前面的匹配项。无匹配
或未提供 `taskRole` 时仍用默认配置（若在类型候选中），否则取首个已启用配置。显式 `configId`/`type`
优先，但必须已启用且类型一致；显式 `type` 或原生 model/provider/effort 会锁定候选引擎，不跨引擎溢出。满载
仍按原有 FIFO 排队；省略 `taskRole` 的新建任务发送原提示词，`worker_resume` 保持原配置且不重复注入角色提示；
同一 `requestId` 的幂等重放保持原结果。
同一任务因故障回退到默认配置时，用完整 `worker_context` 的 `settings.defaultConfigId` 作为新 `worker_start` 的
`configId`，传原 `taskRole` 和新 `requestId`，新 Worker 仍会收到原角色的职责与回报指引。
`ui_design` 只负责界面布局、视觉样式和交互设计；技术方案、架构设计、任务拆分和实施计划由主会话完成。
`plan_research` 负责现状调研、可选方案对比并提供事实依据与建议，最终方案由主会话确定。
`plan_review` 只审核主会话已有产物，方案决策与修订仍由主会话负责。方案审核只用于计划阶段形成的整体
方案，不是每次实施改动的前置：进入实施后，修复、需求或契约调整、集成问题由主代理直接协调开发、测试与
代码审核，不自动启动 `plan_review` 做例行补审；只有明确重新进入计划阶段、制定新的整体方案时才再次安排
方案审核。审核交付发现问题时必须给出具体、可执行的调整建议。

每个 run 首次达到软预算（默认 600 秒或 20 步）时生成运行提醒，以 `status: running` 写入 outbox；
此后每隔 `softReminderSeconds`（默认 600 秒）继续提醒，即使 Worker 正在等待没有新事件的长命令。
GeminiDock 没有 JSON 事件流和步骤计数，guardian `started` 只把仍处于 `starting` 的运行切为 `running`，
不会覆盖已取消或终态；没有事件时仍按 `softReminderSeconds` 墙钟时间提醒，不伪造步骤、不改变运行状态，
也不会提前取消正在运行的 Worker。
此前提醒已投递后才能生成下一条，避免忙碌、暂停或投递不确定时堆积通知；运行记录中的 `softReminderSentAt`
表示最近一次提醒时间。父会话空闲且用户队列处理完后，Codex 主代理会收到提醒，提醒本身不会取消任务。
主代理先核对当前 run，再对比上次的交付物、diff 和验证结果；有新有效产出则等待下一次自动提醒。持续无进展、重复检查或方向偏离时，
可在原授权范围内 `worker_cancel` 指定该 Worker、`pause: false`，确认停止后用明确的新提示词 `worker_resume`
同一个 `workerId`，保留原会话、cwd 与已有修改。取消未确认或状态为 `unknown` 时不能续接；反复纠偏无进展时
报告阻塞，不机械重复提示词。批任务的运行中漂移也先 `worker_cancel` 指定实际 `workerIds` 并 `pause: false`，
确认停止后再按当前可用动作处理：`rework` 创建下一尝试并保留 `taskId`，`abandon` 关闭该支线并使下游失效；
两者都不在未确认停止时启动第二个运行。运行结束后，尚未投递的提醒转为 `held`，只自动投递终态结果，已投递的提醒保留记录。

新建和续接默认省略 `timeoutSeconds`，使用对应 Worker 配置的硬超时（默认 600 秒）；
仅需覆盖本轮预算时显式传入，传 `null` 可关闭本轮硬超时，并须说明原因和停止条件。长工作按可验收阶段续接。
交接提示词须约定命令预算：长命令后台执行，单次同步等待不超过 60 秒；测试已报超时但进程未退出时，
停止该任务自己的进程并保留日志。同一失败已在未修改基线上复现后，记录限制并继续剩余交付，不再重复完整测试。

父会话页面提供「当前会话 / 当前项目 / 全部」三种视图，显示 Pi/Codex/Antigravity/Codex Magpie/GeminiDock
占额与排队数（GeminiDock 仅在启动能力启用时出现）、阶段、耗时、软提醒、模型、cwd/worktree、真实原生 ID、
结果和分页事件/stderr 日志。主屏按当前范围显示未结的账本任务及其前置：箭头
从前置指向后续，没有声明依赖的活动旧 Worker 作为独立节点。点节点或整行进入同一任务详情；无运行的任务也可
查看依赖，老 Worker 进入对应运行详情，运行日志按需从历史尝试查看。原运行/历史详情仍显示任务记录的角色，
缺少时显示未指定；新任务表五列不展示角色。设置页按每个 Worker 配置管理启用开关、并发、硬超时和倾向任务；配置
停用后保留模型、角色等内容，重新启用后继续使用。页面只读状态并执行取消、暂停、恢复、清理和
通知重试；不展示宿主认证令牌或 MCP 控制令牌。用户自行配置的 Codex 环境变量可在设置页编辑。
没有会话时禁用会话视图，没有项目时仅保留全部视图。

已批准的任务面板设计沿用现有界面说明：

![任务列表与依赖图](design/worker-task-list.png)

### 运行详情的对话视图

详情页默认显示「对话 | 原始事件 | stderr」三个标签。「对话」由插件在前端把该 run 已有的分页事件解析为
只读行，服务端不新增会话聚合、状态缓存或会话映射：打开后按页串行排空到 EOF 或最新，运行中沿用同一游标
每 1 秒刷新；只有服务端返回 `done` 或 `nextCursor: null` 才算运行结束，仍在运行的空页继续重试而不当作结束。
离开该标签会停止该轮询并释放宿主视图，重新打开时从头读到最新。单页读取失败保留游标、显示简短错误并在同一
1 秒定时器上重试，成功后清除错误。切到「原始事件」或 `stderr` 时保持原有每页 64 KiB 的分页读取与页数行为。

- 用户输入只来自 `GET /workers/:workerId/input?runId`：run 目录的真实 `prompt.md`，排队中回退到已接受的
  prompt，无记录时返回 `prompt: null`。不使用 `taskName` 或当前配置顶替；Pi 对同一输入的日志回显不会重复显示，
  没有输入记录也没有回显时只显示「本次输入记录不可用」。该路由与 `logs` 一样校验 worker 归属和 run 归属。
- 日志读到真正 EOF 后仍没有可读回答（思考行不算回答）时，才把存储的 `finalText` 作为一条 assistant 行交给
  同一个视图渲染，并标注「仅显示存储的运行结果」，不单独渲染结果块，也不在 EOF 前提前显示。
- 宿主可通过可选能力 `mountConversationOutput(container, { provider, messages })` 渲染对话，滚动与
  「跟随最新」由宿主视图负责，插件只上报 `worker.type`，Pi 不会被标成 Codex。旧宿主没有该能力时退回基础
  只读列表并提示「当前宿主不支持对话视图」，「回到最新」行为一致，原始事件与 stderr 诊断不受影响；插件不引入
  裸 markdown 依赖。`.worker-conv-host` 提供固定 320px 高度且自身是唯一滚动容器，宿主视图填满它、不要自建
  第二个滚动容器。
- Pi JSON 模式的 `message_update` 只带 `assistantMessageEvent`（无累计 message）：`text_*`/`thinking_*` 的
  `contentIndex` 决定稳定的 `base:index` 行并按 `delta` 追加，`*_end.content` 与 `message_end` 权威收尾；
  工具用 `toolcall_start`（id/toolName）、`toolcall_delta`（JSON 参数片段，不渲染）、`toolcall_end`（toolCall）
  与 `tool_execution_start/update/end`（args、partialResult、result）合并为同一 `toolCallId` 行，结果优先取
  `content` 文本块而不是整块 JSON。`turn_end`/`agent_end` 的重放消息与 system/developer 角色被忽略。
- Codex 按真实 `item.id` 更新全部可读条目：`agent_message`、`reasoning`、`command_execution`、`file_change`、
  `mcp_tool_call`、`web_search`、`todo_list`，以及 item 级与 turn 级错误；工具输入输出按各条目字段渲染。
- DSH 的 `text` 分块与 step 边界保留行身份，`final` 在 `turn_end` 之后到达时覆盖最后一个 step 的行而不新增
  重复答案；不同 step 的文本各自成行。`thinking` 单独成行，`tool_call`/`tool_result` 按 call id 关联，
  `error` 可读。未知的 init/status/session 事件只保留在原始事件中。

## 计划与验收记录

每个父会话与项目维护一份 Markdown 计划。插件在现有 `worker.db` 中独立保存内容和更新时间，
不在项目工作区写入计划文件。`worker_context` 的 `plan` 首次为 `null`，保存后返回：

    {
      "content": "# 当前目标\n\n- W1：接口待验收\n- W2：依赖 W1，等待产物交接\n",
      "updatedAt": "2026-11-02T00:00:00.000Z"
    }

`worker_plan_save({ content })` 接收非空白字符串，保留 Markdown 原文，替换当前完整计划并返回
`{ content, updatedAt }`。会话与项目身份取自已认证的 owner，调用方不填写；同一父会话重新连接或
更换运行时 owner 后仍可读取原计划，不同父会话或项目相互隔离。

既有协议中，计划记录任务编号与目标、依赖、工作区和修改范围、验收条件、Worker/Run 关联、进度与验收证据及产物交接。
新目标按章节追加，已完成部分保留简短结论。仅在计划调整、派发、验收、阻塞或返工时保存，
无需随每次查询写入。主会话确认前置任务已验收，并确认所需产物实际进入下游 cwd 或基线后，才调用现有
`worker_start` 或 `worker_resume`；请求接受后把实际 Worker/Run 标识写回计划。

Markdown 计划本身只是主会话维护的记录，不是运行状态来源：保存不启动或取消任务、不改变排队、不产生运行通知，
也不自动判断依赖或验收。`completed` 和 `worker_ack` 均不代表验收通过，主会话检查实际 diff 和验证
证据后更新结论。保存与派发均遵守当前模式和授权。

### 批任务账本（可选）

MCP 工具清单同时出现 `worker_task_submit`、`worker_task_update`、`worker_task_snapshot`、
`worker_task_result` 时，先调用一次 `worker_context({ view: "capabilities" })`；`projectWorkers.enabled`
为 false 时直接处理，`capabilities.taskGraph === true` 才使用批任务流程。工具存在本身不确认批支持。
旧工具清单按上一节的计划与 `worker_start`/`worker_resume` 流程执行，需要时用 `view: "compact"`，
并先检查 `projectWorkers.enabled`；不要因为旧 schema 没有 `capabilities` 而让 enabled 门槛失败。
正常新会话在门槛后直接批提交，只在真实恢复、范围变化或缺少配置时查 snapshot 或完整 context。

`worker_task_submit` 以 `planId`、共享的 `baseline`/`constraints`/`checks` 和任务数组原子提交整批任务；
每项含 `taskId`、`taskName`、`prompt`、独立 `acceptance`、`workspace`、`writePaths`，可带
`dependsOn`、`taskRole`、`configId`、`verificationKey`、`gate` 与 `followUp`。`gate` 是启动前的
决策关卡（`{question, options?}`），未解决时任务停在 `TASK_GATE_PENDING` 且不占运行；`followUp`
（`{taskId, version, runId}`）从同计划已成功的原版本创建独立只读追问，自带新 `taskId`，不当作依赖，
也不改动原结果；`gate`/`followUp` 不能与 `verificationKey` 混用。插件按依赖自动放行就绪任务；等待依赖的任务
不占并发，`accept` 后放行下游，`rework`/`abandon` 会使下游失效；`handoff` 只补交同一
`taskId`/`version`/`runId` 的产物和证据，不新建尝试、不使下游失效。验收只针对 `review` 状态
且使用当前 `version`/`runId`；`accept`/`rework`/`handoff`/`abandon`/`reuse` 的语义、CAS 冲突和
`artifacts`（路径与可选 commit，即 handoff 的证据引用；`notes` 是说明，`update` 没有单独的
`evidence` 输入）见 skill 的 workflows。通知携带充分 `evidence` 时，主会话直接核验
实际 diff/产物并做 CAS 更新与 `ack`，正常完成不要求每次读取 result、snapshot 或日志。

批任务的 Markdown 计划只记目标和决定理由（如范围调整、返工原因）；版本、状态、依赖、证据和运行号
由账本管理，`submit`/`ack`/`update` 后无需保存 Markdown。
`worker_task_snapshot` 默认分页返回未结任务；`worker_task_result` 默认摘要，`view: "compact"` 只返回所选尝试的
审阅字段（实际 cwd/产物与结论/验证/证据/原因、解析标志和摘录），`view: "report"` 再额外返回该尝试的逐字
最终文本，`full: true` 取完整历史报告，且与 `view` 同传时优先。`worker_task_update` 可带 `eventId`，在 CAS
成功后就地确认匹配的终态通知（`ack.acknowledged` 说明是否成功；成功后即使该值为 `false`，决策也已生效，
不要重试；仅对实际处理且仍需回执的已核验事件使用独立 `worker_ack`，如旧/已失效终态记录或无匹配 CAS 的
提醒；旧宿主无此字段时仍用独立 `worker_ack`）；带 `view: "compact"` 时只返回 CAS 后的
`taskId`/`version`/`status`/`runId`/`workerId`、`affected` 和实际 `ack`，不附带尝试审阅字段；
账本与插件页的 `/tasks` 面板共用同一数据，面板列表也包含已结任务。共享任务摘要至少含
`planId`、`taskId`、`taskName`、`version`、`status`、`dependsOn`、`workerId`、`runId`、`reason`、
`parentSessionId`、`projectId`；详情为 `{ task, attempts, ... }`，每次尝试按 `runId`/`workerId`/
`version`/`status` 记录，并可带该次的 `question`；列表分页统一为 `{ items, nextCursor }`。通知可带 `taskId`、`version`、
`reason`、`evidence`、`next` 与 `question`，无需从文本解析。摘要另有可选 `gate`、`followUp`、
`startFailures`、`question`、`next` 与 `targetProjectId`。`taskId` 在父会话/项目范围内跨计划稳定：`rework`
接受 `review` 或 `accepted` 并保留同一 `taskId`，只递增版本；新任务才用新 ID。上游变化后已开工的下游
先收尾并进入 `review`，复审新上游版本后对同一 `taskId` 显式 `reuse` 或 `rework`，不要另建任务。

计划随插件实例数据保留，不参与运行日志的到期清理；计划中的历史标识不保证对应 Worker 或日志仍可访问。
保存前须保留仍需跟踪的任务与验收结论。恢复工作流、拆分案例及提示词模板见
[Worker skill](../plugins/worker/skills/cloudcli-workers/SKILL.md) 和
[协作案例与模板](../plugins/worker/skills/cloudcli-workers/references/workflows.md)。

### 批任务协作与阻塞恢复

父会话用 `worker_send({ planId, to: ["api", "ui"], text: "统一使用 v2" })` 给指定任务留言。
`to` 是字符串数组，除任务编号外还支持同计划内的分组选择器：`@all`（全部活动任务）、`@idle`
（已成功待验收或已验收、且没有活跃原生运行的任务，不含排队及自动追问产生的任务）、`@pi`/`@codex`/`@agy`/`@codex-magpie`/`@geminidock`
（按引擎）与 `@worktree:<workerId>`（与该 Worker 实际目录相同；填 Worker 记录 ID，不是任务编号）。
分组只给活动任务留言，发送者始终排除，重叠选择器去重，
返回逐个接收者的投递结果或跳过原因。普通运行中的任务沿用原队列/追加行为；终态任务只能配合
`followUpId` 发起独立只读追问。同一项目、父会话和计划中已派发的任务可以收信。父会话和同计划
Worker 共用以下投递规则；子任务用 `mail.mjs send '<目标>' '<消息>'` 只传一个目标字符串（任务 ID 或
分组选择器，不含 `@idle`），只能发指导消息，不能传数组、发起追问或子派发。

| 接收引擎 | 当前轮次如何接收 |
| --- | --- |
| Codex Magpie | 取得活动轮次 ID 后，通过 `turn/steer` 指定线程和轮次 |
| AGY ACP | 初始化报告 Antigravity 1.5 及以上版本时，向同一活动会话追加 `session/prompt`，每轮最多原生追加一条，后续留言排队查收 |
| GeminiDock | 无原生追加通道；留言入队，在任务检查点领取（CLI 没有实时 JSON 事件流） |
| Codex exec、Pi CLI、尚未就绪或不支持追加的引擎 | 留言入队，在任务检查点领取 |

回执的 `queued: true` 表示插件已记录消息。`delivery: steering` 表示正在追加，`queued` 表示等待领取。
有未领取或等待原生回执的消息时，新消息按发送顺序排队。追加回执返回前，检查点不会提前取走后面的消息。
任务详情的历史尝试和 `worker_task_result({ taskId, full: true })` 显示消息来源与后续状态。
`delivered` 表示引擎确认了对应请求，`read: true` 表示查收命令取到了消息。两者都需要核实验收结果。
明确拒绝的追加退回信箱。投递结果不明时标记 `unknown`，不自动重发。

成功结束时，仍未领取的排队消息合并为一次续接，原尝试标记 `pending_resume`。
续接排队时取消或执行器未能启动，尚未投递的留言、答复和返工说明会保留到下一次手动继续。插件保留任务编号、工作区
和原生会话，递增版本，只通知最后一轮验收。失败、取消和等待答复不会触发自动续接。

插件在每个批任务提示词中提供本轮专用的 `node '…/mail.mjs'` 命令。子任务在切换阶段和交付前运行
`check`，读取未领取消息和同计划的活动任务列表。用 `send '任务ID' '内容'` 给其他活动任务留言，不能发给自己。
用 `progress '进度'` 更新任务详情并同时查收。进度最多 500 字符，留言最多 2000 字符。
命令需要 Node 和本机插件端口。消息不会打断正在执行的工具，普通进度不会唤醒父会话。

遇到必须由父会话决定的问题，子任务以 `WORKER_ASK 是否保留旧字段？` 作为整轮最终回复；也可用结构化
形式 `WORKER_ASK {"question":"用哪个字段名？","options":["displayName","name"]}`。最安全的写法是整段
最终回复只输出这一条指令，后面不要再跟正文；代码块和行内代码里的示例不算提问。旧宿主仍可使用纯文本
形式。
本轮结束并释放并发名额。任务保持 `review`，附带 `attention=waiting_input`，无法直接验收。
问题与选项会出现在任务摘要的 `question` 和通知中。
父会话收到通知后用 `worker_task_update`，带上当前 `taskId`、`version`、`runId` 和对应的 `eventId`，
指定 `action: "answer"`，将答复写入 `notes`。下一版本在原会话和工作区继续，并一并处理提问前尚未领取的排队消息。
若问题带 `options`，`notes` 必须精确匹配其中一个，否则返回 `TASK_INVALID_INPUT`；`answer` 处理运行中的
提问，启动前的决策关卡用 `resolve`（见下节），两者不要混用。
AGY ACP 批任务优先识别明确的提问。没有提问时，单行报告和旧版分行报告按出现顺序取最后一份，历史尝试保留完整原文。
Magpie 会等本轮追加请求的回执再决定是否续接。等待回执期间取消任务也会停止自动续接。
AGY 报告中引用的行内代码示例不会触发提问。追加指令后若收到额度警告或 429，任务会标记为失败，
原报告只保留作历史记录，不能据此验收。原生追加成功后只解析追加后的回复。
代码块和行内代码里的示例不参与验收。`WORKER_ASK` 的识别以最终回复开头为准；为避免歧义，仍建议整段
最终回复只输出这一条指令。收到后任务会等待答复。
追加后除提问外，报告须包含结论、验证和证据三项，缺项时任务以 `STEER_REPORT_MISSING` 失败，需复核。

对有自己运行记录的写任务和独立 worktree，`rework` 默认使用 `mode: "continue"`。
共享目录的只读任务默认使用 `mode: "fresh"`。手动 `continue` 会带上上次尚未领取的留言和本次返工要求。
`fresh` 不会带入旧留言，新建 worktree 也不会复制旧目录的未提交修改。
定向留言、答复和返工要求只发给接收任务。下游只继承已验收报告和明确交接的说明。
只有初次派发可以自动复用其他任务的验证结果，来源也必须是未收到过留言的首轮任务。答复、续接和返工都会实际执行。
续接需要可用的原会话与工作区。续接受阻且决定重新实现时，用 `action: "retry", mode: "fresh"`。

未启动任务出现 `attention=blocked` 时，通知和任务详情会给出原因。相同阻塞持续期间只通知一次。
`retry` 等待本次调度检查完成再返回。若仍有 `attention=blocked`，请查看 `reason`。
此时 `status=ready` 只表示前置任务已验收，尚未启动。
缺少产物时给已验收的上游补交 `handoff`。来自两个独立分支的改动需要先由获授权的集成者准备包含两份提交的基线。
然后对下游调用以下操作。插件会再次核对每项产物，不自行合并分支。
独立 worktree 在派发时记录基线的提交号。即使分支后来移动，重启恢复时仍使用该提交。

```json
{ "taskId": "integration-test", "version": 1, "runId": null, "action": "retry", "baseRef": "integration" }
```

### 决策关卡与独立追问

启动前的选择用 `gate` 声明，任务不会在未解决时启动：

```json
{
  "taskId": "W3",
  "taskName": "迁移 API",
  "prompt": "按交接实现并自测。",
  "acceptance": "契约测试通过，v1 行为有记录。",
  "workspace": { "mode": "existing", "cwd": "/abs/project" },
  "writePaths": ["src/api"],
  "gate": { "question": "保留 v1 兼容层吗？", "options": ["保留一层", "直接移除"] }
}
```

未解决时派发返回/记录 `TASK_GATE_PENDING`，生成阻塞通知，下游保持等待。用当前版本和
`runId: null` 回答：

```json
{ "taskId": "W3", "version": 1, "runId": null, "action": "resolve", "notes": "保留一层" }
```

- 有 `options` 时 `notes` 必须精确匹配其中一项，否则 `TASK_INVALID_INPUT`。
- 同一任务/版本的相同答案幂等；不同答案返回冲突，不覆盖已存决定。
- 解决结果持久化并送入启动提示，重启或 `retry` 后仍保留；`launchDecision` 仍拒绝未解决关卡。
- 未解决关卡不能被重新提交同一 `taskId` 或追问绕过。

独立追问读取已成功任务的冻结报告，是新的只读任务，不是依赖，也不改动原任务：

```json
{
  "taskId": "W4",
  "taskName": "解释 W1 的缓存失效",
  "prompt": "基于冻结报告列出失效触发条件。",
  "acceptance": "结论可追溯到报告，不改代码。",
  "workspace": { "mode": "existing", "cwd": "/abs/project" },
  "writePaths": [],
  "followUp": { "taskId": "W1", "version": 2, "runId": "r-7" }
}
```

账本会核实同计划同范围内该成功版本，冻结原任务标题/结论/验证/证据与必要报告摘录到新任务，
分配新 `taskId`；原任务与已验收结果、下游都不受影响。`followUp` 不进入 `dependsOn`，读写范围仍显式，
必须为 `[]`。终态任务也可通过 `worker_send` 追问，但必须带幂等键 `followUpId`：

```json
{ "planId": "checkout-1", "to": ["W1"], "text": "解释缓存触发条件。", "followUpId": "fu-cache-1" }
```

相同 `followUpId` 与相同请求返回同一新身份；同一键换成不同文字会冲突，不会静默复用；缺键不启动。
`@idle` 为每个匹配任务各建一个独立只读追问，逐项返回新身份或跳过原因；它排除排队任务和自动追问
产生的任务。追问在原执行项目运行，不自动续接可写会话；原 worktree 已清理或不存在时，回退到同一
执行项目的当前根目录作为只读上下文，不新建 worktree，也不重跑初始化。子任务不能用这种方式派发。

### 启动熔断与失败改派

只有原生启动在任何输出/步骤前失败才算“真实启动失败”，按同一任务连续计数。配置错误、工作区准备失败、
反复 pump、排队、配额和执行失败不累计。真实启动失败会作为一次真实尝试保留：任务停在 `review`，
带该次非空 `runId` 和配置历史，不会退回 `ready`。

连续 3 次后任务保持原 `taskId` 并持久熔断，通知给出 `next` 建议；只有在恢复动作上显式传
`reopen: true` 才可继续（`reopen` 是 `retry`/`rework` 的可选字段，不是独立动作）。用 `rework`、
当前 `version` 和失败尝试的非空 `runId`：

```json
{ "taskId": "W2", "version": 3, "runId": "r-9", "action": "rework",
  "mode": "fresh", "reopen": true, "notes": "第三次真实启动失败，显式重开" }
```

不带 `reopen: true` 的第三次失败恢复仍保持阻塞，达到上限后不要自动重试。`rework` 会升版并保留历史；
如果该尝试实际未曾启动，优先 `mode: "fresh"`。`retry` + `runId: null` 只用于尚未派发、没有尝试的
阻塞任务，例如调度阻塞，不用于真实启动失败。

失败后要换配置时，在恢复动作上带 `configId`；`rework` 带 `configId` 会强制 `mode: "fresh"`。
任务编号与提交身份不变，尝试历史记录实际配置。`summary.next` 和失败通知给出可行下一步；
未解决关卡与熔断都不能被复用绕过。

```json
{ "taskId": "W2", "version": 1, "runId": "r-9", "action": "rework",
  "mode": "fresh", "configId": "codex-2", "notes": "执行失败，换配置重做" }
```

### 本机跨项目工作区

`CLOUDCLI_PROJECTS_FILE` 描述本机项目目录；支持的宿主用
`worker_context({ view: "projects" })` 只列已启用目标，把返回的 ID 作为 `workspace.projectId`。

```json
{ "mode": "existing", "projectId": "proj-b" }
```

目标目录来自本机项目注册表；`owner.projectId`、父会话、任务和通知归属仍是源项目/父会话。目标在
`blockedProjectIds` 中时以 `WorkerFailure` 拒绝。调用者先解析目标项目路径再交给工作区解析，作用域不变。
两个任务实际目标路径相同且 `writePaths` 相交时通常串行；仅同一逻辑目标项目中来自不同父会话且
符合自动 worktree 条件的写任务可提升为独立 worktree，其余相交仍串行。跨项目依赖必须交接明确的
已验收产物（路径与提交）；
写任务的提交及内容需能在目标仓库校验，完全无关仓库的提交不能直接当作目标基线。上下文隔离：只有冻结的
已验收报告跨项目，验证缓存按目标项目隔离。只读报告可以跨项目传递；写产物验证规则不放宽。

### worktree 自动准备

只有新建 `worktree` 且显式传 `setup: true` 才启用；不传时保持原行为：

```json
{ "mode": "worktree", "projectId": "proj-b", "baseRef": "main", "setup": true }
```

目标源仓库可在 `<git-common-dir>/info/cloudcli-worker.json` 放置本机预设（从源仓库读取，不从检出内容执行，
不写账本）：

```json
{
  "copy": ["config/local.json"],
  "setup": "scripts/worker-setup.sh",
  "cleanup": "scripts/worker-cleanup.sh",
  "port": true,
  "env": { "NODE_ENV": "test" }
}
```

- `copy` 相对源仓库根目录，在 worktree 创建后复制；源必须是普通文件（不允许符号链接），目标不得已存在，
  且源与目标都必须被 gitignore，否则准备失败。`setup` 在 worktree 中执行，`cleanup` 在移除前执行。
- `env` 只注入初始化/清理脚本，不写入账本。
- 脚本获得 `CLOUDCLI_WORKTREE`、`CLOUDCLI_PROJECT_ROOT`、`CLOUDCLI_WORKER_ID`。
- `port: true` 自动分配空闲 `PORT`，导出给脚本并通过 `workspace.port` 告知任务。
- 显式 `setup: true` 但缺少或配置非法会报错；拷贝/初始化/清理失败会在运行原因中可见，不静默回退。

### 任务面板与旧宿主

任务详情只读展示新增信息：关卡问题/选项/已定答案、追问来源、`startFailures`、`next`、
`targetProjectId`，以及工作区的 `port`/`setup` 状态；这些字段不提供人工面板干预入口。
所有新字段均为可选：旧宿主没有 `view: "projects"`、`gate`、`followUp`、分组选择器或 `followUpId` 时，
按既有门槛与兼容路径处理，不在同一批任务中改用 legacy。字段被拒绝或不受支持时不要按瞬时失败重试，
也不要用 `notes` 伪造关卡；旧宿主仍可用纯文本 `WORKER_ASK`。

## Worker 配置：引擎、启用、角色、并发、硬超时、模型与 Codex 服务

可执行引擎为 `pi`、`codex`、`codex-magpie`、`agy` 和按启动能力启用的 `geminidock`；`dsh` 仅作为历史
存储类型保留，旧的 DSH 行不会显示，也不能再创建配置或运行。用户可以管理多个具名 Worker 配置；首次使用
只创建并启用 `pi-default`（pi default），`defaultConfigId` 为 `pi-default`。Codex、Codex Magpie、agy
以及能力启用时的 GeminiDock 配置由用户按需添加。读取旧设置时只投影受支持引擎：若原默认是 DSH 或没有
可用配置，则使用首个已启用的受支持配置，否则恢复或创建固定的 `pi-default`；不会为 DSH 单独写库、转换
配置或回填历史。每个配置包含 `id`、`name`、`type`、`enabled`、`roles`、`concurrency`、
`hardTimeoutSeconds`、`model`、`effort`；普通 Codex 配置另有 `codex.modelProvider`、`codex.env` 和保留的
`codex.legacyExtraArgs`；`codex-magpie` 配置不带 `codex` 对象，固定使用 Magpie 服务；GeminiDock 配置不
支持 effort、provider 或 API key，模型为自由文本且留空沿用 Gemini.app 当前模型。`id` 在创建时生成，
重命名保持不变；只要该配置已被任何 worker 或 run 历史引用，就不能修改其 `type`。模型的真实能力以
执行器配置为准，插件不虚构未支持的参数。

设置页按实际能力提供新增、复制、拖动排序、删除、设为默认、启停、并发和硬超时编辑，并以整份 `configs`/
`defaultConfigId` 文档原子保存。`configs` 数组顺序就是持久化的路由顺序（`taskRole` 按该顺序取仍有并发空位的匹配项），拖动
排序只是重新保存整份数组，无需额外字段或接口，且不改变 `defaultConfigId`。默认配置必须已启用，且至少有
一个配置启用；停用当前默认配置时界面自动改选配置列表中首个
已启用配置，没有已启用配置时提示并阻止保存；服务端仍校验 `defaultConfigId` 指向已启用配置。删除只移除
配置，历史任务与日志保留，但之后无法再用该配置续接；
仍有排队或运行中任务的配置不能删除。停用只阻止之后的新建和续接，已接受（包括已排队）的运行继续；配置
内容保留，重新启用后继续使用。角色、模型和 reasoning 的修改只影响之后新建的任务；并发修改立即参与排队。

每个配置的 `hardTimeoutSeconds` 默认为 600 秒，正整数表示本轮最长运行秒数，`null` 表示不限时；
设置页留空保存为 `null`。新建与续接均读取该配置当前的值，单次请求显式传入的 `timeoutSeconds` 优先，
续接时不再默认继承上轮时限。配置修改不影响已接受的运行（包括排队任务），请求幂等重放也保留原运行时限。

### Codex Magpie 引擎

`codex-magpie` 是独立的 Worker 配置类型，固定使用 `magpie` 模型服务，模型/effort 来自宿主提供的 Magpie
服务模型目录，不能改用普通 Codex 配置的 `codex.env`/`legacyExtraArgs`，配置本身也不能带 `codex` 对象。
插件懒启动一个所有 Magpie 运行共享的专用 `codex app-server`，启动参数固定 `model_provider="magpie"`、
`thread_unload_delay_secs=0` 和 Magpie 模型目录，并设置 `CODEX_PROXY_BYPASS=1`；每个运行仍记录固定的
`CODEX_HOME`。顶层 `codexMagpieExtraArgs` 是共享的每行 `key=value` 额外 `-c` 覆盖（空白清除，保存时
规范化换行）；共享进程忙碌且 home/extraArgs profile 不同时，新运行保持排队，空闲进程在切换 profile 前
回收。默认设置不会自动创建 Magpie 配置。

### GeminiDock（可选 macOS 引擎）

GeminiDock 默认关闭，仅在 macOS 上配合 Gemini.app 和可用的 `geminidock` CLI 使用，由 CloudCLI 启动环境
控制：

- 仅环境变量 `CLOUDCLI_ENABLE_GEMINIDOCK_WORKER` 严格等于小写 `"true"` 才尝试启用；其他值或未设置时关闭。
- `CLOUDCLI_GEMINIDOCK_PATH` 指定明确可执行文件时必须是绝对路径且可执行；未设置或空白时从 `PATH` 解析
  `geminidock`。
- 明确路径无效，或 `PATH` 中缺失/不可执行时，只禁用 GeminiDock（`geminidockEnabled: false`），其他引擎
  不受影响；GeminiDock 的新建、续接、保存配置和相关操作会明确报错，绝不静默回退到其他引擎。

能力启用后，设置页可添加一个 `type: "geminidock"` 配置，可设名称、自由文本模型、角色、默认配置、启停和
硬超时；模型留空沿用 Gemini.app 当前模型，不支持 effort、provider、API key，也不能带 `codex`/`agy`
配置对象。整份设置文档最多保留一个 GeminiDock 配置（启用或停用都计数）；已存在时新增、复制或把其他配置
切换为 GeminiDock 都会被拒绝，删除后才能重建。GeminiDock 的 `concurrency` 是可在设置页编辑的正整数，
新增或切换为 GeminiDock 时默认为 1，非法值会被拒绝保存。

GeminiDock 的全局并发按本配置的上限判断同一 macOS 用户跨项目、父会话和 CloudCLI 实例的总占用（各实例
建议设置一致），派发前通过继承给 guardian 的编号 `lockf` OS 文件锁占位，锁文件为 macOS
`DARWIN_USER_TEMP_DIR` 下的 `cloudcli-geminidock-worker.lock`（解析失败时回退系统临时目录）。降低上限不会
打断已运行任务。自动角色路由在启动选择时先检查全局占用是否达到上限，未满才预留锁，满载则跳过并尝试后续
匹配配置；显式 `type`/`configId` 请求和续接不预占锁，仍按 FIFO 排队；若发生自动 worktree 提升，则在
提升之后、实际派发前获取 OS 锁，队列等待不占运行硬超时。能力关闭时
仅将 GeminiDock 配置从设置投影隐藏，保存其他设置不会删除库中原行和已保存默认配置，历史运行仍可查看；
关闭期间新建、续接和已排队 GeminiDock 运行都不会派发，重新启用后配置恢复显示。配置自身停用只阻止之后
的新建/续接，已接受（含已排队）的运行继续。`worker_context` 的
`settings.geminidockEnabled` 暴露该启动能力，且 MCP `worker_start` 的 `type` 枚举仅在能力启用时包含
`"geminidock"`。

### 设置结构与兼容投影

`GET /state` 的 `settings` 以 schema 2 的 `configs` 与 `defaultConfigId` 为唯一持久化来源，另含保留天数、
AGY ACP 空闲关闭时间 `acpIdleTimeoutSeconds` 及由服务端管理的软提醒值，以及只读启动能力
`geminidockEnabled`、项目黑名单 `blockedProjectIds` 和顶层 Magpie 覆盖 `codexMagpieExtraArgs`。硬超时通过
`PUT /settings` 中各配置的 `hardTimeoutSeconds` 保存。
`acpIdleTimeoutSeconds` 为有效秒数（默认 `300` 秒 / 5 分钟），优先级为：设置中显式保存的值 > 环境变量
`CLOUDCLI_WORKER_ACP_IDLE_TIMEOUT_SECONDS`（缺失、格式非法或超范围时回退 300） > 默认 300 秒；从未显式保存时
不写入持久化记录，无关设置保存不会把环境变量或默认值落库固化。
顶层 `hardTimeoutSeconds` 只读投影默认配置的时限，不再单独持久化。`concurrency`、`enabled`、`roles`、
`defaults`、`defaultWorkerType`、`codex` 是只读兼容投影：按引擎取 `defaultConfigId` 属于该引擎时的默认
配置，否则取列表中该引擎的第一个配置；某引擎没有配置时 `enabled` 为 `false`、`roles` 为 `[]`、
`concurrency` 为 1、`defaults` 为 null model/effort、`codex` 为空 env/args。`defaultWorkerType` 投影
`defaultConfigId` 的类型。投影包含 `agy`、`codex-magpie`、`geminidock` 与历史 `dsh` 键；旧客户端仍可提交
旧版映射更新，但它只能编辑 Pi、Codex 两个初始固定配置；任一初始配置已被删除时整次更新失败。

首次使用时 `GET /state` 的 `settings` 形状示例（软提醒 600 秒 / 20 步、硬超时默认 600 秒、ACP 空闲关闭默认 300 秒）：

    {
      "schemaVersion": 2,
      "configs": [
        { "id": "pi-default", "name": "pi default", "type": "pi", "enabled": true,
          "roles": [], "concurrency": 3, "hardTimeoutSeconds": 600, "model": null, "effort": null }
      ],
      "defaultConfigId": "pi-default",
      "geminidockEnabled": false,
      "blockedProjectIds": [],
      "codexMagpieExtraArgs": "",
      "concurrency": { "dsh": 1, "pi": 3, "codex": 1, "codex-magpie": 1, "agy": 1, "geminidock": 1 },
      "defaultWorkerType": "pi",
      "enabled": { "dsh": false, "pi": true, "codex": false, "codex-magpie": false, "agy": false, "geminidock": false },
      "roles": { "dsh": [], "pi": [], "codex": [], "codex-magpie": [], "agy": [], "geminidock": [] },
      "defaults": {
        "dsh": { "model": null, "effort": null },
        "pi": { "model": null, "effort": null },
        "codex": { "model": null, "effort": null },
        "codex-magpie": { "model": null, "effort": null },
        "agy": { "model": null, "effort": null },
        "geminidock": { "model": null, "effort": null }
      },
      "codex": { "env": {}, "extraArgs": [] },
      "retentionDays": 1,
      "acpIdleTimeoutSeconds": 300,
      "softReminderSeconds": 600,
      "softReminderSteps": 20,
      "hardTimeoutSeconds": 600
    }

### 状态与历史分页接口

`GET /state?view=overview` 返回 `{ workers, settings, configUsage, agyCooldownUntil, finished, notifications }`：
`workers` 是完整的 `WorkerRecord`，只含 `queued`/`starting`/`running`/`stopping`/`unknown`；`agyCooldownUntil`
是 ISO 截止时间或 `null`；`finished` 是 `{ items: WorkerRecord[], nextCursor }`，`notifications` 是
`{ items: (WorkerNotification & { taskName })[], nextCursor }`。两页各 20 项，分别按结束时间/生成时间与
`id` 降序，`nextCursor` 是不透明字符串或 `null`。`GET /state?view=activity` 仅返回
`{ workers: [{ id, projectId, parentSessionId, latestRun: { status } }] }` 供现有 UI 判定活动状态。
省略 `view` 的旧调用保持原 `WorkerStateSnapshot` 形状。`GET /history?kind=finished|notifications&cursor=...`
返回与 overview 相同的页；两个接口都接受 `projectId`、`parentSessionId` 范围过滤。分页在 SQLite 中按
`LIMIT 21` 的 keyset 查询执行，旧记录缺少时间字段时仍可读取。

规范的 `PUT /settings` 整份替换 `configs`，并在保存前原子校验：`id` 唯一且非空、`name` 非空、`type` 合法、
`enabled` 为布尔值、`roles` 只含任务角色目录中的值、`concurrency` 为正整数、`defaultConfigId` 引用已启用
配置；每项 `hardTimeoutSeconds` 为正整数或 `null`，省略时补为 600 秒。
Pi 的 effort 必须是 CLI 支持的 thinking 级别（`off`/`minimal`/`low`/`medium`/`high`/`xhigh`/`max`），agy 的 effort
必须是 ACP 支持的 `low`/`medium`/`high`/`xhigh`（已持久化配置中同 ID、同引擎且未改动的历史 `max` 允许在保存
其他字段时原样保留，不静默改写；新建或显式改为 `max` 会被拒绝）；若 agy 模型 ID 以 `agy models` 实际公布的
`-low`/`-medium`/`-high`/`-xhigh` 变体结尾，则 effort 必须是同一档或留空，否则保存被拒绝并指出模型与
支持档位。没有这些后缀的 ID 不按名称猜约束，仍可带原生支持的 effort；最终由 CLI 校验。Codex 配置必须带 `codex`
对象，`env` 为字符串到字符串映射，`legacyExtraArgs` 为字符串数组，含 `-C`/`--cd` 的项被拒绝；
`codex-magpie` 配置不能带普通 `codex` 对象；GeminiDock 整份设置最多一个、`concurrency` 必须为 1、`effort`
必须为空且不能带 `codex`/`agy`/provider/apiKey，能力关闭或启动路径无效时保存被拒绝。`blockedProjectIds`
接受字符串数组并修剪去重；`codexMagpieExtraArgs` 每行必须是 `key=value`，空白行清除。任一项非法都会让整次
更新失败且不保存任何字段，但能力关闭时隐藏的 GeminiDock 配置仍会被保留。`retentionDays` 为正整数，省略
时保留原值；`acpIdleTimeoutSeconds` 为
可选的 `1` 到 `2147483` 之间的整数秒，省略时保留已保存值或继续沿用环境变量/默认 300 秒回退，保存后立即应用到
AGY ACP 与 Codex Magpie 共享进程的空闲计时器（沿用原空闲起点，缩短超时可立即回收）；`schemaVersion`
由服务端管理，客户端不提供。前端页面按 `GET /state` 与 `PUT /settings` 响应是否包含 `acpIdleTimeoutSeconds`
判断后端能力：未重启的旧 schema-2 后端缺少该字段时，页面禁用该输入框且不提交该字段，其他设置仍可正常保存，
且不假称空闲时长已保存。

旧版映射更新仍兼容：`concurrency.pi` 必填且为正整数，`concurrency.codex` 可省略并保留原值，`dsh` 键被忽略；
`defaultWorkerType` 只接受 `pi` 或 `codex`；`enabled` 与 `roles` 若提供必须同时包含 `pi`、`codex`，省略则保留；
`defaults` 若提供必须含 `pi`，可含 `codex`，空白字符串按清除处理（已存 `pi-default` 的历史 `max` 原值回传时
保留，显式改为 `max` 拒绝）；`codex`
对象若提供必须同时含 `env` 与 `extraArgs`；同样可选传入 `acpIdleTimeoutSeconds`。旧版 `extraArgs` 中的 `-c model_provider=<id>`（或
`--config=model_provider=<id>`）会被提取为 `modelProvider`，不再留在 `legacyExtraArgs` 中。

旧设置 JSON 在读取时一次性升级为 schema 2：由旧 `concurrency`、`enabled`、`roles`、`defaults` 生成 Pi 与
Codex 初始配置（DSH 配置不参与投影，旧 DSH worker 行原样保留且不显示）；旧 `codex.env` 与 `extraArgs` 生成
`codex-default` 的 env、`modelProvider` 与
`legacyExtraArgs`；旧 `defaultWorkerType` 映射为对应初始配置的 `defaultConfigId`，并补齐提醒、保留天数与
硬超时默认值。通用升级仍为受支持引擎的旧 worker 回填 `configId`/`configName`，并按 run 自己记录的
`spec.json` argv 补齐缺失的 model/provider/effort；DSH 行不参与回填、不被重写；没有证据时保留原 null 而不从当前设置猜测。旧 Codex run 没有可靠
provider 证据时标记 `legacyCodexProvider`，续接时可回退到当前配置的 `modelProvider`。迁移只执行一次，
之后不会重建已被删除的配置，也不会重写历史 run 记录。

已有 schema 2 设置也会在读取时补齐各配置的硬超时：保留配置中已有的秒数或 `null`；缺少该字段时，
沿用旧全局设置中的明确秒数，否则使用 600 秒。旧全局字段随后从持久化记录中移除，历史运行的时限保持不变。

### 模型选择界面

模型与 reasoning 按引擎读取真实目录，并只把目录当作可选建议而不是白名单。DSH 的模型目录与
`GET /catalog/dsh` 接口已随引擎移除，DSH 配置不能再创建。
Codex 使用宿主模型目录；Codex 先从宿主读取模型服务目录，再按服务读取模型列表；Pi 通过插件
`GET /catalog/pi` 直接读取 `PI_CODING_AGENT_DIR`（或 `~/.pi/agent`）下 `models.json` 中 providers 配置的
完整 provider/model 与 reasoning 布尔值；不启动 Pi，不使用凭据，也不执行 `!command`。文件缺失时目录为空。
agy 通过插件 `GET /catalog/agy` 在 Worker 环境中按 PATH 解析已有 `agy` 可执行文件并运行 `agy models`，
只读取原生 ID 与显示名，不修改、安装或登录 CLI。
Codex 卡片顺序为先模型服务、再模型、再 reasoning：切换模型服务会清空该配置已选模型与 reasoning；切换模型
会丢弃新模型不支持的 reasoning。目录接口不可用时卡片显示本地错误与重试，并保留当前配置值；模型或 reasoning
不在目录中时以“（当前已保存）”选项保留，普通保存不会清掉它们。留空表示沿用执行器自身默认。Codex 模型服务
目录与模型列表由宿主全局 Codex home（`CODEX_HOME` 或 `~/.codex`）和环境读取，不随单个配置的 `codex.env`
或运行 home 变化，这是已知范围限制。

agy 的模型目录来自 `agy models`，该命令会访问网络，因此目录只在确实需要时请求：打开已包含 agy 配置的
设置页，或新增/切换出首个 agy 配置；没有 agy 配置时不会启动 CLI。目录按需在 Worker 环境中执行，沿用与
运行相同的 PATH 解析和已清理的环境（不注入、不复制凭据），并设置正常网络超时，不使用 shell 拼接。
模型字段是真正的下拉列表，值为原生模型 ID（例如 `gemini-3.8-flash-low`），标签是 CLI 给出的显示名；
第一项是“默认（沿用执行器）”，选它保存 `null`，表示留空并沿用 agy 自身默认。目录请求失败时，卡片提示
“模型目录读取失败，已保留当前配置值”并提供重试；此时下拉列表仍保留“默认（沿用执行器）”和当前已存模型
（标注“当前已保存”），原值不会被清掉，保存也不会丢失。目录里没有当前已存 ID 时同样以该选项保留。
agy 模型自带 effort（`-low`/`-medium`/`-high`/`-xhigh` 等变体就是固定档位），因此设置页的 Reasoning 是
不可编辑的“默认（随模型）”单项，无论默认模型还是任一目录变体都一样，不再提供档位选择或冲突警告。
保存 agy 配置时推理档位统一回到模型默认并提交 `effort: null`，打开旧配置里保存的显式档位或与模型冲突的
档位也不会显示、不会阻止保存，保存一次即清理。直接通过 MCP 新建/续接仍可显式指定 effort，由原有的
服务端兼容校验决定是否接受；这不改变配置契约，也不做持久化迁移。

Codex Magpie 使用宿主提供的 Magpie 服务模型目录与 reasoning 档位，不读取普通 Codex 模型服务目录；未显式
选择时设置页解析到目录首个模型及其首档 effort，目录不可用时保留当前已存值且不回退到其他服务。
GeminiDock 的模型是自由文本输入，没有本地目录枚举；留空沿用 Gemini.app 当前模型，不提供 effort、provider
或 API key 选项。

Codex `env` 在每次原生 start/resume 时合并到继承环境之上，同名键以设置值覆盖继承值；`{}` 显式清除预填
的 `CODEX_PROXY_BYPASS`。`legacyExtraArgs` 的每个元素是一个独立 argv，不拼接成 shell 字符串，不做引号或
空格解析；空数组表示没有额外参数。`modelProvider` 是独立的模型服务选择，启动时以
`-c model_provider=<id>` 传入。设置页按首个 `=` 分割每行 KEY=VALUE，保留值中的空格和后续 `=`；空 env
文本保存为 `{}`，非法 env 会提示并禁止保存。界面回填以服务端返回的设置对象为准；迁移保留的额外命令行
参数仍用于启动，但界面不再提供额外参数编辑入口。

### 新任务选择与续接

新 worker 的配置选择：显式 `configId` 优先，必须存在、已启用且与显式 `type` 一致；未提供 `configId` 时
只在已启用的配置中路由，显式 `type` 先收窄候选，提供了 `taskRole` 时按 `configs` 列表顺序取第一个仍有
并发空位的角色匹配配置，前一匹配项满载时顺延到后续匹配项（未受显式 type 或原生选项锁定时可跨引擎）；
全部匹配项满载则在第一个匹配项排队，不占用不含该角色的配置，只有匹配项都因 AGY 额度不可用时才沿用
后续候选回退。自动角色路由（未受显式 `configId`/`type` 或原生模型选项锁定）遇到 GeminiDock 全局占用已达
上限，或本服务已预留/正在准备 GeminiDock 锁位时，会跳过该匹配项并尝试后续匹配配置；后续也没有可用匹配时
仍按首个匹配项排队。显式 `type`/`configId` 和新任务的原生选项不会跨引擎跳过，GeminiDock 请求按 FIFO
排队，并在自动 worktree 提升之后、实际派发前获取全局锁位。无角色匹配或未提供 `taskRole` 时回退到类型
候选中的默认配置，不在候选中则取首个配置。
并发空位按 `(parentSessionId, projectId, configId)` 计算，只统计占用中的运行和仍在准备 workspace 的
同键受理，不把已排队或额度冷却中的任务当作占额。`worker_start`
在接受请求时把最终 `configId`、`type`、model、provider、effort 快照到 worker/run（新建 AGY 标记
`nativeProtocol: "acp"`）；之后修改设置不会改变已排队 run 已接受的值，原生启动（ACP 配置或 CLI argv）使用该快照。

新任务的 model/effort 优先级为：请求显式值 > 所选配置的 `model`/`effort` > 执行器原生默认。独立 provider
只有普通 Codex 支持：请求显式 provider > 所选配置的 `codex.modelProvider` > Codex 原生默认；
`codex-magpie` 固定 `magpie` 并拒绝覆盖；其他引擎若显式传入非空 provider，会在幂等重放检查之后以
`PROVIDER_UNSUPPORTED` 拒绝，旧请求的幂等重放仍返回原结果。
Pi 将完整模型 ID 和推理级别分别通过 `--model` 与 `--thinking` 传给 CLI。AGY 通过
ACP `session/set_config_option` 配置模型与推理级别。已知的 `-low`、`-medium`、`-high`、`-xhigh`
模型变体拆为 `model=<base>` 和 `thought_level=<suffix>`，如 `gpt-oss-120b-medium` 这类字面 ID 原样传给模型选项。
GeminiDock 通过 `--model` 传自由文本模型，留空沿用 Gemini.app 当前模型且不接受 effort。保存配置、创建和
续接会校验模型与 effort 冲突。AGY ACP 拒绝 `max`。

`worker_resume` 保持原 worker 类型与 `configId`、cwd、home 和原生会话身份，默认沿用上一次 run 记录的
model/provider/effort，不套用当前配置；显式 model/effort（Codex 还包括 provider）仍可覆盖。旧 Pi 的独立
provider 会折叠进完整模型 ID，并按大小写不敏感的前缀去重。Pi 通过 `--session` 续接原会话文件，
也支持从历史 ACP 运行续接。历史记录按其保存的协议读取。DSH 历史记录
不再展示且只读，续接请求明确以
`WORKER_TYPE_UNSUPPORTED` 拒绝。agy 的模型 ID 原样沿用上一次 run 的记录，不拼接 provider，且无论历史记录是否
带 `nativeProtocol: "acp"`，续接均以 `nativeProtocol: "acp"` 通过 `session/resume` 传入原原生会话 ID（含旧
`conversation_id`）。历史记录不重写，
续接创建新的 runId。
原类型或配置已停用，或 GeminiDock 启动能力关闭时，续接请求保留原配置但按对应启用规则拒绝。Codex 续接
使用记录的 `thread_id` 执行 `codex exec resume --json`，每次仍读取当前配置的 Codex env 与保留的启动参数；
`codex-magpie` 续接固定 provider 为 `magpie` 并沿用记录的 home/thread；GeminiDock 续接使用已记录的
`conv_id` 以 `--conv-id` 传回，显式模型可覆盖但 provider/effort 仍被拒绝，能力关闭时历史保留但不能续接。

## 原生会话保留与清理

插件启动时清理一次 Pi 和 agy 的原生会话，之后每 24 小时清理一次。按文件修改时间计算，只删除超过
3 天的文件，恰好 3 天的仍保留。

- Pi 扫描 `$HOME/.pi/agent/sessions` 和插件数据目录下的 `sessions/pi`，清理其中的 `.jsonl` 会话文件。
- agy 只清理 `~/.gemini/antigravity-cli/conversations/` 顶层中由当前 Worker 实例记录、且属于当前
  CLI home 的 `<UUID>.db`。归属记录独立于运行历史和日志，启动时会从仍存在的旧运行补录。其他 Worker
  实例、外部 CLI 和归属未知的会话会保留。有 `-wal` 或 `-shm` 伴随文件的数据库也会保留。若 HOME 下的
  路径通过符号链接指向别处，则跳过该 agy 目录。
- 旧 DSH 原生会话保留在 `CODEX_DSH_SESSIONS_ROOT`（默认 `$HOME/tmp/codex-dsh-sessions`）和插件数据目录的
  `sessions/dsh`，包括历史 generation 和 `.zstd` 文件。
- Codex 原生会话由宿主按 Codex 最近使用时间与 CloudCLI 最近打开时间中较晚者清理：`exec` 和精准
  Magpie Worker 标记超过 3 天可删，普通交互会话保留 30 天，恰好到期仍保留；仍有 Worker 运行记录引用时
  保护。原生会话清理与日志、运行记录保留默认相互独立。
- GeminiDock 的会话由 Gemini.app 管理；插件只保留各 run 目录中的 `geminidock-state/` 与已核实 `conv_id`，
  不参与原生会话文件清理。

排队、启动、运行、停止中或状态未知的 Worker 引用的会话文件会跳过。Pi 在启动前记录文件路径。agy 从 run
记录的 home 下定位 `conversations`，兼容把 `sessionsRoot` 存为插件占位路径的旧记录。恢复时没有会话身份的
活动 run 会保护其整个会话根目录。`HOME` 缺失时 Pi 依次使用 `USERPROFILE` 和系统用户目录，agy 使用系统用户目录。
清理会跳过符号链接和非会话文件，失败项写入插件日志并在下次清理时重试。插件停用期间暂停清理。

## 并发、排队与去重

并发键为 `(parentSessionId, projectId, configId)`，每个配置默认 3、各自独立计数；GeminiDock 默认 1，
按本配置上限统计同一 macOS 用户跨项目与实例的总占用。
应用会话 ID 已隐含 provider 隔离，父会话、项目与各个配置的额度仍相互独立。`starting`、
`running`、`stopping`、`unknown` 都占用额度；超额请求按 FIFO 排队。同一原生会话只允许一个调用。
start/resume 都要求调用方提供 `requestId` 作为幂等键；相同操作与载荷的重复键返回原 worker/run，不会再次
启动 CLI。同一 `requestId` 用于不同操作或不同载荷时直接拒绝（ID 冲突），不会覆盖原记录。配置的并发
只接受正整数，保存后立即生效；默认配置与模型/reasoning 默认是独立的设置，不改变该并发键。

## 原生 CLI 参数与成功判定

执行器在 PATH 中解析绝对路径后才切换 cwd；以 argv 数组、`shell=false` 启动，不拼接 shell 字符串。
认证沿用现有 CLI 配置，不写入日志、不持久化密钥。

DSH 已停止执行：`prepareLaunch` 对新 DSH 运行返回 `WORKER_TYPE_UNSUPPORTED`，HTTP/MCP 的新派发与已知
ID 的续接也明确拒绝。遗留的排队 DSH 运行不会再进入调度或恢复流程，而是原样留在数据库中；其 Worker、
运行、通知、日志与原生会话不会出现在列表/历史/通知视图，也不会被迁移、回填或补写失败通知。

Pi（新建和续接均使用本机 CLI，每轮运行独立进程）：

```sh
pi -p --mode json --session-dir <插件数据目录>/sessions/pi \
  --session <首次 runId>.jsonl [--model <完整模型 ID>] [--thinking X]
```

- 提示词从 stdin 传入。原生配置和认证来自 `PI_CODING_AGENT_DIR`（默认 `~/.pi/agent`）。
- 续接使用原来的 home、cwd 和会话文件。历史 ACP 记录缺少文件路径时，按原生会话 ID 和工作目录在
  记录的会话目录中查找，并支持 Pi 设置里的 `sessionDir`。确认文件身份后用 `--session` 打开。
- 成功要求进程退出码为 0、会话身份匹配、最终 assistant 的 `stopReason=stop`，并收到
  `willRetry=false` 的 `agent_end` 和 `aborted=false` 的 `agent_settled`。用量来自本轮 JSON 事件。

Antigravity（`agy`，新任务与续接均走 ACP；历史 `stream-json` 日志与旧排队记录保持兼容）：

- **ACP 路径（新建任务与全部 AGY 续接，含历史 `conversation_id`）：**

    agy acp --dangerously-skip-permissions

  - 使用本机 `agy 1.5.16` 实测的 stdio JSON-RPC 2.0 ACP 模式（`initialize` / `session/new` /
    `session/resume` / `session/set_config_option` / `session/prompt` / `session/cancel` /
    `session/close`）。AGY 懒启动一个共享 ACP 进程，跨 owner、项目与 cwd 复用该进程，多会话按 `sessionId` 复用且互不串扰；按独立的 ACP 空闲超时（默认 300 秒）回收。
  - 无头 ACP 无法交互授权，因此继续传入 `--dangerously-skip-permissions` 以允许实现类任务执行工具；该参数
    作用于共享 AGY 进程，不是 OS 沙箱，仍依赖任务工作区与主代理 review。
  - 原生会话身份为 `session/new` 返回的 `sessionId`；续接（包括历史 `--print`/`stream-json` 产出的
    `conversation_id`）均原样通过 `session/resume` 传回，返回不同 ID 或 `cwd` 不匹配时判失败且不覆盖已记录身份。
  - **模型与推理档位（`planAgyAcpConfig`）：** `agy 1.5.16` ACP 将一个目录变体拆为 `model`（base ID）与
    `thought_level`（`low`/`medium`/`high`/`xhigh`，不支持 `max`）。直接把变体 ID 设给 `model` 会回显 base ID，
    因此插件对以 `-low`/`-medium`/`-high`/`-xhigh` 结尾的固定变体（如 `gemini-4-neon-high`）同步拆成
    `model=<base>` + `thought_level=<suffix>` 请求，以严格校验回显且不允许静默降级；模型选项列表中字面自带后缀的
    ID（如 `gpt-oss-120b-medium`）保留原值不剥离。固定变体与显式 effort 冲突，或请求 ACP 不支持的 `max`，会在打开
    会话前直接拒绝。无固定后缀或自定义 ID 原样请求，由 ACP `session/set_config_option` 校验。AGY 不支持独立 `provider`。
  - **输出、成功判定与额度警告归类：** 助手正文从 `session/update` 的 `agent_message_chunk` 文本块拼接。成功要求
    有效 `acp_initialized`、匹配预期 `sessionId`/`cwd` 的 `acp_session`、全部 `acp_config` 校验通过及
    `acp_prompt_result` 的 `stopReason: "end_turn"`。`agy 1.5.16` 触发个人额度上限时会把完整警告
    `⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in ...`
    作为普通助手文本输出并以 `end_turn` 结束。解析器对追加响应末行的完整警告做精确匹配，
    将该轮判为失败并归类 `AGY_QUOTA_REACHED`（保留已核实 `sessionId` 以便后续续接），同时结合原始 JSON-RPC 429
    `RESOURCE_EXHAUSTED` 错误一并提取重置时长写入全局 AGY 冷却期。
  - **本轮用量：** 直接读取本次 `session/prompt` 返回的 `result.usage`（`inputTokens`、`outputTokens`、
    `cachedReadTokens`、`cachedWriteTokens`、`totalTokens`）作为本轮（`scope: "run"`）用量；`totalTokens` 原样
    采用不重算，真实 0 保留，缺失或非法字段保持 `null` 并标记 `partial: true`。
  - agy 的配置目录与会话存储由 CLI 自己管理（本机为 `~/.gemini/antigravity-cli`），插件不注入 home、不复制
    凭据。`conversations/` 下的数据库按[原生会话保留规则](#原生会话保留与清理)定期清理。
- **历史 `--print` / `stream-json` 路径（仅历史日志读取与升级前遗留排队记录）：**
  - 早期非 ACP 运行（`agy --print=<提示词> --output-format stream-json --dangerously-skip-permissions`，基于
    `agy 1.5.14`）的既有事件日志仍由 `parseAgy` 保留读取与恢复（按 `init`/`step_update`/`result`/`denied_actions`
    校验，用量按 `agent_response` step 累加或回退 `result.usage`）；升级前已入队且未标 `nativeProtocol: "acp"` 的
    遗留记录仍走 `prepareLaunch`（保留旧 `--effort` 含 `max`）。新建与续接不再走该路径。

Codex：

- 新启动使用 `codex exec`，续接使用 `codex exec resume --json` 和已记录的原生 `thread_id`。
- 本机 Codex `0.165.0` 的 argv 形状为
  `codex exec --json [额外参数] [显式 model/provider/effort] [resume <thread_id>] -`，通过 stdin 输入提示词。
  `--sandbox`、`--profile`、`--add-dir` 等受支持的 exec 级参数必须放在 `resume` 子命令之前；
  `-C`/`--cd` 不受支持，工作目录由任务工作区控制。
- 每次启动或续接都合并当前所选配置的 `codex.env`，并追加其 `codex.legacyExtraArgs`；`{}`/`[]` 表示没有
  额外环境或参数。每个额外参数单独传入，不拼接 shell 字符串。
- 显式 model/provider/effort 选择优先于 `legacyExtraArgs` 中的同名配置；provider/effort 的 `-c` 以最后值
  为准。provider 未显式给出时使用 run 记录值，迁移来的旧 Codex run 可回退到当前配置的 `modelProvider`。
  已有明确 model 时，插件会从额外参数中移除 `--model <v>`、`-m <v>`、`--model=<v>`、`-m<v>`，再追加唯一
  `--model`；没有明确 model 时保留原参数，避免 Codex `0.165.0` 拒绝重复 `--model`。
- 成功要求：exit 0、原生 `thread_id` 与预期一致、收到 `turn.completed`。流中断出现 `Reconnecting error`
  后仍收到 `turn.completed` 可判定成功；协议无效、ID 不一致或 `turn.failed` 仍失败。
- `turn.completed.usage` 与 rollout 是原生会话累计口径。插件在启动前记录测量基线（新线程为已知全零，
  续接读取可用的 `total_token_usage` 快照与 rollout EOF），成功后按同一口径差分出本次 run 的输入、输出、
  缓存读写与合计。优先使用可信的原生 total；没有可信 native total 时使用同一 run 已确认的 I/O 增量和。
  证据不足时标记 `partial` 或 `scope: "session"`，不把会话累计冒充本次用量。
- 沙箱和审批继承 Codex 原生配置，插件不默认添加危险 bypass 参数。需要时可在保留的启动参数中配置
  `--sandbox workspace-write` 等 exec 级参数。
- 固定首次 run 记录的 home 与 worker cwd；续接不更换 cwd/home，并使用记录的 `thread_id`。当前原生实现用
  `CODEX_HOME` 注入固定 home。

Codex Magpie（`codex-magpie`）：

- 插件懒启动一个专用 `codex app-server`（由 `codex-magpie-guardian` 监护），跨同一 profile 的 Magpie 运行
  复用。启动参数固定包含 `-c model_provider="magpie"`、`-c thread_unload_delay_secs=0`、Magpie 模型目录
  和 Worker skill 配置，并设置 `CODEX_PROXY_BYPASS=1`；固定覆盖放在最后，避免被额外参数改写。每个 run
  的 `CODEX_HOME` 固定记录。
- 顶层 `codexMagpieExtraArgs` 每行一个 `key=value`，作为额外 `-c` 覆盖传给该共享进程，和 run home 共同
  组成进程 profile。共享进程正处理其他 profile 时，新 profile 的运行保持排队；空闲时先回收进程，再按新
  profile 启动。同一 profile 内多个线程可并行执行。
- 续接使用记录的 `thread_id`（线程来源标记 `cloudcli_worker_codex_magpie`）；取消或硬超时只中断当前线程
  与轮次，不影响同进程的其他线程。成功判定、`turn.completed`/`turn.failed` 与用量基线差分沿用 Codex
  app-server 协议。

GeminiDock（`geminidock`，仅启动能力启用时；CLI 不输出 JSON 事件流）：

```sh
geminidock --dir <实际 cwd> --brief <run 目录>/prompt.md --allow-folder-menu \
  [--conv-id <已核实会话 ID>] [--model <模型>] --timeout <分钟>
```

- 新建和续接都把提示词写入该 run 的 `prompt.md` 并作为 `--brief`；`--dir` 始终为实际 cwd。模型省略时
  沿用 Gemini.app 当前模型。`--allow-folder-menu` 是无值开关，新建和续接都固定传一次。`--timeout` 由
  硬超时秒数除以 60 换算为分钟；未设硬超时（`null`）时传
  `5256000` 分钟（约 10 年）以满足 CLI 的正超时要求，而不是真正无限等待。
- 每次运行设置独立的 `GEMINI_APP_RUN_STATE_DIR=<run 目录>/geminidock-state`。上游在
  `tasks/<task_id>-<pid>.json` 写状态，并在当前项目 `.gemini-task/<task_id>/result.md` 写结果；插件读取
  `exit_code`、`status`、`error`、`conv_id`、状态中的 `result_path` 与 stdout 最后一个非空路径。
- `result.md` 必须是当前 canonical cwd 下 `.gemini-task` 内的普通文件（路径与符号链接均不得越出该目录），
  最后非空行必须是 `DONE`（允许外层 Markdown 标记）；插件去掉末尾 `DONE` 后把其余正文作为结果，并要求
  有可核实的 `conv_id`。缺少有效 result 路径、普通文件/目录约束不符、缺少 `DONE` 或 `conv_id` 都以
  `PROTOCOL_INVALID` 失败。
- 退出码 124 或 `status: "timeout"` 归类 `TIMEOUT`，非零退出码或 `failed`/`cancelled` 状态归类失败；
  已取得的部分 `result.md` 正文仍保留作诊断。GeminiDock 不提供用量统计，`usage` 保持 `null`。续接必须
  带已核实的 `conv_id` 并以 `--conv-id` 传回；取消、硬超时、日志清理和插件 worktree 复用普通 Worker 生命周期。

真实的模型与 effort 能力以执行器配置为准；插件不虚构未支持参数。原始事件与 stderr 落盘保存，日志按页
读取。

每个 run 单独保存用量字段 `inputTokens`、`outputTokens`、`cacheReadTokens`、`cacheWriteTokens`、
`totalTokens` 以及 `scope`/`partial`。Pi 从本轮 JSON 消息事件累加用量。AGY ACP 读取
本轮 `session/prompt` 的 `result.usage`。历史运行按保存的协议核对用量，Codex 与 Codex Magpie 按上述
基线差分；GeminiDock 不上报用量，保持 `null`。
未知或未上报的字段保持 `null`，真实 0 仍显示 0，不估算也不裁剪。失败、取消或超时的 run 对已收集用量标记
`partial`，插件重启后无法确认停止的 `unknown` run 同样标记 `partial`，成功结果按已确认的原生数据保存。
UI 对 Codex/Codex Magpie 显示“输入（含缓存）”，对 DSH/Pi/agy/GeminiDock 显示“未缓存输入”，并显示缓存
读取/写入、合计、统计范围与部分统计标记；历史记录缺少范围时显示为未标注。

## 自动唤醒、Stop 与恢复

主会话同一时间只处理一个回合：已开始的回合会先完成，随后用户排队消息按 FIFO 优先，最后才由 Worker outbox
提醒或结果唤醒。用户输入入队或回合完成时立即触发调度，另有约 15 秒的用户队列补充检查。Worker outbox 在父会话
空闲时约 500ms 合并一次通知，忙碌时约每 2 秒重试；这些重试不会抢占或中断用户回合。独立的新用户任务不会
自动 steer 或取消已派发的 Worker。active goal、原生后台任务、queueHeld、stopping、stopFailed 等情况均等候；
其他 worker 仍在运行时可以处理已完成结果。普通 busy 只是延后领取，通知保持 `pending`。用户队列上限仍为 3
条，与 Worker outbox 相互独立，outbox 不占用户队列额度；`chat.send` 与忙碌状态竞态时，消息进入现有持久
队列并返回 `chat_queued`。显式暂停、Stop 或丢失 authority 时，待发通知转为 `held`，必须等用户明确继续
或手工重试，不会被自动唤醒改回 `pending`。MCP 的 `ack` 只表示已收到，不是验收；已通过 MCP 确认的结果会
取消待发通知，领取批次与回执避免重复投递。通知投递失败可在 UI 手工重试。

Codex app-server 在队列没有任何待发消息、且接受新的显式用户回合时，会清除之前 Stop 留下的 `queueHeld`，
让新一轮 Worker 的结果恢复自动回传。有旧排队消息时仍须显式恢复队列；自动回合和查看状态不会解除暂停，
之前已转为 `held` 的 Worker 通知也不会被自动重放。

主会话 Stop 会先封住新任务与自动唤醒，再取消该父会话的排队与运行任务；用户主动停止 app-server 或关闭
Codex 运行时会清理所属 worker，CloudCLI 退出清理全部。关闭浏览器或切换页面不取消任务。主停止或退出
触发的取消不会自动唤醒父会话。
CloudCLI 的 Codex runtime 在所属父会话仍有活动 Worker 时，每 30 秒向现存 app-server/proxy 发送一次
thread/loaded/list RPC 保持其活跃，不因空闲超时退出；没有活动 Worker 时才按原阈值正常空闲回收。

只有正常空闲退出/回收保留 Worker owner 与临时凭证，结果到达后按原生会话 ID 恢复父会话；用户 Stop、切换
headless 或宿主关闭仍立即释放传输与计时器，并沿用前述规则取消相应 Worker。原生回合中途异常退出仍报告失败
并暂停其队列，不重发该回合。
代理已退出但仍有 Worker 时，停止 app-server 入口仍可取消任务。
Codex 的设置按钮提示当前会话的 Worker 活动，切到其他工作区页签时暂停活动轮询，回到聊天时立即刷新。
Codex 的进程停止同样等待 Worker 清理确认；失败时保留暂停的 owner 并回报错误，代理已退出或活动查询失败时仍可重试。
停止也会取消尚在解析模型或注册 Worker 的旧回合初始化，避免空闲代理退出后，旧初始化在停止操作之后重新启动它。

2026-10-31 长时验收使用真实 codex-proxy 调度与回收代码、Codex `0.165.0`、DSH `0.2.1-rc.2` 和构建后的 Worker 插件，模型响应由本地 HTTP 服务提供。proxy 仅通过其测试入口 `Options.AccountHome` 隔离账户目录，保留默认 10 分钟空闲阈值。未发送保活 RPC，约 600.12 秒后日志确认 `idle_timeout` 正常退出，此时原生 Worker 仍在运行。该次验收早于活动 Worker 空闲豁免；当前行为以上一节为准。完成结果随后启动新的代理并恢复同一父线程，MCP 凭证保持有效；再经 MCP 取消并续接，Worker ID 与 DSH 原生会话 ID 均保持不变，原始对话上下文仍在。该验收覆盖进程、插件与宿主桥接，不依赖真实模型账户。

重启后恢复运行记录，旧任务不自动重跑。ACP 与 Codex Magpie 运行在发送会话请求前记录所属共享 guardian
进程代；插件重启时或稍后读到该同代共享 guardian 的 `groupExited: true` 证据后，即可结算原 run 并释放
并发额度。缺少关联代、证据尚未确认或无法确认停止的 run 仍标记 `unknown` 并继续占额；必须待后续真确认，
或由人工核实原生 CLI 与进程组已停止后通过 UI / `worker_recover` 提交说明与 `confirmedStopped: true`。
恢复只写入核实记录，不重跑任务。

## 进程与清理

进程监护按执行路径区分：

- **单次独立原生进程（Pi、Codex exec、GeminiDock 和历史 AGY CLI 排队记录）。** 每次运行有独立 Node 监护进程，
  CLI 置于新的进程组。IPC 断开、SIGTERM、SIGINT 都触发 stop；先 TERM，2 秒后 KILL，确认进程组退出（`groupExited: true`）
  后才进入终态并释放额度。正常完成也会清理遗留子进程；不使用历史 PID 发信号。插件自身退出时由独立监护进程清理。
  GeminiDock 的 guardian `started` IPC 仅在运行仍为 `starting` 且 PID 为正整数时切到 `running`，不会覆盖已取消
  或终态；没有 JSON 事件流时仍按墙钟时间发送软提醒，不伪造步骤。
- **Codex Magpie 共享 app-server。** 一个懒启动的专用 `codex app-server` 由独立 guardian 持有，退出证据位于
  `<插件数据目录>/codex-magpie-guardian/process-<uuid>/`。同一 profile（记录 home + `codexMagpieExtraArgs`）
  的多个线程可并行；其他 profile 的运行在进程忙碌时保持排队，空闲时回收并按新 profile 重建。取消或硬超时只
  中断该运行的线程/轮次，不拆毁同进程的其他线程；未确认退出继续占额，待同代 guardian 确认
  `groupExited: true` 后再结算并放行排队任务。最后一个活动任务释放后按 `acpIdleTimeoutSeconds` /
  `CLOUDCLI_WORKER_ACP_IDLE_TIMEOUT_SECONDS`（默认 300 秒）回收，插件退出时同样经共享 guardian 回收。
- **AGY 共享 ACP 进程。** 一个懒启动的 Node 监护进程持有 AGY 的进程组，退出证据位于
  `<插件数据目录>/agy-acp-guardian/process-<uuid>/`。插件通过 stdio 复用 JSON-RPC 会话。单轮取消、硬超时或 owner 退场只对该 run 的 `sessionId` 发送 `session/cancel` 与 `session/close`，不中断同引擎
  其他并发会话，也不拆毁共享进程。`session/prompt` 尚未开始时取消/超时会直接结束当前 run，迟到返回的 setup 跳过后续
  配置 RPC 并只关闭自身会话；已开始 prompt 但服务端不响应取消时，经有界等待进入 `unknown`（`STOP_UNCONFIRMED`）并继续
  占额，直到该代共享监护进程确认 `groupExited: true` 后才落为终态并放行排队任务。AGY 在最后一个活动任务释放后
  启动空闲计时（默认 300 秒，受 `acpIdleTimeoutSeconds` / `CLOUDCLI_WORKER_ACP_IDLE_TIMEOUT_SECONDS` 控制），
  到期经共享监护进程回收进程组；插件退出时同样经共享监护进程回收。
- **共享监护目录清理：** 共享 `stopGuardian` 在守护实际退出并读到 `final.json` 的 `groupExited: true` 后，若已无
  活动或 `unknown` run 引用该代证据，则即时清理该代 `process-<uuid>` 目录（正常空闲回收仍即时清理，清理异常不会
  把已确认的退出结果改回 `false`）；若仍有活动/`unknown` run 引用同代证据，或 `groupExited: false`/证据不可读，
  则保留目录。待关联 run 结算后，到期历史清理按 `retentionDays` 安全清扫 AGY、Codex Magpie 和历史 Pi ACP
  的监护目录，且仅删除无活动/`unknown` run 引用、`final.json` 已确认 `groupExited: true` 且 `finishedAt`
  到期的目录，绝不清理存活、未确认目录或原生会话。

`worker_cleanup` 只清理插件创建、工作区干净且已经停止的 worktree；保留分支、会话与日志，不清理 `existing`
目录或用户手工创建的 worktree。主代理 review 并完成必要验证后，才在授权范围内合并；合并后必须执行
`worker_cleanup`，且仅在没有其他任务占用时进行。独立 worktree 的交接由获授权的主会话先核实并提交/合并，
再以产物路径加上包含该产物的提交交接；路径按生产者本次实际 cwd 解析（运行在仓库子目录时相对该子目录），
再映射到目标仓。清理插件管理的 worktree 后，交接需带该次尝试的完整 commit OID，下游按目标仓中的提交祖先
关系与产物内容核实，不依赖已回收的生产目录；子任务默认不 commit。清理后不能再用 `worker_resume` 续接，新任务应
`worker_start` 新建。

Worker 设置中的“日志和运行记录保留天数”同时控制日志和运行记录，默认 1 天，按每次运行的结束时间计算，
1 天为 24 小时。插件启动恢复完成后、保存设置后立即检查，运行期间每分钟检查一次。仅删除到期的
`completed`、`failed`、`cancelled`、`interrupted` 运行及其日志、退出证据、关联通知和请求去重记录。
排队、启动、运行、停止中及状态未知的运行均保留。旧 DSH Worker、运行、日志和通知在过期后也保留。
同一 worker 仍有运行记录时保留 worker，否则删除 worker 记录。分支和工作目录均保留，原生会话按上文的
规则单独清理。worker 记录到期删除后无法再通过该 ID 续接或清理 worktree。已经入队的续接使用该 run 在接受时
保存的原生会话信息，旧运行记录到期不会改变其会话身份。

## 数据与边界

插件数据位于宿主分配的插件数据目录（通常为 `CLOUDCLI_PLUGIN_DATA_DIR`，按宿主数据库路径隔离），包含
运行记录、计划、任务账本、outbox、实例会话目录 `sessions/pi`、各 run 的 `geminidock-state/`（`sessions/dsh`
仅保留历史数据，不参与列表展示）。日志与结果可能含敏感内容，只能通过
受保护的 UI REST 与 MCP 读取；`worker_logs` 可传 `tail: true`：无 cursor 时从末尾读取默认 4 KiB 小窗口，
显式 cursor 优先，运行中继续读时用返回的 `nextCursor`。计划通过所属父会话的 MCP 读取与保存；任务账本
另可经受保护 UI 的 `/tasks` 列表与详情读取，写操作仍只经 MCP。MCP token 不进入 CLI 环境，
host UI token 不能调用 MCP 或 IPC 控制操作。宿主运行时不会自动改写用户全局配置与认证
数据；安装脚本仅在用户主动运行时维护上述引用块。执行器按既有方式读取配置和认证，Worker 原生会话使用独立存储。

`plugins/worker/shared/contracts.ts` 是插件、宿主桥接与 UI 共用的纯类型契约；宿主从
`server/shared/index.ts` 重导出实际使用部分，插件模块直接从该文件导入，禁止重复定义。跨进程使用：

- MCP 工具：`worker_context`、`worker_plan_save`、`worker_list`、`worker_start`、`worker_resume`、
  `worker_logs`、`worker_wait`、`worker_ack`、`worker_cancel`、`worker_recover`、`worker_cleanup`、`worker_yield`；
  启用批任务时另有 `worker_task_submit`、`worker_task_update`、`worker_task_snapshot`、`worker_task_result`。
  `worker_context` 的 `capabilities.taskGraph` 为 `true` 表示宿主与插件支持任务账本；`settings.geminidockEnabled`
  表示 GeminiDock 启动能力，MCP `worker_start.type` 仅在该能力为 true 时接受 `geminidock`。
  `worker_yield` 只在本回合没有独立工作、只剩等待 Worker 通知时作为最后一次工具调用使用：宿主接受后结束当前回合，
  通知到达时自动唤醒下一轮，它不代表任务完成，也不会宣称已空闲或已送达；宿主暂不能交接（如用户插话尚未落定）时先处理
  插话、只剩等待再交接，其他未接受情况按原方式简短结束回合。
- UI 只通过宿主现有 RPC 代理访问插件受保护 REST，不接触 IPC。

## 验收限制

自动化回归使用模拟 CLI 和临时会话，覆盖原生参数、状态与进程清理；模型目录回归在临时 fixture 中检查
Pi `models.json` 的静态解析（含凭据不外泄与 `!!js` 不执行）以及 agy 在 Worker 环境中运行 `models` 的
`ID<TAB>显示名` 解析（含执行失败、无法解析的错误路径、环境继承与 stderr 不外泄），不读取真实配置；另有
真实 Codex app-server 连接本地 HTTP MCP、模型夹具的测试，不需要调用真实模型。DSH 仅保留历史解析与数据
读取用例，并有 fixture 验证其从列表、历史与通知中隐藏且 SQLite 行不被改写；不再有执行、目录或 ACP 测试入口。
Codex 版本按包分别锁定，当前均为 `0.169.1`，以 `package.json` 与 `package-lock.json` 为准：app-server 经 compat alias
（`@openai/codex-app-server-compat`）使用官方 CLI，根包 `@openai/codex` 与会话交接使用的 `@openai/codex-sdk` 同版本。
旧线程不支持跨 provider resume，因此换服务改为带历史分支，并确认新 child 线程关闭后再应用新 Worker 配置；升级时同步
更新 package 声明与锁文件，避免文档先于实际锁定版本漂移。本地启动器被有意覆盖时，用
`CLOUDCLI_CODEX_TEST_BINARY=/path/to/official-compatible-codex CLOUDCLI_CODEX_SDK_TEST_BINARY=/path/to/official-sdk-codex NODE_ENV=test npm test`
跑完整后端测试：前者给 app-server、原生预测、模型服务切换与 Worker MCP，后者只在会话交接中为 SDK 选择独立的 CLI，
未设置时回退到前者。这些入口只影响测试启动的可执行文件，生产 runtime 与配置不变，目的是让原生协议回归运行在项目要求的版本组合上；
默认 `npm ci` 环境按锁文件安装，不需要任何覆盖。
CLI 状态冒烟（`provider-cli`）独立探测根包 `@openai/codex` 实际启动器的 `--version`；Worker 插件自己的 codex-cli 冒烟若同样读取
`CLOUDCLI_CODEX_TEST_BINARY`，仍要求根包锁定的 `0.169.1`，不能改用 compat alias 的其它版本命令。
实际部署中的执行器、认证和模型联通仍需环境验收。浏览器验收先完成构建，
再按 AGENTS.md 的本地手工测试流程由 Codex 直接启动或重启测试进程并检查日志，不要要求用户代为启动。
