# 三底座统一抽象方案（模型配置 / 上下文 / 执行基座）

> 目标：native / pi / codex 三个执行底座共享**同一份模型配置、同一份上下文真相、同一套能力契约**。
> 任何一轮对话可以落在任意底座上执行，用户与上层调度无感。
> 状态：设计稿 v1（2026-10-26），对应未提交的 backend 抽象工作（`backend/mod.rs`、`backend/{pi,codex}.rs`、`agent_backend.rs`）。

---

## 1. 现状盘点（已统一 vs 未统一）

| 平面 | 已有 | 缺口 |
|---|---|---|
| **执行入口** | `BackendRuntime::run_turn(BackendKind, &TurnRequest)`；`TurnRequest{session_id, cwd, prompt, provider, model, cancel, event_tx}`；`BackendRun::{Completed, Unavailable}` | 入口统一了，但底座间**能力不对等**：native 有 tool budget/熔断；codex 硬编码 `approvalPolicy=never + sandbox=dangerFullAccess`；pi 走自己的审批语义。无能力声明，UI/调度无法按底座降级 |
| **模型配置** | `ModelConfig`（id/provider/base_url/api_key/context_window/max_tokens/reasoning/sampling/prompt_cache）——**只喂 native** | pi 用 `set_model` 只透传了 model id，密钥/额度仍依赖 `~/.pi` 自己的配置；codex 完全依赖 `CODEX_HOME` 的 auth。→ 三套密钥、三套额度、三套计费口径 |
| **上下文** | session journal 双写：外部底座各自存会话 + 写共享 journal；切底座时用 `context_digest` 拼接前情 | journal 只是"影子"：底座自有存储才是各自回话的权威。跨底座切换靠 digest 截断，长会话信息有损；检索/回放/审计没有一个统一 API |
| **用量** | journal 里记 usage（native 精确） | pi 的 usage 在 `message_end`、codex 在 `turn/completed.items`，语义与粒度不一致，无统一 UsageRecord |
| **策略** | `OPENPI_BACKEND` 环境变量 / settings 的 backend 字段，全局单选 | 无按任务路由（如：quick_fix→native+flash，重构→codex），无预算约束跨底座生效 |

## 2. 目标架构：四个平面

```
┌─────────────────────────────────────────────────────────┐
│  L4 策略平面  Policy                                      │
│  任务路由（任务类型/复杂度 → 底座+模型）、预算与熔断、A/B   │
├─────────────────────────────────────────────────────────┤
│  L3 执行平面  Execution                                   │
│  BackendTrait { run_turn, capabilities(), abort, … }      │
│  ├─ NativeLoop   ├─ PiRpc   ├─ CodexWs   └─ (未来可插拔)   │
├─────────────────────────────────────────────────────────┤
│  L2 上下文平面  Context（单一真源）                        │
│  ConversationContext = journal（权威）                     │
│  ├─ messages ├─ tool_results ├─ usage └─ attachments      │
│  底座自有存储 = 缓存（可随时重建）                          │
├─────────────────────────────────────────────────────────┤
│  L1 模型平面  Model                                       │
│  ModelSpec 单一真源（provider/model/api_key/窗口/能力）     │
│  → 各底座 Adapter 编译为原生格式                           │
│  ├─ native: OpenAI HTTP   ├─ pi: set_model+注入配置        │
│  └─ codex: config.toml/auth profile                      │
└─────────────────────────────────────────────────────────┘
```

## 3. 各平面设计

### L1 模型平面：`ModelSpec` 单一真源

- 现 `ModelConfig` 升格为 `ModelSpec`，新增：`capabilities: { tools, reasoning, vision }`、`cost_class`、`max_output_tokens`。
- **唯一的密钥/额度来源**。三个 adapter 把 `ModelSpec` 编译成底座原生格式：
  - **native**：现状不变（ModelConfig → HTTP）。
  - **pi**：`set_model` 扩展为下发完整 spec；pi 侧禁用本地 models.json 的密钥，全部走 OpenPI 注入（或 pi 原生支持自定义 provider 后透传）。落到 `backend/pi.rs` 的 RPC 协议扩展。
  - **codex**：spawn 时生成一次性 `CODEX_HOME/config.toml`（model_provider 指向 OpenPI 网关或直接写 base_url+api_key env），auth 模式 = apikey。落到 `backend/codex.rs` 的 `paths.codex_env()` / config 生成。
- 验收：切换底座后，同一 `ModelSpec` 在三底座产生同源的请求；密钥只存在于 `~/.openpi`，不落 `~/.pi` / `~/.codex`。

### L2 上下文平面：journal 升格为权威

- 新 API（`session_journal`）：`replay(session_id, from: Cursor) -> ConversationContext`，把"digest 拼接"升级为**全量可回放**。
- 外部底座自有存储（pi session file、codex thread store）**降级为执行缓存**：丢了对 journal 重建即可（thread/resume 失败自动新开 thread 的现有逻辑保留，作为兜底）。
- 工具结果/用量/附件统一入 journal 的事件 schema（现在 tool_result 已有；usage/attachments 补齐）。
- 验收：删掉 `~/.openpi/backends/{pi,codex}` 的全部会话缓存，任意会话仍可无损继续。

### L3 执行平面：enum match → trait + 能力契约

- `BackendRuntime` 里的 `match kind` 换成 `Box<dyn Backend>`（内部仍可 enum 优化，接口先行）：
  ```rust
  trait Backend: Send + Sync {
      fn capabilities(&self) -> &'static BackendCaps;
      async fn run_turn(&self, ctx: &TurnContext) -> Result<BackendRun>;
      async fn abort(&self, session_id: &str);
  }
  struct BackendCaps {
      streaming_reasoning: bool,   // codex 有 reasoning delta；pi 无
      fine_grained_interrupt: bool, // codex turn/interrupt；pi 只能 abort
      sandbox_models: &'static [Sandbox], // native: 现有熔断；codex: 三档
      usage_reporting: UsageGranularity,  // per_message / per_turn / none
  }
  ```
- codex 的 `dangerFullAccess` 硬编码改为 `TurnContext.sandbox` 驱动，与 native 的安全层对齐（openpi-safety 的不变量/熔断同样作用到外部底座）。
- 验收：新增第四个底座（如 gemini-cli）= 实现 trait + 一个 adapter，零改调度。

### L4 策略平面：路由与预算

- 路由输入：任务来源（proactive/手动/cron）、类型标签、历史成本、失败率。
- 规则示例：`quick_fix → native + flash`、`refactor → codex + 默认模型`、`LLM 通道故障 → 任意可用底座`（天然获得底座级故障转移，呼应 10-25 的通道事故）。
- 预算：`TurnContext.budget`（token/成本/时长），native 已有 tool budget；pi/codex 侧用事件计数 + 硬超时对齐。
- 落点：daemon 的 `agent_backend.rs`（pi 已建）扩为 PolicyEngine。

## 4. 分阶段落地

| 阶段 | 内容 | 触碰文件 | 验收 | 状态 |
|---|---|---|---|---|
| **P0** | 地基：TurnRequest/Run/Report + journal 双写 + WS 修复 + 集成测试 | backend/*, agent_backend.rs | 集成测试全绿 | ✅ 2026-10-26 |
| **P1 模型统一** | TurnRequest.spec(ModelConfig) + codex 动态 config.toml（密钥走 env 零落盘）+ pi set_model 注入 | config.rs, backend/{pi,codex}.rs | 同一密钥切底座，`~/.pi`/`~/.codex` 零密钥 | ✅ 2026-10-27 |
| **P2 策略平面** | TurnPolicy（sandbox/tool budget/time budget）+ skills 指令同源注入 + MCP 物化（mcp.json → codex config.toml） | backend/*, agent_loop.rs | 集成测试断言预算中断/密钥零落盘/MCP 块 | ✅ 2026-10-27 |
| **P3 路由与插件化** | Backend trait + `run_turn_routed`（routing.json 规则路由 + 策略覆写 + 外部底座降级链） | backend/{mod,routing}.rs, agent_loop.rs | 路由 e2e（configured=pi 规则路由到 codex） | ✅ 2026-10-27 |
| **P2.5 上下文权威化**（待做） | journal replay API；底座缓存重建；usage schema 统一 | session_journal.rs | 删缓存无损能力测试 | ⏳ |

> P3 已落地后加新底座：实现 `Backend` trait（`kind/run_turn/abort`）→ 在 `BackendRuntime` 注册 → 完成。路由规则见 `backend/routing.rs` 头注释（`$OPENPI_DIR/routing.json`）。

## 5. 风险与原则

1. **协议漂移**：codex-main 是移动目标（`--listen` 已从 JSONL 变 WebSocket）。原则：**集成测试钉协议**（codex_backend_ws_test 模式），vendor 版本锁在 `backends.lock`，升级先跑测试。
2. **密钥安全**：动态生成的 `CODEX_HOME/config.toml` 权限 0600，进程退出即删；任何底座密钥不入 journal。
3. **降级路径**：外部底座 `Unavailable` → native 兜底（已实现），路由策略不得绕过该不变量。
4. **测试纪律**：每接入一个底座能力，先写协议级集成测试（fake server），再接真实现——codex 这次的事故就是反例教材。
