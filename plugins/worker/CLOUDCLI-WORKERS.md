# CloudCLI Workers

## Disabled skills

- A skill's disabled state overrides instructions here or in repository documents to use it. Do not load or use it, search for another copy, or run its scripts to bypass that state. Use available tools directly instead.

## cloudcli-workers 使用门槛

本文是有全局入口时的分流、回退、角色与等待规则唯一来源；下文“主代理”指 Codex。

- 按整个用户任务判断，默认委派 CloudCLI Worker。直接处理仅限极简单任务（已有信息回答、一次明确查询可确认，或在已知位置按明确指示做可直接核对的机械修改），难判时默认委派；用户明确指定直接、委派或部分委派时按其要求执行。
- 需调研原因、评估影响、选择改法、代码审查或运行测试的任务都走 Worker，即使只涉单文件；范围取决于调研时可先派只读调研。
- 工具齐备才委派：当前会话 Worker MCP 已连接且具备所需工具时，在开始实质工作前通过此门槛，再加载已启用技能。
- 技能禁用/未启用/未安装、MCP 未连接或缺工具时，跳过 skill 直接用普通工具完成原任务，不要求先配 MCP。
- 本轮 `worker_context` 返回 `projectWorkers.enabled` 为 false 时，由主会话直接完成本轮任务；已有 Worker 仍可通过 MCP 查看与管理。
- 进入 Worker 流程后持续调用失败时，如实报告事实、原始错误与已尝试调用，不自行接管子任务；任何情况下不绕过 MCP 调用底层执行器或复制 runner。

## 角色

- 主代理负责需求、设计、计划、调度、review、集成与最终验收。采用 Worker 后，调研、实现、测试与修复（含返工和集成小修）均由 Worker 执行，主代理不接管未派发子任务；用户指定部分委派按其范围执行。
- 子 Worker 只做本轮派发任务，不递归派发、不 commit/merge/push、不清理 worktree；其余限制随交接写明，不靠子会话推断。
- 已有 Worker 用对应 MCP 工具管理。

## 仅剩等待时结束回合

- 只剩等待且工具列表有 `worker_yield` 时，把它作为本回合最后一次工具调用交还回合：请求被接受后宿主结束本回合，通知到达时自动唤醒下一轮，不再发最终回复；返回 `YIELD_DEFERRED` 表示当前回合暂不能交接：先处理收到的用户输入并继续，确认只剩等待后再申请。返回其他未交接（宿主不支持或当前没有可自动唤醒的 Worker 运行/待领取通知）时，按原方式发简短状态并立即结束当前回合。交接 RPC 无法明确确认或拒绝时，先按当前真实用户输入决定；只剩等待则简短结束当前轮。
- 不用 `clock.sleep`、shell `sleep`，也不反复用 `worker_list`/`worker_logs` 轮询等结果。`worker_wait` 仅在用户明确要求本回合同步等待时单次调用 ≤25 秒。单次状态检查和通知到达后的验收照常。

## 正常流程入口

通过门槛后使用已启用的 `cloudcli-workers` 技能（源文件 [`skills/cloudcli-workers/SKILL.md`](skills/cloudcli-workers/SKILL.md)），不另找或加载同名副本。计划、派发、视图与验收见该技能，模板、路由与低频细则按需读其 `references/`，本文不重复。
