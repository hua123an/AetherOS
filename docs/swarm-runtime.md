# Swarm runtime

`swarm` 是 AetherOS 里的多 agent 协作层：多个会话共用一个 append-only 消息板，靠 park/wake
状态机决定谁该醒。它**不含 agent runtime**——不建会话、不调用模型、不 fork Pi。会话的创建与恢复
由 daemon 通过 `SwarmRuntimePort` 提供。

代码在 `packages/superagent/src/swarm/`，对外入口 `@aether/superagent/swarm`。

## 为什么不是 superagent 的第二套

| | superagent | swarm |
|---|---|---|
| 单位 | WorkTicket（触发来的工作项） | 成员（各自一个 conversation） |
| 协作 | 无，票与票独立 | 有，共享 board + @mention 路由 |
| 状态 | SQLite（票据 / 指派 / 通知） | 每 swarm 一个目录：`board.jsonl` + `members.json` |
| 唤醒 | Supervisor 调度空闲 lane | `wake` 状态机，按 seq 水位 |

两者共用同一条 Pi runtime，不新增 provider、路由或降级链。swarm 是"多会话协作"的编排，
superagent 是"外部事件派活"的队列，可以并存：票派给某个成员跑，成员之间用 board 协调。

## 落盘布局

```
<appData>/swarm/<coordinatorConversationId>/
├── swarm.json     {version, swarmId, coordinatorConversationId, title, backend, createdAt}
├── members.json   {title, members: {name: SwarmMember}}
└── board.jsonl    一行一帖，只追加
```

`board.jsonl` 是唯一事实来源：频道元信息从 control 帖重放得出（`channelsAt`），不另存一份，
所以重启不需迁移，重放同一份日志得到同一个视图。

写 `members.json` 走 temp 文件 + rename，并且**按 store 串行化**：两个 post 落在同一个 tick 里
不会互相覆盖 roster。

## 状态机

```
add ──► waiting ──(@name)──► working ──acknowledge()──► waiting
          ▲                     │
          └──── park 被拒绝 ─────┘   （有未读且点名自己 → 不许睡）

进程重启：waiting ──► stopped ──(有名发帖 / rehydrate)──► working
kill：任何状态 ──► killed（终态，名字不可复用）
```

不变式，测试逐条覆盖（`apps/node-daemon/test/swarm-core.test.mjs`）：

1. **睡着不花钱**：`waiting` 不产生任何调用；只有 `wake` 才会触发 `runtime.resume`。
2. **点名才醒**：`mentions` 模式下，未点名的帖子只增不减 `lastReadSeq`，不唤醒。
3. **在回合中排队**：`working` 时不重复唤醒（`decideWake` 返回 `busy`），帖子留到下一次。
4. **唤醒不等于读**：`wake` 只推进 `lastNudgedSeq`；`acknowledge()` 才推进 `lastReadSeq`。
   默认只推进到被唤醒的那条，因此中途到达的帖子仍会再次唤醒它。
5. **`@name` 是门铃不是 CC**：一次点名 = 一次 `resume` = 一个计费回合。
6. **killed 不可复用**：同名重建直接报错，避免历史产生歧义。

## daemon 侧已接好（`apps/node-daemon/src/swarm-ops.ts`）

宿主只提供三件事：建会话、唤醒一次回合、注册工具。其余都在包里。

### 存储位置

```
<AETHER_DIR>/swarm/<coordinatorSessionId>/
├── swarm.json   members.json   board.jsonl     ← 见上
<AETHER_DIR>/swarm/members/<memberSessionId>.json   ← { coordinator, name } 反查表
```

成员是**真会话**（`createSession` 写进 `instances.json`，名字 `swarm · <name>`），所以它有自己的
journal 转录，重启后 `readAgentHistory` 能接着上一轮继续。

### 回合生命周期

```
board 有 @它 的帖
  └─ wake → resume → runPiTurn(history=该会话转录, tools=文件工具+swarm工具)
        ├─ 成功 → acknowledge(name)：游标推进到"被唤醒的那条"
        └─ 失败 → release(name)：只放回 waiting，游标不动 → 同一帖会再次唤醒它
```

`acknowledge` 落在 `lastNudgedSeq` 而不是 board head，所以回合进行中到达的帖子会再唤醒一次，
不会被顺手吞掉。失败用 `release` 而不是 `park`，因为 `park` 会写 `lastParkBlockedSeq`，
一次失败就再也不重试了。

回路里有四条踩过的坑，都在 `packages/superagent/src/swarm/` 里固定住了：

1. **brief 必须自己开第一回合。** 成员的游标落在 brief 之后（否则同一段 brief 会被当新活再派一次），
   所以唤醒引擎永远不会为 brief 唤醒它。`add` 在落盘后直接把 brief 作为首轮投递给 `runtime.resume`，
   失败就 `release` 并记录原因。少了这一步，板上全是 brief、成员全是 `waiting`，任务一步不动。
2. **每次唤醒都是新指令，不是 `continue()`。** `continueFromCheckpoint` 续的是"上一轮没说完的话"，
   要求转录末条是 user；worker 刚干完一轮，末条必然是 assistant，续写必然报
   `Cannot continue from message role: assistant`。worker 用 `continueFromCheckpoint: false`，
   借助会话历史保留上下文即可。
3. **`swarm_wait` 是 park，不是阻塞。** 成员在回合内时唤醒引擎视它 in flight，阻塞等待等于
   等一个永远不会来的门铃。工具改成调用停手守卫 `service.park(name)`：有事就返回那一条，
   没事就告诉模型"结束回合"，真正的唤醒交给引擎。
4. **起不来的 worker 必须可见。** 首轮失败的成员会和"没活可干"长得一模一样，所以失败原因
   落在 `members.json` 的 `lastError` 上，`/swarm status` 会带 `⚠` 打出来，成功跑一轮后清空。

另外 worker 回合记在 **interactive** 预算上（`executionSource: "swarm_worker"` 归到 personal），
不是后台执行池：`executionLimit` 只有 70k，三个 worker 并发会互相把预算吃光（30k/30k/10k），
在改第一个文件之前就被判超支。

### RPC（都走 `{type:"app", op:{name, sessionId, ...}}`）

| op | 参数 | 说明 |
|---|---|---|
| `swarm_status` | `sessionId` | 标题、head、成员与 unread |
| `swarm_snapshot` | `sessionId` | 板 + roster 全量（给 UI 用） |
| `swarm_add` | `member, brief, model?, channels?` | 建成员并公开发 brief |
| `swarm_kill` | `member` | 终态，名字不可复用 |
| `swarm_post` | `text, channel?` | 以当前身份发帖 |
| `swarm_read` | `since?, channel?, limit?` | 按游标读 |
| `swarm_wait` | `since?, mentionsOnly?, timeoutMs?` | 长轮询 |
| `swarm_ack` | `seq?` | 回合成功结束 |
| `swarm_release` | — | 回合失败，保留游标 |
| `swarm_park` | — | stop hook：`{wake:true}` 表示不许睡 |

`sessionId` 传协调者会话时身份是 `coordinator`；传成员会话时按反查表解析成它的名字。

### 工具注入点

三个交互式回合的 `tools` 都过 `withSwarmTools(sessionId, tools)`：

- `handleRequest` 主对话提交（`request.sessionId`）
- `startLanPrompt`
- `resumeInterruptedConversationSubmission`

注入失败只打日志、退化为原工具集 —— **swarm 工具不能成为对话起不来的原因**。

## `/swarm` 命令（只写需求）

| 输入 | 行为 |
|---|---|
| `/swarm 修一下 lexer 测试` | 协调者拿到需求 + 一段"自己决定拆几个 worker"的 brief，跑一个正常回合，由它调 `swarm add` 派活 |
| `/swarm` | 只回成员状态（谁在等/在跑/未读几条），不叫模型 |

**不解析成员名**：谁来干、几个人，是协调者的判断，不是命令行参数。`@` 完全不参与（那是文件引用）。

命中时 daemon 只做两件事：给 swarm 落一个标题（需求首行，最多 80 字），把 brief 拼进这一回合的
prompt。用户消息本身按原样进 journal；模型看到的是 brief + 需求原文。`brief` 见
`packages/superagent/src/swarm/commands.ts` 的 `renderSwarmBrief`：

- 按真正能并行的部分拆活，一个 worker 一个文件/目标/问题
- `brief` 必须自包含（worker 看不到这段对话）
- 每 2–4 个 worker 配一个 verifier
- 协调者不写代码，派完就结束回合

## 只读协调者守卫（默认开）

Antigravity 把"协调者不做活"写在 skill 里，是劝。这里多给一副牙，**默认就开着**：

```
/swarm guard off   → 关掉（真的想让协调者自己动手时）
/swarm guard on    → 再打开
```

判定是 `swarmCoordinatorReadOnly !== false`：没设置 = 开。默认关的安全带等于没有安全带 ——
等协调者已经自己干完活再打开，那叫善后，不叫预防。

开启后，**当这个会话是协调者且板上有未 kill 的 worker 时**，它的 `write` / `edit` 直接抛错：

```
Blocked: this conversation is a swarm coordinator and its swarm still has live workers.
The coordinator does not edit files: delegate it instead.
  · swarm{action:"add", name, brief} — hand the change to a worker
  · swarm{action:"kill", name} — if the user wants you to do it yourself, kill the workers first
```

三条边界：

- **没有 worker 时不拦**：协调者一个人干活是完全正常的。
- **`bash` 不拦**：跑测试、看日志是协调者该干的事；一个能被绕过的守卫不该顺手把正常流程也打断。
- **成员不受影响**：守卫只作用于 `self === "coordinator"` 的会话。

实现：`apps/node-daemon/src/agent/swarm-guard.ts`（纯函数，4 个单测）+ `swarm-ops.ts` 的
`coordinatorGuardState`（读 `app_settings.json` 与 roster 决定 active）。

## UI 侧（已接真数据）

| 文件 | 作用 |
|---|---|
| `web/lib/swarm-types.ts` | `SwarmSnapshot` 类型 + `mapSwarmSnapshotToWorkflow()` 纯映射 |
| `web/lib/swarm-live.ts` | `useSwarmWorkflow(sessionId, enabled)`：面板打开时每 2.5s 读 `swarm_snapshot` |
| `web/api.ts` | `swarmSnapshot / swarmStatus / swarmAdd / swarmKill / swarmPost / swarmRead` |
| `electron/main.ts` | 对应 `case` 把 IPC 通道透传成 daemon 的 `app` op |
| `web/components/.../workspace-preview.tsx` | 换成 hook + composer 工具栏的泳道按钮 |

之前 `setSwarmCanvasOpen(true)` **没有任何调用点**，面板实际上打不开；现在 composer 工具栏
（回形针旁边）有一个「多智能体协同泳道」按钮。

映射规则：

| daemon | 泳道 |
|---|---|
| `phase`: working / waiting / stopped / killed | `status`: running / waiting / idle / error |
| `role`: coordinator / worker / narrator / monitor | 泳道角色: lead / coder / researcher / auditor |
| 每条非 `control` 帖 | 一个 `completed` step，标题 `#seq` + 首行 |
| 正在回合中的成员 | 额外一条 `running` step |

**读不建状态**：`swarm_snapshot` / `swarm_status` 在 `swarm.json` 不存在时直接返回空，
所以打开面板不会给每个会话凭空造一个 swarm（这个坑一开始踩了，`swarm_status` 会 initialize）。

## 验证

```bash
yarn --cwd apps/node-daemon build          # 含 packages/superagent
cd apps/node-daemon && npx vitest run test/swarm-core.test.mjs test/swarm-rpc.test.mjs --pool=forks
yarn typecheck && yarn test      # 桌面 585 例，含 web/lib/swarm-snapshot.test.ts 的 5 例映射
yarn build                       # vite + electron + stage daemon
```

`swarm-core`（13 例）锁住状态机、brief 首投、失败可见性、工具描述与 `/swarm` 解析；`swarm-guard`（5 例）锁住只读守卫的边界与默认值；`swarm-rpc`（1 例）起真 daemon 走 socket，
断言 `swarm_add` 会开一个新会话、brief 公开在板上、未点名的帖不唤醒成员、磁盘布局正确、
kill 是终态、`/swarm 修一下 lexer 测试` 会把标题落到 swarm.json 但**不直接发帖**（派活是模型的判断）。

## 已知取舍

- **广播式协作的成本是 O(成员 × 帖子)**：`@all` 一次唤醒全员。这里把默认值做对
  （休眠零成本、`mentions_only` 默认 true），但 `@all` 的滥用仍然只能靠纪律约束。
- **没有外部 watchdog**：`monitor` 角色可以后期加，但更好的做法是 daemon 里一个不进模型上下文的
  定时器，检查"全 swarm 静默且目标未达成"。
- **backend 只有 local**：`SwarmMeta.backend` 目前是字面量 `"local"`。要做云端只需实现另一个
  store，service 不用改。
