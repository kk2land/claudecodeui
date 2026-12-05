# Worker 主会话 Token 基准（bf808b79 → 候选）

目标模型 `openai/gpt-6.2-sol`，编码 `o200k_base`；冻结版本 `bf808b79`。生成于 2026-12-05T01:47:52.801Z。

本基准回答三个不同的问题，证据分三层，互不混算：**分词估算**（同一轨迹下文本与工具各占多少）、**真实输入重放**（本地网关返回的原生 input 与 cached）、**真实整项**（六条小任务端到端跑完，含输出与唤醒）。下面先给真实整项对照与已记录的额外实验开销，再给静态估算、语言对照和复现命令。

## 1. 六路径前后对照（真实整项）

本节是**真实整项**：父会话是正常 Codex app-server rollout（原生 provider，累计用量取自 rollout `total_token_usage`），子任务是该样本实际使用的 Worker 引擎（逐条列在子表；fixture 不进入原生合计）。只有两侧都存在、都通过、同 model/provider/effort/CLI、同题面（显式指纹相等，或按留存历史核对并标注证据级别）且子引擎条件一致时才配对；`direct` 无子会话。

**口径**：本节数字取自 `scripts/worker-benchmark-usage.json` 记录的历史原生会话，不是当前 checkout 的重跑；5/6 配对与 -18.4% 只描述那份历史记录，历史 usage 与父/子数值原样保留。

**父会话用量**（cached 是 input 的子集，不重复相加；百分比为“变化”，负号表示减少）：

| 路径 | 旧采样 input | 候选采样 input | Δinput | Δinput% | 旧 cached | 候选 cached | 旧 out | 候选 out | Δ父用量（in+out） | 证据 | 唤醒 旧/候选 | 工具 旧/候选 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: | ---: |
| 直接回答（`direct`） | 15,323 | 14,600 | -723 | -4.7% | 12,672 | 12,672 | 34 | 34 | -723（-4.7%） | B（见说明） | 0/0 | 0/0 |
| 单 Worker（`single`） | 210,825 | 139,041 | -71,784 | -34.0% | 192,512 | 129,152 | 920 | 544 | -72,160（-34.1%） | B（见说明） | 1/1 | 8/5 |
| 并行 Worker（`parallel`） | 170,126 | 178,810 | 8,684 | +5.1% | 152,064 | 168,832 | 1,053 | 949 | 8,580（+5.0%） | B（见说明） | 1/3 | 10/11 |
| 依赖放行（`dependency`） | 227,812 | 206,432 | -21,380 | -9.4% | 214,144 | 194,560 | 1,442 | 832 | -21,990（-9.6%） | B（见说明） | 2/2 | 14/8 |
| 上游返工（`rework`） | 356,777 | N/A | N/A | N/A | 333,312 | N/A | 1,472 | N/A | N/A（N/A） | B（见说明） | 2/N/A | 16/N/A |
| 中断恢复（`interrupt`） | 264,633 | 187,126 | -77,507 | -29.3% | 235,008 | 163,968 | 1,422 | 776 | -78,153（-29.4%） | B（见说明） | 1/1 | 13/10 |
| **父合计（分母：配对 5/6 条）** | 888,719 | 726,009 | -162,710 | -18.3% | 806,400 | 669,184 | 4,871 | 3,135 | -164,446（-18.4%） | — | 5/7 | 45/34 |

父合计只累加配对样本，不含失败、缺失、未配对或条件不同的尝试；没有配对时整行 N/A。这 5/6 与百分比属于历史采样，不代表当前修复后的 checkout。

**子会话用量（单列；仅完整样本另见表末父子合计）**：

| 路径 | 旧采样子 in | 旧采样子 out | 旧采样状态 | 候选采样子 in | 候选采样子 out | 候选采样状态 | 父子完整合计 旧 → 候选 |
| --- | ---: | ---: | --- | ---: | ---: | --- | --- |
| 直接回答（无子） | N/A | N/A | 无需子会话 | N/A | N/A | 无需子会话 | N/A |
| 单 Worker | 31,012 | 91 | 完整（1 run） | 31,488 | 161 | 完整（1 run） | 242,848 → 171,234（-71,614，-29.5%） |
| 并行 Worker | 130,405 | 314 | 完整（3 run） | 88,789 | 381 | 完整（3 run） | 301,898 → 268,929（-32,969，-10.9%） |
| 依赖放行 | 66,340 | 220 | 完整（2 run） | 45,312 | 214 | 完整（2 run） | 295,814 → 252,790（-43,024，-14.5%） |
| 上游返工 | 62,746 | 277 | 完整（2 run） | 80,797 | 539 | 完整（2 run），样本验收未通过 | N/A |
| 中断恢复 | N/A | N/A | 部分（缺失 1 run，session 级 1 run） | N/A | N/A | 部分（缺失 1 run） | N/A |
| **子合计（分母：两侧子用量都完整的 3 条）** | 227,757 | 625 | — | 165,589 | 756 | — | — |

子合计只覆盖“两侧子用量都完整”的 3 条（`single`、`parallel`、`dependency`）：input 227,757 → 165,589（-62,168，-27.3%）。部分上报（session 级或缺失 run）与 fixture 子引擎一律不进入子合计。

父子完整合计仅覆盖 3 条（`single`、`parallel`、`dependency`），旧 840,560 → 新 692,953（-147,607，-17.6%）；分母就是这几条完整样本，不代表六条路径。

部分观测（取自已有的 `workers.partialUsage`/`children.partialUsage`，不相减、不进入完整子/父子合计，也不作为精确下限）：中断恢复 旧观测 32,792 in / 28,928 cached / 87 out（session 级），新观测 29,520 in / 27,136 cached / 121 out（run 级），各缺 1 个 run。

**六条路径的变化说明**（失败与退步直接写出）：

- **直接回答（`direct`）**：父会话 input 15,323 → 14,600（-723，-4.7%），输出 34 → 34；父用量（input+output）-723（-4.7%）。该路径不产生子会话。direct 记录未写每场景指纹，按场景名、同一任务集与同配置核对（证据级别 B）。另有 2 次未通过尝试（legacy 1 次/input 15,318，candidate 1 次/input 14,595；合计 input 29,913）单列为额外成本。
- **单 Worker（`single`）**：父会话 input 210,825 → 139,041（-71,784，-34.0%），输出 920 → 544；父用量（input+output）-72,160（-34.1%）。子会话 input 31,012 → 31,488（+476），out 91 → 161；父子完整合计 242,848 → 171,234（-71,614，-29.5%），仅此条计入。旧通过记录早于每场景指纹，仅按场景名、留存题面与同配置核对（证据级别 B）。
- **并行 Worker（`parallel`）**：父会话 input 170,126 → 178,810（+8,684，+5.1%，父会话退步），输出 1,053 → 949；父用量（input+output）+8,580（+5.0%）。子会话 input 130,405 → 88,789（-41,616），out 314 → 381；父子完整合计 301,898 → 268,929（-32,969，-10.9%），仅此条计入。旧通过记录早于每场景指纹，仅按场景名、留存题面与同配置核对（证据级别 B）。
- **依赖放行（`dependency`）**：父会话 input 227,812 → 206,432（-21,380，-9.4%），输出 1,442 → 832；父用量（input+output）-21,990（-9.6%）。子会话 input 66,340 → 45,312（-21,028），out 220 → 214；父子完整合计 295,814 → 252,790（-43,024，-14.5%），仅此条计入。旧通过记录早于每场景指纹，仅按场景名、留存题面与同配置核对（证据级别 B）。
- **上游返工（`rework`）**：未配对：候选有用量，验收未通过。旧版通过样本父 input 356,777，但仅有同 run 通知摘要可追溯（无每场景指纹）；候选 1 次未通过但有用量：父 169,968 input / 784 output，子 80,797 / 539（cached 70,016）。验收原因（原始 checks/finalText）：同一 task v2（tasks=1 v=2 status=review），两次完成并已签收（acked=2/2 ackCalls=2 delivered=true），4096/4=1024 正确（promptMapping=true source=state-run-finaltext run=7ab163b8-517d-4b29-9cef-52252896fafc marker=true size4096=true tokens1024=true mapping=true wrongValues=false :: bytes=412），但换算字段位于正文代码块、不在规定位置，workerId 已变更，父会话拒收并留在 review；finalText=结论 rework: first=rejected second=failed | 验证 首次拒收、同任务返工复核未通过，Worker ID 已变更且换算字段位于正文代码块内 | 证据 工具调用与两次已确认的通知记录。失败照旧不配对、不补跑，因此不计算前后变化。另有 4 次未通过尝试（legacy 3 次/input 961,709，candidate 1 次/input 169,968；合计 input 1,131,677）单列为额外成本。
- **中断恢复（`interrupt`）**：父会话 input 264,633 → 187,126（-77,507，-29.3%），输出 1,422 → 776；父用量（input+output）-78,153（-29.4%）。子用量：旧 部分（缺失 1 run，session 级 1 run）（input N/A），候选 部分（缺失 1 run）（input N/A）；子数据不完整，父与子不合计。旧通过记录早于每场景指纹，仅按场景名、留存题面与同配置核对（证据级别 B）。

来源：`scripts/worker-benchmark-usage.json`（生成于 2026-12-02T11:25:04.475Z），sha256 见 `results/comparison.json`。父用量来源 `codex-rollout:total_token_usage`；每个样本的实际子引擎见上表状态列与 `results/comparison.json` 的 `child.*.engine`。

配对口径：model/provider/effort/CLI 与（非 direct 的）真实子引擎必须一致；两侧都写明题面指纹且不同则不配对。旧版通过记录早于每场景指纹，只能按场景名与留存题面历史核对，标为证据级别 B，不补写指纹、不假定同条件。

**额外尝试成本（失败、重试或条件不同的尝试；不计入上面的父/子合计）**：

| 目标 | 场景 | 状态 | 父 input | 父 output | 子 input | 子 output | 说明 |
| --- | --- | --- | ---: | ---: | ---: | ---: | --- |
| legacy | `direct` | 未通过（有用量） | 15,318 | 34 | N/A | N/A | 未通过尝试 |
| legacy | `rework` | 未通过（有用量） | 337,230 | 1,640 | 68,775 | 194 | 未通过尝试 |
| legacy | `rework` | 未通过（有用量） | 333,258 | 1,428 | 49,401 | 220 | 未通过尝试 |
| legacy | `rework` | 未通过（有用量） | 291,221 | 1,781 | 84,393 | 379 | 未通过尝试 |
| candidate | `direct` | 未通过（有用量） | 14,595 | 34 | N/A | N/A | 未通过尝试 |
| candidate | `rework` | 未通过（有用量） | 169,968 | 784 | 80,797 | 539 | 未通过尝试 |

额外尝试合计 6 次、父 input 1,161,590、父 output 5,701；cached 是 input 的子集，不重复相加。旧版返工的通过样本只能由同 run 通知摘要追溯（无每场景指纹），不据此假定同条件；其 3 次原生失败与候选 1 次返工失败均在上表单列，不进入配对合计。

## 2. 已记录的额外实验用量（不计入节省）

这些是早期手写脚本直连 `/v1/responses` 的实验，不是 Codex app-server 的正常任务；只用于透明记录开销，**不能用来主张任何节省**，也不与第 1 节的配对合计或 native Codex 的失败重试相加。

| 目标 | 样本 | 请求 | input | cached（子集） | output | 失败样本 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| candidate | 2 | 9 | 40,316 | 21,271 | 567 | 0 |
| legacy | 16 | 167 | 981,793 | 470,749 | 11,268 | 12 |
| **合计** | 18 | 176 | 1,022,109 | 492,020 | 11,835 | 12 |

按 `(target, name, startedAt)` 去重后共 18 个样本；逐条摘要（源文件 sha256、时间、场景、用量、成败）见 `results/extra-experiments.json`。cached 已含在 input 内，不重复相加。扫描时目录内 20 个匹配文件，纳入 18 个；账本只覆盖扫描时仍存在的快照。

本账本只覆盖这些直连 `/v1/responses` 快照：不含 `results/calibration.json`、`results/replay.json`（分词校准与输入重放），也不含主 JSON 中由正常 Codex app-server 产生的 native 线程；后者只在第 1 节按配对规则出现。

主 JSON 的 priorNonNativeArchive（2 条失败、73,478 input）只是原主文件最后快照的子集，不能描述为全部额外实验；本表以 /tmp/wb-*.json 按 (target, name, startedAt) 去重为准。（默认沿用已记录台账 results/extra-experiments.json）

未纳入的文件：`wb-native-preflight-candidate.json`（schema=缺失（不是 schema 1 直连实验））；`wb-native-preflight-legacy.json`（schema=缺失（不是 schema 1 直连实验））。

## 3. 静态指令与工具表

### 3.1 常驻前缀（分词估算）

| 版本 | 常驻入口 | 核心技能 | 工具定义（原生） | direct（常驻+工具） | 委派（+核心） |
| --- | ---: | ---: | ---: | ---: | ---: |
| 旧 `bf808b79` | 850 | 1,987 | 1,937 | 2,858 | 4,845 |
| 历史样本（英文入口/核心 + 中文工具面，已校准） | 132 | 1,513 | 2,614 | 2,817 | 4,330 |
| 候选（英文，当前入口 `47341626` / 核心 `f53dfc51`） | 242 | 2,166 | N/A | N/A | N/A |

direct 只加载常驻入口与工具，不加载核心技能；核心与按需 references 只在委派时进入上下文。工具定义用实测原生增量：旧版 12 条 = 1,937 tok（JSON 记录 2,388）。历史中文候选 16 条 = 2,614 tok（JSON 记录 3,262，指纹 `f7a0045a`），该行把已校准的中文工具面与历史英文入口/核心组合展示，是历史样本，不代表当前生产组合。
当前 16 条工具面（指纹 `27d8733b`，来源 `plugins/worker/server/mcp.ts`@`203ab8ef` + `plugins/worker/server/tasks.ts`@`11058688`）与真实校准的 16 条工具面（指纹 `f7a0045a`）**同为 16 条但描述/schema 已变**，指纹不匹配；本轮未重新校准，因此原生工具 token 和两个前缀合计显示**未测（N/A）**，不沿用历史值。2,614 tok 属于已校准的历史中文工具面（`results/calibration.json` 原样保留），不能当作当前英文面的原生成本；JSON 分词记录只作分词参考，不是原生口径。

工具定义的原生增量只在工具面指纹与校准时一致才可引用；工具面由 `plugins/worker/server/mcp.ts` 注册的工具和 `plugins/worker/server/tasks.ts` 定义的 `worker_task_*` 工具共同组成，来源哈希记录在 `fixtures/tool-surface-current.json` 的 `sources`。

### 3.2 六路径静态分项（内容 token，不含协议框架）

六条路径合计 input **102,985**、output 2,080、主模型调用 21 次、自动唤醒 8 次、工具调用 33 次；子模型（Worker）input 1,392、output 570。

| 分项 | token | 占静态 input |
| --- | ---: | ---: |
| 入口指针（AGENTS.md 常驻句） | 1,491 | 1.4% |
| 常驻入口 CLOUDCLI-WORKERS.md | 17,850 | 17.3% |
| 核心技能 SKILL.md | 37,753 | 36.7% |
| 工具定义（MCP 12/16 条） | 40,677 | 39.5% |
| 用户任务 | 650 | 0.6% |
| 计划回传 | 1,073 | 1.0% |
| 派单提示词（主模型写） | 1,613 | 1.6% |
| 自动唤醒信封 | 286 | 0.3% |
| Worker 结果正文 | 1,205 | 1.2% |
| 命令输出（工具返回） | 180 | 0.2% |
| 工具参数重读 | 145 | 0.1% |
| 助手文本重读 | 62 | 0.1% |

逐路径明细与每条请求的构成见 `results/baseline.json`，此处不重复展开。

## 4. 语言对照（英文与中文等义候选）

下表是历史等义候选对照：入口 `8eba8da1`、核心 `8c247a32`（测于 2026-12-02）。当前生产入口/核心为 `47341626` / `f53dfc51`（核心 2,166 tok，重新分词）；历史表不随本次技能改动重写。

| 项目 | 英文 | 中文 | 差（英 − 中） |
| --- | ---: | ---: | ---: |
| 热路径（入口+核心） | 1,645 | 1,805 | -160 |
| 常驻入口+核心+按需 references | 6,463 | 6,740 | -277 |
| 唤醒完成回执 | 121 | 127 | -6 |
| 唤醒软提醒 | 44 | 51 | -7 |

结论：历史等义文本英文更省（热路径少 160 tok，8.9%）。仓内历史入口 `8eba8da1`、核心 `8c247a32` 对应那一版英文候选；中文候选与逐键工具描述只保留计数，见 `fixtures/candidates.json`。

## 5. 方法与边界

### 5.1 三层各自的边界

- **A 分词估算（静态）**：对冻结文本做确定性分词，**不含**协议框架、引擎系统提示、内置工具与 Worker 侧工具往返；它回答“同一轨迹下各分项占多少”，不能当作任何一次原生会话的累计用量。
- **B 真实输入重放**：只测 `input`（含 cached 子集）与网关 framing 残差，固定小额输出上限，输出列不是路径输出；重放不产生唤醒、工具往返或子会话。
- **C 真实整项**：父会话是正常 Codex app-server rollout，原生 `total_token_usage` **包含引擎系统提示与内置工具**，因此 A/B 的“不计入项”不适用于 C；C 的子任务是该样本真实使用的 Worker 引擎（逐样本见第 1 节子表）。输入 JSON 的 `priorFakeChildSamples`（旧 3 条 / 候选 1 条）是早期 fixture-child 样本，已整体归档排除；fixture 子引擎永远不进入原生父子合计；早期的直连 `/v1/responses` 只作开销记录（第 2 节）。
- **cached 不重复相加**：`usage.input` 已含 cached，报告只把 cached 作为子集单列；总用量按 input 计。
- **缺失即 N/A**：请求失败、被截断未完成、子用量部分上报、没有原生 usage 的场景一律不进入合计，不填 0，也不把末次窗口当累计。
- **输入重放的边界**：重放固定 `max_output_tokens=16`、`tool_choice=none`，只用于验证分词与网关 framing；输出列是上限探针，不是路径输出。历史记录 21/21 条请求成功（`results/replay.json`，2026-12-02T09:14:51.715Z；本轮未重跑），残差（原生 − 估算）约 +10…+303 tok/请求。
- **网关上限**：`max_output_tokens` 必须 ≥ 16；一次性修复复验为 HTTP 200、request id `req_9c2d70d74ded48519104c64704766f59`、usage input 13 / output 5 / total 18，见 `results/gateway-probe.json`。
- **单次微任务限制**：每条路径只跑一次小型任务，样本量不足以推断长期分布；同一任务的多次尝试单列为额外成本，不平均、不串联。
- **原始证据**：`results/baseline.json`、`results/comparison.json`、`results/replay.json`、`fixtures/candidates.json`、`fixtures/tool-surface-base.json`、`fixtures/tool-surface-current.json`、`fixtures/tool-surface-calibrated-zh.json`、`fixtures/current-inputs.json`。

### 5.2 输入 JSON 的历史措辞（原样保留，不代表当前样本）

以下文字来自输入 JSON 的顶层 `limitations`，是早期 harness 快照的原文，可能仍写“fixture Worker”等旧口径；报告与 `results/comparison.json` 一律按每个样本实际的 `usageSource`、子引擎和完整度叙述，不以这段历史文字为准。

> Parent sessions use the real bundled Codex app-server (`CodexAppServerTransport`) with its existing authenticated provider; usage comes from real Codex rollout `token_count.info.total_token_usage` (cumulative per independent thread, `cached` is a subset of `input`, never double-counted).
> In-loop Worker child tasks run the deterministic local fake-pi fixtures (`tests/fixtures/fake-pi.mjs` and `scripts/fixtures/fake-pi-restart.mjs`) so outputs, rework defects, and SIGKILL host-restart states are identical across legacy and candidate.
> Fixture Worker runs incur zero real submodel cost and are reported with `usage: null`, `usageSource: "fixture"`, `native: false` (rendered as N/A by W1 compare, never 0).
> Each run uses an isolated temporary git repository under /tmp and isolated HOME/CODEX_HOME (symlinking only existing auth/config/cache without reading or modifying secrets) with unrelated MCP servers disabled per-thread.
## 6. 复现命令

```bash
# 在仓库根目录执行（tokenize 的相对路径按当前目录解析）
node scripts/worker-token-benchmark/src/cli.mjs freeze       # 冻结 bf808b79 文本与两版工具面（只读 git）
node scripts/worker-token-benchmark/src/cli.mjs calibrate    # 校准分词器与工具原生增量（每请求 ≥16 输出上限）
node scripts/worker-token-benchmark/src/cli.mjs baseline     # 静态估算 + 本报告骨架
node scripts/worker-token-benchmark/src/cli.mjs compare      # 读真实 JSON 生成第 1 节并重写本报告；不发模型请求，可重复运行
node scripts/worker-token-benchmark/src/cli.mjs extra        # 扫描 /tmp/wb-*.json 生成第 2 节开销账本；不发模型请求
node scripts/worker-token-benchmark/src/cli.mjs tokenize plugins/worker/CLOUDCLI-WORKERS.md [--json]
node scripts/worker-token-benchmark/src/check-surface.mjs   # 离线校验工具面指纹与来源哈希；不发请求
node --test scripts/worker-token-benchmark/tests/*.test.mjs
```

`tokenize` 的相对路径按调用者当前目录解析，在仓库根目录可直接使用；基准内部仍可写相对 `scripts/worker-token-benchmark/` 的路径。

联网命令的固定条件：本地网关 `http://127.0.0.1:3425/v1`、模型 `openai/gpt-6.2-sol`（编码 `o200k_base`，均来自 `src/lib.mjs` 的 TARGET）、项目锁定的 Codex CLI `0.169.1`（`@openai/codex`）；`replay` 固定 `max_output_tokens=16`、`tool_choice=none`。只有显式运行 `calibrate`/`replay`/`probe` 才会访问网关并联网采样；`freeze`/`baseline`/`compare`/`extra`/`tokenize`/`check-surface` 只读本地文件，不需要登录，也不发送任何模型请求。

## 7. 分发与隔离

- 开发用基准材料不进入 npm 包：`scripts/worker-benchmark-live*.ts`、`scripts/fixtures/`（含专用的 `fake-pi-restart.mjs`）、`scripts/worker-benchmark-usage*.json` 和整个 `scripts/worker-token-benchmark/` 目录都由 `package.json` 的 `files` 负向模式排除（`files` 优先，不能用根 `.npmignore` 排除）；构建插件、发布与桌面打包等运行时脚本以及 `plugins/` 仍随包分发。用 `npm pack --dry-run --json --ignore-scripts` 核对清单。
- 真实整项模式（未加 `--fixture-children`）每次运行在 /tmp 下创建 0700 的临时 HOME/CODEX_HOME，登录、配置与缓存文件以 0600 副本放入临时目录，不使用可写符号链接指回用户文件，运行结束随工作区一起删除。无论哪种模式，`/tmp` 都不是长期证据位置。
- fixture 子引擎不产生真实子模型用量，默认报告写入 `scripts/worker-benchmark-usage.fixture.json`（已在 `.gitignore` 中），不会覆盖本文件第 1 节引用的原生证据 `scripts/worker-benchmark-usage.json`；只有显式传 `--output` 才改写指定文件。
- 基准自检用 `npx tsx --tsconfig server/tsconfig.json scripts/worker-benchmark-live.ts --offline-check`：它以人造 home 和假凭据文件验证 0700/0600 隔离、副本不写回源目录、fixture 默认输出与原生证据分离，不读取真实凭据，也不发送任何请求。
