# 角色与配置路由

按需读取：判规模与角色、查配置路由或超时时看。合法组合与默认值以 MCP schema 和服务端为准；命令预算与回报格式见 [SKILL.md](../SKILL.md)、[workflows.md](workflows.md)。

## taskRole

新建按主要交付物标单一 `taskRole`，不按提示词关键词推测；`worker_resume` 沿用原类型。技术方案、架构、拆分与决策修订由主代理负责。写入范围按任务裁剪、不绑定角色；只读任务不能续接为写入任务。

| 角色 | 职责 |
| --- | --- |
| `development` | 实现改动并自测 |
| `testing` | 编写并运行验证，覆盖验收条件 |
| `ui_design` | 界面布局、视觉样式与交互 |
| `code_review` | 审查已完成代码与测试，指出缺陷与风险 |
| `plan_research` | 现状调研与方案对比，提供事实与建议 |
| `plan_review` | 只读审核已有整体方案（`writePaths: []`） |

## 方案规模

- 小：局部改动，沿用既有架构与接口，实现和验收明确，可免审。
- 中：计划中的完整功能、多模块联动。
- 大：架构或核心流程调整、共享协议兼容、数据迁移、多线关键依赖、影响整体实现的未决取舍。

中、大方案定稿前过 `plan_review`，不单凭文件数、行数、耗时或 Worker 数量判断；缺事实先只读调研，再由主代理成稿。

## 配置路由

配置来源是完整 `worker_context` 的 `settings.configs` 与 `defaultConfigId`（含兼容投影 `settings.enabled`/`roles`）。常规派发只在用户明确选择时传 `configId`、`type`、`model`、`provider`、`effort`；省略字段与模型默认值由服务端和所选配置决定。

启用配置的候选顺序即设置页拖动顺序：

1. 有 `configId` 时它最优先，须存在且启用，显式 `type` 须与之一致。
2. 无 `configId` 时，`type` 先过滤引擎（只过滤、不替代配置）；未受显式 `type` 或原生选项锁定时可跨引擎。
3. 再按 `taskRole` 依候选顺序取仍有并发空位的匹配项，满载则顺延；全部满载时在首个通过额度检查的匹配项排队，不占用不含该角色的配置。
4. 仅当匹配项都因 AGY 额度不可用，才回退后续候选。
5. 无匹配或未传角色时取 `defaultConfigId`（若在候选中），否则取首项。

默认配置不覆盖排在前面的匹配项。`reasoning` 对应 `effort`。

同一任务因故障回退到默认配置时，用完整 `worker_context` 的 `settings.defaultConfigId` 作为新 `worker_start` 的 `configId`，保留原 `taskRole`，使用新 `requestId`。

## 超时

- `start`/`resume` 默认省略 `timeoutSeconds`：按所选配置的硬超时执行，长任务按可验收阶段续接。
- 仅当用户明确指定本轮硬超时为某时长：传对应整数覆盖本轮；普通提到秒数不算。
- 用户明确要求取消硬超时：传 `null`，并在交接说明原因与停止条件。
- 预计时长、快审、等待窗口、预算软提醒都不是硬超时，沿用配置默认，不自行估算秒数。
