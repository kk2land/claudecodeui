---
name: cloudcli-workers
description: 通过 MCP 委派 CloudCLI Worker 或管理已有 Worker，在用户任务中执行调研、实现、测试与验收。
---

# CloudCLI Worker 协调

有全局入口时，分流、回退、角色与等待以 `AGENTS.md` 指向的 `CLOUDCLI-WORKERS.md` 为唯一来源；本文只写门槛后的执行规则。常规操作不必先读参考。

## 入口与回退

仅装本 skill、无引用块时取最小回退：除用户指定或极简单任务（已有信息可答、单次查询、已知位置机械修改）外默认委派。主代理定方案、调度、review 与验收；Worker 只做本轮任务，不递归派发、不 commit/merge/push、不清理 worktree。技能禁用/未启用、MCP 未连或缺工具、`projectWorkers.enabled` 为 false 时用普通工具完成原任务（已有 Worker 仍走 MCP 管理），不为补装阻塞。已入流程后持续失败只报事实、原始错误与已试调用，不接管子任务、不绕过 MCP。

## 计划

- 委派后取一次 `worker_context`，同轮复用；范围变化或恢复时重取。工具支持 `view` 时常规传 `view: "compact"`；查配置/并发、核对其他 `writePaths` 或需计划全文时省略 `view` 读完整视图，并核对实际状态。视图不可用或缺字段时按回退视图或原调用重取。
- 首次与追加需求都先列可分别验收的结果。能各自失败或返工的行为、测试场景、审核判断，按适用角色各建 W 并分别派 Worker；能分别通过或退回的审核各派只读 `code_review`，只有不可分的跨项判定才合审并写明。不强配三角色。
- 同一页面、文件、输入或 diff 本身不能作为合并理由；共享输入由一项定契约，其余按约定或 fixture 开工。局部测试各等所需输入，审核等对应固定 diff。
- 每父会话/项目一份 Markdown，记目标、规模/审核、每项范围/前置/验收、worker/run、状态与证据。初始化、增删或整体重排用 `worker_plan_save({ content, view: "compact" })`。schema 支持时，直接用 `worker_plan_save({ task: { id, content }, view: "compact" })` 更新已知 W，旧 schema 回整份。任务 ID 未知、整体重排或需整份写回但缺少最新全文时，先取完整 `worker_context`，保留其他任务与依赖。追加目标，已完成留结论与证据。仅在变更、派发、验收、阻塞或返工时保存，保存不触发执行。计划模式只定方案，保存和派发服从当前模式与授权。只启动就绪且工具与环境齐备的任务。计划格式、模板与复杂分工见 [workflows.md](references/workflows.md)。
- 主代理验收每项前置产物并确认下游 cwd/`baseRef` 可读取后再派发。交接写路径、确切 commit/`baseRef`（或下游 cwd 已确认的文件版本）与验证结论；独立 worktree 不自动同步，队列无 `dependsOn`。
- 方案审核仅在已授权计划阶段、整体方案定稿前进行，由只读 `plan_review`（`writePaths: []`）完成；中、大方案须审，实现与验收明确的小方案可免，`plan_review` 不可用时记录工具情况，按入口回退，不延后实施补审。输入为方案、基线、约束与验收条件，输出明确结论与可执行调整；主代理定稿并记录，实施后由 `code_review` 审代码与测试，不补方案审，用户明确指定优先，规模判定见 [routing.md](references/routing.md)。

## 派发与续接

- 先保存计划再派发，接受后回填 worker/run；就绪项同批派发，满额排队。交接写目标、基线、最小 `writePaths`、验收/停止条件及限制，附已有事实。每次启动/续接用新 `requestId`，仅相同操作与载荷复用原 ID。`worker_start` 选单一 `taskRole`；`writePaths` 相对 cwd，只读为 `[]`。
- `worker_resume` 继承原 workerId/cwd/home/原生会话与模型/effort（除非用户覆盖），不传 `taskRole`，只交接变化；只读不能续接为写入，范围或契约变化由主代理决定。有后续答案时续接原 Worker，长详情按需读。
- 带角色新建时服务端注入职责与短回报：首非空行无 Markdown，按 `结论 … | 验证 … | 证据 …` 短写，正文补改动与验证；无角色或 `worker_resume` 仍须在交接手写同款。交接写明命令预算：长命令后台，单次同步等待 ≤60 秒，超时停本任务进程并留日志。
- `worker_start` 显式选 `workspace.mode`：`existing` 并行写入不重叠；同文件两项保留各自 W，前项结束并验收后串行交接其已验收版本；共用接线指定一人。`worktree` 按 `baseRef` 隔离，脏源仅在已授权、不依赖未提交改动且记录基线时传 `allowDirtySource: true`。
- 常规派发只在用户明确选择时传配置；默认省略 `timeoutSeconds`（按配置硬超时，长任务按可验收阶段续接）。默认配置故障回退、显式超时/`null` 或路由疑问见 [routing.md](references/routing.md)。

## 通知、验收与清理

- `start`/`resume` 接受即返回（可能排队），并从紧凑回包回填实际 workerId/runId；不自动 steer/取消原 Worker；按 `notifications[].id` 批量 `worker_ack`（重试复用 ID），`completed` 与 `ack` 都不代表验收。用户明确要求查状态才用 `worker_list`；`compact` 只定位，完整视图省略 `view`，含当前 run 终态及文本。
- 通知并非每条都要读日志；需补细节时，先以一次 `worker_context` 匹配通知中的 worker/run，再按 `runId` 读 `worker_logs`，更多用 `stream`/`cursor` 小页，近错可 `tail: true` 后按 `nextCursor`，日志不改执行边界。软提醒不自动停，需要核对时先看是否有新有效产出（running/步数/存活不算），无进展或偏离再确认停止并续接原 Worker。
- 完成通知含结论、验证与证据路径；据此核对实际 diff 与证据（用路径与结论，不采信自述），缺内容再读日志。集成后做最终验收，结论、证据与交接写回计划；未验证项标注，旧计划不证明可续接。
- 只剩等待时不 sleep 或轮询。记录 run、核对提醒后，最后调用 `worker_yield`；接受后由通知唤醒，不发 final。`YIELD_DEFERRED` 先处理用户输入，仍只待通知再申请。宿主无 `worker_yield` 或其他明确未交接时简短结束。RPC 结果不明先处理当前真实输入，仅余等待才简短结束。仅用户明确要求同步等时单次 `worker_wait` ≤25 秒。
- Stop 后等明确继续；`unknown` 或取消未确认禁续接；反复失败停派发、不无据重试；超范围/契约/缺依赖交主代理；停止确认与恢复见 [workflows.md](references/workflows.md)。
- 主代理 review 与必要验证后按授权合并；插件 worktree 合并后 `worker_cleanup`（须停止、干净、无占用；保留分支/会话/日志；清理后不可 resume，改用 `worker_start`）。
- 仅因新改动、失败或未决问题重跑；基线已复现的同一失败记录限制后继续，不重复完整测试。向用户报告改动、验证、阻塞与 worker/run。
