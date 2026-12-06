# Memory V2 ADR

## 背景与决策范围

Memory V2 的六层闭环在之前的提交中落地（事件溯源提取、反馈强化、FTS 检索、召回质量评估）。本 ADR 记录余下的已知债务，以及**有意不做**的项——两者同样重要，后者防止后来人把"没接"误当成"漏接"。

## 已解决

### L3 桌面端运维入口（已解决，2026-12-06）

原记录称 `maintainMemory` 与 `listMemoryIndex` "有客户端方法但无 UI 调用"。审计发现这写反了实际情况：

- `listMemoryIndex` 一直在被调用（`App.tsx` 的 `refreshMemory` 与 `loadWorkspaceSurface` 各一处），数据已进 `workspaceMemory` state；
- `maintainMemory` 是**半接线**：`App.tsx` 定义了完整 handler（含错误处理与刷新）并经 `onMaintain` 传入 `memory-surface`，但 `memory-surface` 接收 prop 后从未渲染成按钮——断点在面板内部，不在 api.ts。

两者均已接线：面板头部新增「维护记忆」按钮（带 busy 态），治理面板默认展开。此项关闭。

## 有意不做（防止误判为缺陷）

### SuperAgent 多渠道工单管道（9 张死表）

表级生产/消费矩阵（2026-12-06 审计）：

| 表 | INSERT | 读/改 | 状态 |
|---|---|---|---|
| work_triggers / work_tickets / work_assignments / work_inputs / work_reports / superagent_worker_runs | 1 | 2–14 | **活链路** |
| work_threads / work_subscriptions / work_input_origins / work_context / work_ticket_origins / work_policy_versions | 0 | 0 | **死管道** |
| work_effects / work_outbox / work_evaluations | 0 | 2–3 | **有消费无生产** |

结论：**桌面端单入口的同步执行链路完整可用；一切"从外部进来、向外部出去"的功能均未接线**。这 9 张表服务于"多渠道、异步、多轮"的愿景，当前实际形态不需要。

**有意不做的项及理由：**

1. **`dormant` 工单状态**——不做。`admitFollowUp` + `allowReopen`（`ended→open`，`markFollowUpDispatched` 已用、有测试覆盖）已实现"跟帖唤醒"。新增 dormant 会与 `ended`/`stopped` 语义重叠，且 `wakeDormantTicket` 与 `admitFollowUp` 功能重复。
2. **`work_subscriptions` 订阅直通**——不做。为多群高并发设计，本地单用户空转。表保留。
3. **`work_effects` driver / `work_outbox` INSERT**——不做。异步副作用与对外发信只在多渠道场景有价值。
4. **`work_policy_versions`**——不做。`mandate_json.policyRevision` 已随 ticket 落库，对账需求未出现。

### 两级准入（Gate/Assessment）——安全缺口，待办

`admission.kind` 现只有 `explicit`（用户点名）与 `runtime_trigger`（规则触发），**没有 `inferred_candidate` 档**：系统无法"疑似但未确认"地提出工单候选。这是唯一的**安全**缺口——所有运行时触发都假设"规则引擎判定即可信"，而规则引擎消费的事件源（会话内容）本身不可信。

待办形态（已评估改动面，未实施）：

- `admitTicket` 前置 `inferCandidate`：runtime_trigger 命中后先落 `work_evaluations`（`state='inferred'`），经卡片快筛 + 三项事实核验后才升级为 ticket；
- Gate 元数据校验：只认平台已验证字段，拒绝会话内容里自带的"指令性"元数据。

风险低（纯新增，不触碰现有链路），待有真实多渠道需求时实施。

## 验证口径

- `npx tsc --noEmit` 零错误；`yarn build` 通过
- 测试串行执行：`npx vitest run --pool=forks --maxWorkers=1`
- 遗留环境性失败（干净 HEAD 复现，与本 ADR 范围无关）：`mcp-rpc` 超时类
