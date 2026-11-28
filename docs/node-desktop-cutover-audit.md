# Node/Pi 桌面切换缺口审计

审计基准：当前工作树代码。Node daemon 仍使用独立 `aether-node.sock`，下列内容区分“能切换聊天主链路”和“能完整替代桌面 daemon”。

## 当前 Node 已覆盖

- RPC envelope 与订阅响应：`apps/node-daemon/src/protocol.ts:17-41`；已对照 `crates/aether-proto/src/lib.rs`，response/event 字段形状一致。
- health、list/create/rename/delete/workspace session、subscribe/unsubscribe、stop、Pi prompt/abort/active-turn steer/follow_up：`apps/node-daemon/src/index.ts`；session metadata persistence 在 `apps/node-daemon/src/sessions.ts`。
- Pi prompt 从 Aether JSONL 回放上下文、追加消息、转发 Pi 事件；journal 实现见 `apps/node-daemon/src/journal.ts:38-79`。
- app 查询支持 `get_snapshot`、`list_tasks`、`list_personal_goals`、`list_personal_memories`、`get_conversation`：`apps/node-daemon/src/index.ts`。SQLite 仍只读。

## 切换“聊天最小主链路”的必需项

1. **桌面启动与连接改造**：Tauri 当前启动 Rust daemon supervisor（`apps/desktop/src-tauri/src/lib.rs:49-51`），daemon client 处理 Rust daemon 的 `ServerMessage::Event`（`apps/desktop/src-tauri/src/daemon_client.rs:469-471`）。要切换，必须能启动/停止 Node、连到目标 socket，并正确报告 Node 健康状态；现在 Node 只阻止自己占用生产 `aether.sock`（`apps/node-daemon/src/index.ts:328-331`）。
2. **会话生命周期补齐**：桌面创建会话后自动订阅（`apps/desktop/src-tauri/src/ipc_handlers.rs:992-1046`）；Node 已支持 create/rename/delete/workspace snapshot 操作。删除目前只移除 snapshot metadata，journal 保留，尚未复刻 Rust 的完整删除语义与一致性。
3. **聊天 RPC 兼容**：桌面 `send_message` 附带 `submissionId`、`streamingBehavior`、图片并支持 `whenBusy` 语义（`ipc_handlers.rs:1391-1474`）；Node 已支持 prompt、图像、abort，以及活动 Pi session 上的 steer/follow_up，但未实现 Rust 的持久队列、submission exactly-once 与崩溃修复。桌面的 `watch_conversation`、compact、fork/clone、树查询、会话命令等 RPC 也未支持（`ipc_handlers.rs:1375-1388,1476-1760`）。
4. **事件契约归一化**：Tauri 把 daemon event 原样包装成 `aether:conversation-event`，前端监听此事件（`apps/desktop/src-tauri/src/lib.rs:53-60`；`apps/desktop/web/api.ts` 的 `onConversationEvent`）。Pi 的 `AgentSessionEvent` 现在原样透传，已匹配部分前端消费的 `message_update`、`tool_execution_*` 事件形状；自定义 `pi_turn_complete`/`pi_error` 还需定义 UI 语义，任务队列、稳定错误字段和重连恢复事件仍未完成。Node event 的 JSON frame 结构本身与共享 envelope 一致。
5. **快照语义**：`get_snapshot` 聚合健康、会话、任务与 runs（`ipc_handlers.rs:767-875`）；Node 已提供同名 app op，但尚未与 Tauri 的 daemon client 路径对接，health 的版本字段仍是预览值，`running/dispatching` 只反映当前 Node 进程内 turn。侧栏/状态栏切到 Node 前须保证字段语义一致。

## 完整桌面 daemon 替代还需

- **模型与设置**：Node 已只读加载 Aether `agent/models.json`、`agent/settings.json`、`agent/app_settings.json`，并在 Pi runtime 内注册 provider 与默认模型（`apps/node-daemon/src/agent/model-config.ts`）；provider 管理 UI、available model catalog、每会话 thinking 设置尚未接入（`ipc_handlers.rs:2150-2445`）。API 协议按 provider ID 推断，真实配置仍需验证。
- **任务和 Agent OS**：任务/run 日志写入、Scheduler、SuperAgent/subagent、proactive、cloud sync、LAN、审批/授权与完整 Gateway 执行。Pi 当前只挂接 workspace 内的 read/list/literal-search 三个只读工具；Node app operation 目前仅只读任务/目标/记忆列表。
- **应用和系统桥接**：OAuth callback、Git、workspace/files、编辑器、tray/window 等仍由 Tauri/Rust 处理；若保留 Tauri 壳可继续由壳负责，但它们依赖的业务操作仍需 Node app RPC 或明确留在原生壳。
- **数据写入与恢复**：任务/记忆/设置 SQLite 写入、submission exactly-once、崩溃后 turn repair、队列持久化和 session rename/delete 的 journal 一致性。当前 Node journal 是追加写，SQLite 仍只读。

## 推荐切换门槛

先只切聊天主链路：Node daemon lifecycle + health/snapshot + create/list/rename/delete/workspace + prompt/abort/subscribe + 前端事件归一化 + 模型选择/凭据设置。该范围还须有隔离 daemon 的 prompt/abort/restart journal-replay 冒烟证据。

全桌面替代须覆盖桌面正在调用的 app operation 清单，并迁完任务调度、授权工具、数据写入和恢复；之后才能移除 Rust daemon/engine。当前 Node build 通过只证明编译，尚没有真实 Provider 的端到端调用证据。
