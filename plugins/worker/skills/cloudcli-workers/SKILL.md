---
name: cloudcli-workers
description: 通过 MCP 委派 CloudCLI Worker 或管理已有 Worker，在用户任务中执行调研、实现、测试与验收。
---

# CloudCLI Worker 协调

有全局入口时，分流、回退、角色与等待以 `AGENTS.md` 指向的 `CLOUDCLI-WORKERS.md` 为唯一来源，本文只写通过门槛后的执行规则。

仅装本 skill 无该引用块时的最小回退（不以补装脚本为阻塞）：除用户指定或极简单任务（已有信息回答、单次查询、已知位置机械修改）外默认委派，主代理管方案/调度/review/验收，子 Worker 只做本轮任务、不递归派发、不 commit/merge/push、不清理 worktree；技能禁用/未启用、MCP 未连/缺工具或 `projectWorkers.enabled` 为 false 时直接用普通工具完成原任务（已有 Worker 仍用 MCP 管理），不要求先配 MCP；入流程后持续失败只报事实、原始错误与已试调用，不接管子任务也不绕过 MCP；派发接受后只剩等待即交还回合、由通知唤醒，不 sleep/轮询（`worker_wait` 仅用户要求同步等待时单次 ≤25 秒）。

## 计划与依赖

- 委派后先调一次 `worker_context`，同轮复用，范围变化或恢复上下文时刷新；仅看活动状态传 `view: "compact"`，需配置/并发、核对既有 `writePaths` 或恢复计划全文时省略 `view` 读全量并核对实际状态。
- 单一可独立验收交付用一个 Worker 和一条计划记录；复杂改动在每个相关角色内按能独立验收的交付拆片，核对剩余真实依赖后把可开工的放同批提交（满额排队）。只拆能各出独立结果的工作，强耦合仍交一个 Worker；每项写明最小 `writePaths`（共享契约指定唯一写入方）、前置产物与验收条件。开发、测试、审核各自怎么拆，连同共用工作区并行、`worktree` 隔离与联调时机见 [workflows.md](references/workflows.md)；复杂任务用单 Worker 须在计划简述比较过的拆法及原因。
- 每个父会话与项目维护完整 Markdown 计划：记录目标、方案规模及审核依据、任务与依赖、cwd/基线/读写范围、验收条件、worker/run 标识、进度与证据、产物位置。初始化、增删任务或整体重排用 `worker_plan_save({ content, view: "compact" })` 整份替换；确认工具 schema 暴露 `task` 后，常规更新既有任务用 `worker_plan_save({ task: { id, content }, view: "compact" })` 严格按二级标题（如 `## W1：交付物`）仅更新该任务正文并保留标题与其他内容（正文不含 `#`/`##` 标题且代码围栏须闭合，子标题最低用 `###`；`W1` 等任务 ID 独立于 worker/run 标识，同份计划内避免重号）。仅在调整、派发、验收、阻塞或返工时保存；保存只记录，不触发执行或验收。计划模式只形成方案，保存与派发遵守当前模式和授权，仅启动已就绪任务，确保 Worker 具备所需工具与环境。新目标追加，完成项保留简短结论与证据。
- 依赖须经主代理验收且产物已进入下游 cwd 或 `baseRef` 才放行；验收记清产物路径、确切 commit/`baseRef`（或已确认下游 cwd 版本）与验证结果，确认下游可读后再派发，交接附每项依赖的简短产物引用。独立 worktree 不自动同步，MCP 排队无 `dependsOn`。

## 方案审核

- 仅用于已授权计划阶段的整体方案定稿前，不是每次改动前置；向只读 `plan_review`（`writePaths: []`）提供方案、基线、约束与验收条件。中、大整体方案须审，实现和验收明确的小方案可免审；工具不可用时如实记录并按门槛回退，不推迟为实施门槛。
- 审核须给明确结论，有问题说明原因及可执行调整建议；主代理定稿处理并记录，实施后复用。进入实施后，修复、需求/契约调整与集成问题由主代理协调开发、测试与 `code_review`，不补审方案（`plan_review` 审方案，`code_review` 审代码与测试）；用户明确指定优先。规模判定或角色含义见 [routing.md](references/routing.md)。

## 派发与续接

- 先保存计划再派发，接受后回填 worker/run 标识。交接写清目标、范围与基线、验收、停止条件、本轮限制及命令预算（长命令后台、单次同步等待 ≤60 秒、超时停本任务进程并留日志）；已有事实直接提供不让 Worker 重查。计划/交接模板与逐角色证据见 [workflows.md](references/workflows.md)。
- 每次启动/续接用新 `requestId`，仅同操作同载荷重试复用；不重复派发同一目标。新建按主要交付物选单一 `taskRole`（沿用内置职责与短最终回报规则，交接不重复；省略角色须手写短最终回报约定）；`writePaths` 相对 cwd，只读为 `[]`。
- `worker_start` 显式选 `workspace.mode`：`existing` 写入不重叠，`worktree` 隔离并可指定 `baseRef`；脏源默认拒绝，仅已授权、不依赖未提交改动且记录基线后传 `allowDirtySource: true`。
- `worker_resume` 沿用原 workerId/cwd/home/原生会话与模型/effort（除非用户覆盖），不传 `taskRole` 且原样发送提示词，只交接变化部分并手写短最终回报约定（首非空行无 Markdown，按 `结论 … | 验证 … | 证据 …` 短写，正文按需补充验收信息）；只读任务不能续接为写入任务，其余范围或契约变化由主代理决定。有答案续接原 Worker，长详情按需读取。
- 常规派发仅在用户明确选择时传配置，省略按已启用配置路由，`type` 仅过滤引擎。同一任务因故障回退到默认配置时，从完整 `worker_context` 取 `settings.defaultConfigId`，作为新 `worker_start` 的 `configId`，保留原 `taskRole` 并使用新 `requestId`。
- `start`/`resume` 默认省略 `timeoutSeconds`（按配置硬超时，长任务按可验收阶段续接）。配置排序与超时覆盖/`null` 细则见 [routing.md](references/routing.md)。

## 视图与回包

- 常规调用在 schema 支持 `view` 时传 `view: "compact"`（省略为完整）；`start`/`resume` 紧凑返回实际接受的 `workerId`/`runId`。
- 常规状态查询仅限用户明确要求时用 `worker_list`（`compact` 只定位，省略 `view` 含当前 run 的终态与终态文本）。通知到达后需更多细节时，先查一次 `worker_context` 匹配该通知的 worker/run，再按 `runId` 读 `worker_logs`；不要用重复查询轮询。
- 确认 `worker_plan_save` schema 暴露 `task` 后，常规更新既有任务用 `worker_plan_save({ task: { id, content }, view: "compact" })`（旧工具无 `task` 时回退整份 `{ content }`）；仅在未知任务 ID、需整体重排或手上无最新全文须整份写回时，先读完整 `worker_context` 再整份写回，保留未完成任务与依赖。重试保持原参数与 `requestId`，视图不可用或缺字段时按回退视图或原调用重取。

## 运行、验收与清理

- 只剩等待且工具列表有 `worker_yield`：在派发记录 run 后、核对进度提醒后，把它作为本回合最后一次工具调用；请求被接受后宿主结束回合，通知到达自动唤醒，不再发最终回复；返回 `YIELD_DEFERRED` 表示当前回合暂不能交接：先处理收到的用户输入并继续，确认只剩等待后再申请。其他未交接按原方式发简短状态结束。交接 RPC 的结果无法明确确认或拒绝时，先按当前真实用户输入决定；只剩等待则简短结束当前轮。旧宿主无 `worker_yield` 时仍用简短 final 结束回合。
- `start`/`resume` 接受即返回（可能排队），新任务不自动 steer/取消原 Worker；查询复用响应，按 `notifications[].id` 批量 `worker_ack`（重试复用 ID），`completed` 与 `ack` 均不代表验收。
- 完成通知含结论、验证状态与证据路径；主代理优先据此核对实际 diff 与验证证据（证据用路径与结论表示，不采信自述摘要），缺内容再按 `runId`/`stream`/`cursor` 小页读 `worker_logs`（近错可 `tail: true` 再按 `nextCursor` 续读；日志不改执行边界）。集成后完成最终验收，结论、证据与交接写回计划，未验证项明确标注，旧计划不证明可续接。
- 仅因新改动、失败或未决问题重跑；未修改基线已复现的同一失败记录限制后继续剩余交付，不重复完整测试。向用户报告改动、验证结果、阻塞项与 worker/run 标识。
- 预算软提醒先作初筛（不自动取消），需核对当前 run 时查一次 `worker_context` 匹配该通知的 worker/run，并按 `runId` 读 `worker_logs`；仅新有效产出算进展。无进展/偏离确认停止后续接原 Worker；Stop 后等明确继续，`unknown` 或取消未确认禁续接，反复失败停派发不无据重试；超范围/契约/缺依赖交主代理决定。提醒机制与取消/恢复步骤见 [workflows.md](references/workflows.md)。
- 主代理 review 与必要验证后按授权合并。插件创建的 worktree 合并后必须 `worker_cleanup`（须干净、已停止且无占用；保留分支、原生会话与日志；清理后不可 resume，后续用 `worker_start` 新建）。
