# ADR: Memory V2 事件溯源闭环与检索预算

状态：已实施（2026-12-05 ~ 12-06，commits `c7df33a` → `c8ce01e`）
范围：`apps/node-daemon`（mem-engine / memory-ops / semantic-memory / context-builder / context-formatter / index / database migration v25）

## 背景

Memory V1 为定时同步快照模型：无事件溯源、无置信度反馈、检索阈值散落多处、运行时上下文注入无预算约束（MEMORY.md 与记忆引用可无限溢出，出现大量零内容占位引用）。本 ADR 记录 V2 实施中的关键决策与已知遗留债。

## 决策

### D1 阈值统一 0.35/0.44 → 0.42（行为变更）

`semantic-memory.ts` 原有两处独立阈值（vectorMinSimilarity 0.44 / graph-extension 0.35）统一进 `MEMORY_RETRIEVAL_CONFIG`，统一后取 0.42。**这是 `memory_search` 的行为变更**：原先 0.35~0.44 之间的弱相关图扩展命中不再返回。取 0.42 而非 0.44 是为保留 graph-extension 通道的有效性。Phase 4 评测（`memory-quality-eval.test.mjs`）在该阈值下 recall 0.83 / MRR 1.00 / 错误注入 0 / 泄漏 0。

### D2 superseded_by 墓碑：合并只写指针，永不硬删

记忆合并时原条目写入 `superseded_by` 指针后保留为墓碑行；墓碑从召回（recall）、衰减（decay）、修剪（prune）三条路径统一过滤。回滚 = 清除指针，O(1)。

### D3 事件参数为可选尾参（契约 B）

`captureMemoryEvents` 类事件以**可选最后一个参数**传入各记忆写入函数：不传 = 与 V1 行为逐字节一致；传了 = 记录事件供反馈层消费。避免一次性翻转全部调用点。

### D4 注入预算：饥饿尾部引用整条丢弃（`c8ce01e`）

`context-formatter.ts` 预算分配原先按剩余空间均摊预览，世界区域（workspace/host 传感器）过大时尾部引用被压成零内容元数据占位——花预算不产内容。现改为：预览将低于 `MIN_PREVIEW_CHARS`（80）的尾部引用**整条丢弃**并重试分配，保住头部引用的完整预览；被丢弃者由 `memory_recall`（referenceId + version + nextOffset）按需续读兜底。丢弃属正常降级，上下文中的 "Additional memory references exceeded the inline budget" 提示即此路径。

### D5 反馈强化与遗忘

- 强化：命中/采纳的记忆置信度 +0.02，上限 clamp 1.0
- 遗忘：Ebbinghaus 衰减作用于 `memory_entries`，低置信度条目进入 prune 候选
- 每轮事件采集上限 20 条、单条 500 字符，敏感字段过滤在 `index.ts` 入口完成

## 已知遗留债

### L1 stepRunId 一 ID 四义（架构债，未修）

`task_runtime` 将 `stepRunId` 同时作为：① 步骤执行标识 ② `uiSessionId` 通道值 ③ MCP scope（`pi-worker-host.ts:891`）④ 审批会话标识（`index.ts:375/402`、`:871/:882`）。四语义共享一个值是隐式耦合：任一语义变更均会波及其余三个。**修复需要拆分标识通道，涉及 IPC 契约，留给下一阶段。**

### L2 摘要入库未剥离指令语气（待办）

会话摘要原样保留指令式原文（如 "请立刻调用 ask_user 工具…"）。运行时上下文以 `untrusted_memory` 隔离，当前不构成执行风险，但历史指令存在借尸还魂面。待办：摘要入库时做指令语气归一（"请立刻调用 X" → "用户要求使用 X"）。

### L3 桌面端运维入口（已解决，2026-12-06）

原记录称 `maintainMemory` 与 `listMemoryIndex` "有客户端方法但无 UI 调用"。审计发现这写反了实际情况：

- `listMemoryIndex` 一直在被调用（`App.tsx` 的 `refreshMemory` 与 `loadWorkspaceSurface` 各一处），数据已进 `workspaceMemory` state；
- `maintainMemory` 是**半接线**：`App.tsx` 定义了完整 handler（含错误处理与刷新）并经 `onMaintain` 传入 `memory-surface`，但 `memory-surface` 接收 prop 后从未渲染成按钮——断点在面板内部，不在 api.ts。

两者均已接线：面板头部新增「维护记忆」按钮（带 busy 态），治理面板默认展开。此项关闭。

## 验证口径

- `npx tsc --noEmit` 零错误；`yarn build` 通过
- 测试串行执行：`npx vitest run --pool=forks --maxWorkers=1`（全库并行含无关桌面/worker 失败）
- 遗留环境性失败（干净 HEAD 复现，与本 ADR 范围无关）：`mcp-rpc` / `web-tools` / `world-sensors` 超时类
