# DeepSeek SuperAgent：运行记录与实现分析

分析对象：`/Users/huaan/dsh-superagent-prototype`，提交 `8c32a9d`（2026-10-31）。运行时为本机 `/Users/huaan/deepseek-harness-master`，版本 `0.2.1-rc.2`。本记录日期为 2026-11-04，区分原型源码实际行为与尚未验收的外部链路。

## 原型运行验证记录

- 独立 profile：`~/.dsh/profiles/superagent`，由 Web 模板创建，通过 Harness 的 plugin 命令安装本地 bundle。
- 服务入口：`http://127.0.0.1:3082`。Web 宿主需要本机启动日志提供的登录 token；这里不记录 token。
- 启动脚本：`~/.dsh/profiles/superagent/run.sh`。脚本从 AetherOS 密钥文件读取密钥并注入进程环境；YAML 只保存 `apiKeyEnv` 引用。
- 评估、执行和新会话默认模型均配置为 `aether-gateway / google/gemini-3.8-flash`，API 地址为 `http://127.0.0.1:8788/v1`。
- 原型管理 API 已启动，`state` 报告 `runtime=paused`、`setupPending`、`repositoryUnset`。这表示服务在等待仓库配置，尚未开始评估、执行和发消息。
- 另起独立 `DSH_HOME` 的 Harness headless 会话已实际调用同一网关模型，退出码为 0，返回 `DSH_MODEL_OK`。证据：`/tmp/dsh-aether-model-probe.log`，隔离会话目录 `/tmp/dsh-probe-824h8u8y`。
- 仓库自带检查此前通过：类型检查、59 个测试文件 / 1197 项测试及构建。这些是本地检查，不代表真实 GitHub 或飞书端到端验收。

完成源码研究后，已停止未配置仓库且空闲的原型进程；profile 和启动脚本保留，后续改造在 AetherOS 项目中进行。

真实外部体验还需要指定 GitHub 仓库和专用 agent 账号。原型使用登录到该账号的 `gh` CLI 读取通知、评论和推送，并不通过 GitHub App 或 webhook 替代账号。飞书是可选来源。

## 它在用户和执行 agent 之间负责什么

中间层维护长期工作关系：这条消息属于哪个讨论、是否有权发起任务、是否应接到现有工作、目前谁在决定、结果该回哪里。Harness 提供具体模型调用、Session、工具、后台任务和插件宿主。SuperAgent 用这些能力组成一个主会话和每工单一个 worker 会话。

```mermaid
flowchart TD
  source[GitHub / 飞书 Source] --> trigger[去重 Trigger / 更新 Thread]
  trigger --> subscribed{已有订阅工单?}
  subscribed -->|是| input[作为 Input 送给工单]
  subscribed -->|无人拥有的消息| gate[Policy gate]
  input --> worker[Ticket 的 worker]
  worker -->|超出 scope / 路由错误| handback[handback 等待所有 owner 释放]
  handback --> gate
  gate --> eval[Thread 内单个 Eval]
  eval --> main[主会话: 显式请求路由 / 推断请求评估]
  main -->|accept| ticket[Ticket + Mandate]
  main -->|attach / stop / ignore| command[Engine 事务命令]
  ticket --> assignment[Assignment]
  assignment --> effects[持久化 Effects]
  effects --> executor[DshExecutor / worker Session]
  executor --> report[结构化 Report / 问题 / PR]
  report --> outbox[Channel + Outbox 回执]
  outbox --> source
```

## 领域对象及关键约束

定义集中在 `src/core/model.ts`，业务修改统一由 `src/core/engine.ts` 进入事务。

| 对象 | 保存的事实 | 核心约束 |
|---|---|---|
| Source | 来源类型、监听范围、账号、读取位置 | 在入口丢弃 agent 自己的消息；重启利用游标补读 |
| Trigger | 不可变外部事件、来源身份、正文、时间、Thread 列表 | 按稳定 ID 去重；正文和 metadata 本身不授予权限 |
| Thread | 有序事件、关联讨论、订阅者、待评估批次 | 同一 Thread 同时最多一个 Eval；第一 Thread 是主评估线程 |
| Eval / Decision | 一批 Trigger 的授权强度、主事件、策略版本、判断结果 | 旧 Eval 的结果不得作用于新 Eval；已生成工单的 Trigger 不再生成第二张 |
| Mandate | 工单被授权做什么、谁授权、基于哪条规则或准入条件 | worker 处理后续消息仍受原范围约束；恢复已结束工作前重新校验 |
| Ticket | 长期任务、Inputs、订阅、问题、跟踪 PR、执行历史 | 一个任务可以有多个执行尝试；结束并不一定意味着永久不能继续 |
| Assignment | 一次执行的状态、交付记录、worker 报告 | 与长期 Ticket 分开；重启或重试可以产生后继执行尝试 |
| Channel / Outbox receipt | 回复地址、发送回执、状态 | 结果回原讨论；重试和去重不依赖模型记忆 |

## 1. 事件接入：先投递已有工作，再考虑新任务

`core/intake.ts::receive` 在 Engine 事务中依次规范化时间、按 Trigger ID 去重、检查 Source scope、保存事件、记录 Thread 关联、向订阅 Ticket 扇出 Input，并保存 disposition 审计记录。

它随后判断是否有 worker 正在拥有这条人类消息的决定权。没有 owner 才将消息放入主 Thread 的 Eval 队列。仅作为 context 订阅的讨论不授予该 Ticket 对人类请求的所有权。机器人和 CI 的上下文投递也不会增加工单权限。

人类在已有工单自己的讨论里继续发消息，通常先由该 worker 处理。主会话不能同时把这条消息当成新任务接单；worker 发现超出范围时调用 handback。多个 worker 都拥有消息时，要等所有 owner 释放，才进行新评估。

## 2. 授权与评估：代码设门槛，模型作语义判断

`policy.ts::settingsPolicy` 负责 gate、`admitsInferred` 和 Mandate 重校验。来源身份保留在各自命名空间，不把 GitHub login 与飞书身份自动等同。

- 白名单人类明确提及 agent 是 explicit 请求。来源准入表也能配置 explicit / inferred / ignore。
- 白名单 bot 只能产生 inferred 候选，不能因 @agent 就变成 explicit；未允许的 bot 被 gate 拒绝。
- `off` 禁止推断接单；`observe` 保留“本来会接受”的判断但不执行；`auto` 才能按启用规则接受 inferred 工作。显式请求仍可路由。
- gate 也区分来源是否真的观察该范围、是否只监听提及、是否为已有任务的 follow-up。

`core/evals.ts::start` 将同一 Thread 等待的消息合成一个 Eval，选择最强授权事件作为 primary，记录 `policyVersion`，再请求 Assessor。`app/assessment.ts::MasterAssessor` 将候选卡片及有限上下文送入长期主 Session。

显式请求走 `orchestrator_route`，可 accept、attach、stop、ignore。推断接单走 `orchestrator_eval_decide`，接受前要求：每个启用规则恰好评估一次、命中规则、实施意图明确、目标已有依据、不需要未决设计选择、存在意图证据。模型输出经过严格 schema 和 Engine 再校验，不能直接写数据库。

Eval 的超时从候选真正送达主会话后开始计算；未送达不消耗判断时间。超时允许重新排队两次，再记录 unavailable。暂停期间冻结计时；策略改变会废弃进行中的旧评估并重评，避免应用过期判断。

## 3. 执行：持久工单、持久会话、可更替的执行尝试

`core/tickets.ts` 创建 Ticket、Mandate、初始 Assignment 和讨论订阅。`executor/dsh.ts` 把启动登记成 `launch` effect，由 `DshExecutor` 执行，而不是在受理请求中直接调用模型。

每个 Ticket 有 `worker-<ticketId>` Session 及自己的目录。目录不存在时才运行 prepare 命令，通常用 Git worktree；原型没有强制所有人都使用 worktree，没有 prepare 则创建空目录。prepare 最长十分钟；失败立即把任务标为失败，避免拿半成品目录自动继续。

worker 使用专用 preset，主会话使用 router preset。worker 获得执行工具及结构化上下文读取、acknowledgement、report、follow-thread、handback 等领域工具。主会话拥有路由和评估工具。角色接口、工具 schema 和 Engine 校验一起限制可执行操作。

槽位在异步启动前同步保留，避免并发抢占。默认三个正常 worker 槽位；人类追问或状态请求可以使用一个额外槽位，并优先于新任务。worker 的前台 shell 五秒后转后台，后台任务结束还能唤醒其会话，不能仅凭一次模型返回就认定任务完成。

网络和模型的临时失败可以有限退避重试；prepare 失败和一般业务失败等待人工。`Later` 表示暂停或没有槽位，只延后，不计为失败。

## 4. 追问、问题与结果不是一段最终文本

worker Report 有 `progress / waiting / ready / blocked / failed / dropped`，并能携带结构化 `question`、问题来源 `askedBy` 和被回答的问题 `answers`。Input 区分已送达 Session 与被 worker 真正读取；这些记录用于结束、恢复和消息所有权判断。

`core/stage.ts` 从事实推导界面状态，优先显示交付失败、待人回答、待审查、被阻塞或失败。等待人工时，自动消息可以先作为上下文保存，避免 CI 更新反复打断待决问题。

ready 不总是结束 Ticket：没有跟踪 PR 的工作可以直接 completed；有 PR 的任务会等待相关 PR 合并或关闭。讨论里的新的人类消息可以在原 Mandate 仍有效时唤醒自动结束的 Ticket；人类手动停止的 Ticket 不自动恢复。

## 5. 持久化、恢复与发送

`app/store.ts` 使用 SQLite WAL 和 FULL synchronous；Runtime 在打开数据库前先锁 stateDir。源码当前 schema 为 11，仅支持约定的迁移路径。Engine 修改领域状态时同步登记 Effects，外部动作只在事务提交之后执行。

`app/effects.ts` 是按 kind/key 持久化的副作用队列：assessment、launch、delivery、relay、notice、reply 各有并发和退避策略。同一等待 key 可以更新 payload；generation 防止旧尝试完成后删掉后来更新的任务。`app/passes.ts` 将事件触发与两秒周期扫描合并串行推进。

重启恢复会检查 Assignment 报告及报告后的交付事实。尚在忙的工作创建后继 Assignment，并注入“先检查 worktree、git 和 GitHub 状态，避免重复外部操作”的恢复说明；已经稳定等待/ready/blocked/failed 且没有后续交付的尝试可保留 Session。pending 启动按受理时间恢复；失败任务仍等人处理。

`app/outbox.ts` 把发送回执和 reply effect 一起持久化。回复按 Ticket 与会话保持顺序；来源关闭时等待，目标被忽略或永久不存在时终结回执。撤回旧问题会取消未发送回复。持久回执降低重复消息风险，但不能把外部服务的“发送成功后本机尚未落回执即崩溃”一般性地视为已解决的分布式 exactly-once。

## 6. 来源、提示词与面板

GitHub 实现位于 `sources/github.ts` 及 github-* 模块，主要是通知轮询、订阅讨论补读、PR 和 CI 变化观察、游标与失败恢复。它不是我们当前 webhook 接口的同一种接入策略。`gh` 的账号、仓库推送权限、git credential helper 会在 Setup 阶段检查。

飞书实现位于 `sources/feishu*.ts`，包含提及/私聊、群历史补收、订阅线程轮询、图片及 bot CLI 身份检查。Source kind/instance 与读写 Channel 接口使核心不依赖 GitHub 或飞书原始 payload。

`app/prompts.ts` 按 orchestrator / worker 组合内置提示、团队配置、规则和环境。提示与设置有版本记录及乐观并发 revision；更新内置默认后保留团队覆盖，并标记需要审阅的变化。业务可配置文字与宿主硬约束分开。

`client/overview.tsx` 优先列需要人的工单和系统问题，并显示 24 小时流量、worker 负载。设置、来源、规则、执行器、提示、Thread、Trigger、Eval 和 Ticket 都有对应视图，可追踪“为什么没有工作”而非只看聊天记录。

Setup 未通过时先注册管理接口，界面仍可用，评估/执行/回传停止。本机启动验证观察到的正是这个状态，这是由 `Runtime.initialize` 的启动顺序决定的。

## 与 AetherOS 当前 Rust 实现的差距

最初验证通过的是 AetherOS 的“受理→队列→独立 worktree→执行→报告→停止/重启状态”链路，并不等价于已经复刻以上整个原型。后续本轮补入明确绑定工单的持久追问及无工具范围判断，使用方式见 [运行说明](superagent-runtime.md)。下表反映加入这一轮改动后的代码范围；验证结果以本轮交付说明为准。

| 机制 | 原型 | AetherOS 当前实现 |
|---|---|---|
| 事件来源 | 通知轮询、订阅补读、PR/CI、飞书 | 桌面/手机手动委派、签名 webhook、可配置 EventBus |
| gate 与评估 | 准入表、规则、显式路由、模型评估、审计证据 | 来源新任务和追问均有无工具模型评估；宿主校验 actor、规则、原文证据和方向，保留审计结果 |
| Thread 与追问所有权 | 多 Thread 订阅、context 区分、worker owner、handback | 持久订阅、owner 输入、context-only 事实及全部 owner handback 后重新评估 |
| 执行会话 | Ticket 长期 Session、连续 Input、后继 Assignment | worker Session 与 journal 保留；显式追问复用 worktree 和会话，生成后继 Assignment |
| 队列 | 多种 Effects 与 Outbox 收据分别持久化 | 事务 Effects（ticket/input/eval/notification）、generation、退避、明确 ACK 的本地 Outbox；未启用外部回传 |
| 重启 | 检查执行事实并按情况继续/重建尝试 | 未领取任务继续；已领取/运行任务标失败待人处理 |
| 工作完成 | 结构化问题、PR 跟踪、ready 与 ended 分离、自动续接 | 结构化问题/阻塞/审查报告、人工结束及继续；没有 PR/CI 自动观察 |
| 并发交互 | 正常槽位 + 人类追问额外槽位 | 可配置正常槽位、人类追问额外槽位、同工单互斥与 FIFO |
| 提示与策略版本 | 历史、覆盖差异、运行中评估失效与授权重验 | 策略 revision 历史、乐观更新、运行中评估失效、启动与续接重验；没有团队提示词覆盖差异界面 |

Rust 后续改造宜按依赖推进：先补领域对象、所有权及纯状态机；再补事务 Effects/Outbox；再做主会话 Assessor 与模型工具；之后把 worker 改成持久 Input/Report 协议；最后接来源游标、PR 生命周期和人工面板。直接继续增加 Source 接口不足以补齐中间层。

## 源码阅读索引

路径均相对 `/Users/huaan/dsh-superagent-prototype`。

| 问题 | 阅读入口 |
|---|---|
| 服务为什么启动但不执行 | `src/app/runtime.ts::initialize`、`app/setup.ts`、`app/passes.ts::pump` |
| 消息是否重复、属于谁 | `core/intake.ts::receive`、`core/part.ts`、`core/model.ts` |
| 谁授权、模型能否接单 | `policy.ts::settingsPolicy/assessmentOutcome`、`core/evals.ts`、`app/assessment.ts` |
| 主会话可执行哪些领域命令 | `core/engine.ts`、`app/tools/main.ts` |
| 追问和已结束任务如何恢复 | `core/tickets.ts::attach/wake`、`core/evals.ts::handback` |
| worker 何时真正读到消息 | `executor/dsh.ts`、`app/sessions.ts`、`core/assignments.ts` |
| 结果为什么还没有结束 | `core/assignments.ts::report`、`core/tickets.ts::followsDone`、`core/stage.ts` |
| 崩溃、暂停、重试怎么办 | `app/store.ts`、`app/effects.ts`、`executor/dsh.ts::resume` |
| 消息如何回到来源 | `core/replies.ts`、`app/outbox.ts`、`sources/registry.ts`、`sources/*-channel.ts` |
| 策略、提示词与模型怎么改 | `app/settings.ts`、`app/prompts.ts`、`app/role-models.ts` |
| 如何扩展用户自己的 App | `docs/008-cookbook.md`、`sources/kind.ts`、`sources/host.ts` |

## 验证边界

目前确认的是：原型源码和依赖可构建、原有检查通过、真实 Web/管理服务已加载 bundle、评估与执行模型配置已保存、独立 Harness 会话可真实访问 AetherOS 模型网关。没有确认真实 GitHub 投递/推送/PR 或飞书收发；缺少账号与仓库配置时不能宣称这些链路已验收。

源码也明确说明：论文中的部分设计尚未实现在公开原型里；完整复现论文、公开原型和视频讲解是三个不同的验收范围。本记录以已克隆提交的源码为准。
