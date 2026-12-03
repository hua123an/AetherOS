# AetherOS 工作约定

- 桌面运行路径是 Electron + TypeScript Node daemon；Agent runtime 只使用官方 Pi SDK：`@earendil-works/pi-ai`、`@earendil-works/pi-agent-core`、`@earendil-works/pi-coding-agent`，版本保持一致，不 fork、不改 SDK。
- Pi 负责 Agent Loop、模型 Provider 和工具协议；AetherOS 负责 Electron/IPC、daemon、journal、任务恢复、授权审批与系统能力。
- 不新增第二套 Agent Runtime、路由或降级链。不要把已删除的桌面实现恢复成运行或构建依赖。
- 验证使用 `yarn typecheck`、`yarn build`、`yarn test`。不要在用户当前会话里注入测试提示词；隔离真实 daemon 测试数据与 socket。
- 命令输出默认截断到 4000 字节；路径已知时做针对性查询，不递归扫描 home 目录。
- 修改服务端事件或 journal 前确认 Node daemon 与桌面消费者的 IPC 契约一致。

## 计数与判定口径

- **计数前先声明单位**：选择器条目 / 行首字节 / 规则块 / 物理行四者不可互换；声明后必须问一句「这份材料还有没有第二种可数对象」（HEAD 与工作区就是两份，混数必错）。
- **任何计数都要配一条「失效方式不同」的交叉口径**，并写明两者各漏什么。两条写法不同的正则不算交叉（同源失效）；正则 ∥ `git diff` 行数、静态扫描 ∥ 运行时拼接检查才算。（注意：若某口径的正确结果恒为 0，它在该状态下的输出无法证伪，必须换用不依赖当前状态的第二口径。）
- **判定死代码时判定单元是「完整选择器」**，不是行首第一个类名（`.a strong` 会被误判成 `.a`）；跨模块复用的状态词（`selected`/`active`/`warn`）必须剔除，但模板串拼出的类名（`` `md-h${level}` ``）处置相反——必须补入白名单。
