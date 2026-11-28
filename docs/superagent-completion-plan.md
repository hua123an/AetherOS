# SuperAgent 剩余实现清单

用户要求继续完成尚未实现的中间层能力。本清单以本项目的 Rust 宿主为范围；飞书将来由用户自己的 App 接入，不在本轮创建外部账号或发布消息。

- [x] 事务内持久化 Effects / 本地通知 Outbox，去重、领取、重试、确认、重启恢复。
- [x] Thread 订阅及来源事件的上下文 / 人类追问归属，避免同一讨论反复新建任务。
- [x] 新任务与 handback 的持久化模型评估，保留判断证据，宿主校验规则与授权。
- [x] worker 并发槽位、人类追问优先和同工单互斥。
- [x] 结构化报告、问题、待审查 / 阻塞 / 完成状态及人工恢复入口。
- [x] 策略更新版本与启动 / 续接前重校验，运行中的工单接收变更事实。
- [x] 桌面完整工单列表、通知恢复与明确的人工作用入口。
- [x] 隔离 daemon 冒烟、模型回归、本机 Clippy、打包与安装。

外部验收条件：真实 GitHub 收发需要用户配置专用账号与仓库；手机端到端需要真机。代码应提供默认关闭的外部投递接口，未获明确授权时只投递本地通知。

验证记录（2026-11-04 晚）：

- 后端 SuperAgent 10 项、存储层全部 26 项、前端全部 514 项测试通过；桌面类型检查与生产构建通过。
- 最终联合构建的 daemon 冒烟通过：`/tmp/sa-smoke-5hh0ln0s`，日志 `/tmp/aether-sa-completion-final-smoke.log`。
- 同一 daemon 的真实 Codex 两轮与 journal 检查通过：`/tmp/ocs.Mn10IJ`；普通追问 `/tmp/ocf.dEmdwo`；图片与重启重放 `/tmp/oci.T5kast`。
- 三个真实 Gemini intake 样例通过：显式检查请求、方向明确的规则内修复、尚需讨论的设计选项；日志 `/tmp/aether-sa-completion-intake-model.log`。
- 本机 workspace/all-targets Clippy `-D warnings` 与 `yarn check:targets` 均通过；日志 `/tmp/aether-sa-completion-clippy.log`、`/tmp/aether-sa-completion-targets.log`。远端 CI 未触发，以上结果不等于 CI 通过。
- 桌面和 daemon 已原子安装并签名验证，安装后健康检查正常，39 个已有会话保留。daemon UUID `A1541BA7-43D7-392E-B09C-2CA021A7473B`，desktop UUID `CC2D7731-8014-38DB-9111-37CF6BFA0B27`。
- 数据库升级前备份：`~/.aether/backups/before-superagent-workflow-20261104-201347.db`。没有向真实会话写测试指令。
- 安装包：`target/release/bundle/AetherOS_1.2.0_x86_64.zip`，155 MiB；签名与 ZIP 完整性检查通过。桌面实际嵌入最新前端资源 `index-Dwa9shDF.js`。

范围说明：本清单覆盖本地 Rust 中间层的这批缺口。GitHub 使用签名 webhook；PR、review、check run 和 workflow run 事件现在可被观察并持久化，其中 CI bot 必须显式加入 trustedBots，且 observe 模式只记录事实。通知游标轮询、PR/CI 状态回填、自动外部发信和团队提示词覆盖差异界面仍未实现。飞书由用户自己的 App 后续接入。手机新界面与真实外部账号需另行验收，不在本轮伪报完成。

安装后只读验证：daemon PID 57155、桌面 PID 57149，任务/评估/通知查询均正常；空闲桌面与 daemon CPU 约 0.4%。当前无执行中工单，既有会话仍为 39 个。
