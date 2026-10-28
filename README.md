# OpenPI

<div align="center">

**高性能、全栈重构的跨端原生 AI 研发助手**

[![macOS](https://img.shields.io/badge/Platform-macOS-black?logo=apple)](https://apple.com)
[![Rust](https://img.shields.io/badge/Rust-1.80%2B-orange?logo=rust)](https://www.rust-lang.org/)
[![Tauri](https://img.shields.io/badge/Tauri-v2-blue?logo=tauri)](https://tauri.app/)
[![React](https://img.shields.io/badge/React-19-61dafb?logo=react)](https://react.dev/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-blue?logo=typescript)](https://www.typescriptlang.org/)
[![Version](https://img.shields.io/badge/version-1.2.0-blue.svg)](docs/changelog.md)
[![License](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)

*基于 Rust + Tauri + React 构建的原生轻量级智能体研发环境：统一抽象的原生 / pi / codex 三底座智能体、纯异步自愈守护、可回放的权威会话日志、多端局域网遥控与端到端加密同步。*

</div>

---

## 📖 架构概览

OpenPI 摒弃了传统重量级 Electron + Node.js 架构，全面迁移至 **Tauri v2 + 纯异步 Rust 守护体系**。整体架构分为桌面外壳、守护进程、智能体执行引擎、基础设施库及前端界面：

```
openpi-next/
├── apps/
│   ├── desktop/              # Tauri v2 桌面应用 (WebView + Rust Tauri 后端)
│   └── homepage/             # 官方主页与展示站点
├── crates/
│   ├── openpi-daemon/        # 核心后台守护进程：会话管理、局域网 WS、IPC Socket 服务、追问队列
│   ├── openpi-engine/        # 智能体核心循环、三底座抽象 (native / pi / codex)、上下文预算与会话总结
│   ├── openpi-gateway/       # 本地 LLM 反向代理网关、Responses API 适配、入站鉴权与缓存 Token 对账
│   ├── openpi-transport/     # 单实例 Socket 传输层（拒绝二次绑定、原子交接）
│   ├── openpi-tools/         # 受控终端执行 (Managed Bash)、代码检索、文件操作
│   ├── openpi-memory/        # 向量记忆与语义检索（支持 Apple Silicon Metal GPU 加速）
│   ├── openpi-scheduler/     # 原生定时任务引擎 (Cron / DAG 调度)
│   ├── openpi-storage/       # SQLite 数据库持久化层与 CAS 去重引擎
│   ├── openpi-state/         # 会话状态管理与检查点回滚机制
│   ├── openpi-safety/        # 工具调用风险分级与执行护栏
│   ├── openpi-security/      # 密钥派生、权限守卫与敏感信息保护
│   ├── openpi-jev/           # 事件总线与遥测日志引擎
│   ├── openpi-bench/         # 基准测试与性能回归基线
│   └── openpi-proto/         # 跨进程 / 跨端共享的数据协议与类型契约
├── docs/                     # 架构决策、缺口清单与变更日志（见文末「项目文档」）
├── scripts/                  # 自动化打包、签名、安装、跨架构检查与端到端冒烟脚本
└── extensions/               # AI 扩展与外置能力集合
```

---

## ✨ 核心特性

### 1. 极致的原生性能与内存占用
- **零 Node.js 后台开销**：核心逻辑与文件调度完全移交 Rust，冷启动仅需百毫秒，运行时常驻内存极小。
- **Metal GPU 向量加速**：在 Apple Silicon 设备上利用 Metal 原生加速向量内积与余弦检索，语义召回极速响应。

### 2. 稳健自愈的高可用守护体系
- **进程级 Supervisor 活性监管**：桌面端自动拉起并守护后台 Daemon 进程，遭遇异常可在 2 秒内无缝自愈。
- **单实例硬约束**：Daemon 启动即对数据目录加文件锁，第二个进程会被明确拒绝并打印持锁 PID —— 不会再出现两个 Daemon 各自写一份会话、界面上反复抖动的局面。
- **IPC 断连全局广播**：Socket 断开纳秒级通知前端流重置，配合看门狗与服务端权威状态同步，彻底根除工具幽灵执行与几千秒假死循环。
- **原子无损替换**：采用安全临时文件替换机制，避免直接覆盖运行中 Mach-O 映射导致进程挂起。
- **追问不丢**：进行中发来的追问进队列并**落盘**，交接给引擎的那一刻才从磁盘移除（半途崩溃不会重跑一轮），重启后按序恢复并真正开始执行；另有 30 秒兜底巡检，不再苦等一个可能永远不来的 settle 事件。

### 3. 统一的三底座智能体抽象 (native / pi / codex)
- **一套契约，三个实现**：内置原生引擎、`pi` CLI 与 `codex` app-server 共用同一套 `ModelSpec`（密钥只落 `~/.openpi`）、同一套 `TurnPolicy`（沙箱 / 工具预算 / 时间预算 / skills / MCP）、同一份跨底座接力摘要与会话日志格式，换底座只换执行者，不换行为。
- **能力差异可读不藏**：模型上下文窗口、最大输出、推理档位由一张能力表统一声明，明确标注各底座是「真的下发了」还是「被丢弃及原因」——配置改动会真正触发重启，而不是继续跑旧参数。
- **会话日志即权威上下文**：所有消息（含图片，单图 2 MiB / 每轮 4 张）以只追加方式落盘，重启后全量回放重建上下文；底座自有存储只是可弃缓存，不再因为某次崩溃丢掉整轮对话。写入前统一校验，坏行当场拒绝而非污染后续每一次回放。
- **规则路由 + 降级链**：`routing.json` 按任务类型与成本偏好选择底座，失败按链降级，并在界面上明示当前实际执行者。

### 4. 动态上下文与预算管理引擎
- **结构化折叠**：自动拦截超大工具入参 (`arguments`) 与深度思考流 (`reasoning`)，在保留上下文核心意图的前提下降低 90% 冗余体积。
- **动态预算裁剪**：根据上下文窗口（48k/128k）自动对半剪裁超长工具输出，告别上游 LLM 400 Context Overflow。

### 5. 局域网多端遥控 (LAN Remote)
- **同网实时联动**：基于 WebSocket 的纯 Rust 局域网服务端，毫秒级流式合批推送桌面执行轨迹。
- **安全免码鉴权**：动态 6 位一次性配对码 + 设备安全令牌持久化，断线指数退避自动重连。
- **移动端伴侣**：配合 Android / iOS 原生应用，手机即可实时监视 Mac 上的 Agent 动作并随时下发指令或中断任务。

### 6. 端到端加密云漫游 (E2E Cloud Sync)
- **零知识加密**：基于 Argon2 派生密钥与 AES-GCM 高强度加密，所有会话与用户数据在离机前均已完成本地加密。
- **跨设备漫游**：自动接入 Supabase 云端同步，换机或多设备同时工作无缝漫游。

---

## 🛠️ 本地开发

### 环境要求
- **macOS** 13+ (推荐 macOS 14 / 15)
- **Node.js** 20+
- **Rust** 1.80+ (`rustc`, `cargo`, `clippy` 需已配置至 PATH)
- **Xcode Command Line Tools**

### 启动开发环境

```bash
# 1. 安装项目依赖
yarn install

# 2. 运行桌面端开发环境 (启动 Vite 前端与 Tauri 调试窗口)
cd apps/desktop
yarn dev
```

### 质量保证与 CI 等价验证

> ⚠️ **注意**：本地提交前请确保运行全套检查，尤其是跨架构编译检查：

```bash
# 1. 前端类型检查
yarn typecheck

# 2. 构建前端产物
yarn build

# 3. 运行全工作区单元测试 (Rust 单元测试 + 前端 Vitest)
yarn test

# 4. Rust Clippy 零警告静态检查
RUSTFLAGS="-D warnings" cargo clippy --workspace --all-targets -- -D warnings

# 5. 跨架构分支检查 (防止非本机架构 cfg 宏分支出错)
yarn check:targets
```

单元测试只能证明「函数返回值对」，证明不了「这个字段真的被写进了发给模型的请求」。因此改到守护进程、事件转发或会话日志落盘时，还要跑端到端冒烟 —— 它们全部断言在**线级字节**上，而不是断言代码觉得应该发生什么：

```bash
# 6. 图片轮次 → 额外一轮文本 → 杀掉 daemon → 同库同 socket 重启 → 断言回放仍带图（假上游，无需密钥）
yarn smoke:images

# 7. 空闲直接开跑 / 忙碌入队并显示 #N / 队列满时诚实报错 / 排队的确实被取出执行（假上游，无需密钥）
yarn smoke:followup

# 8. 真 daemon → IPC → 真 codex → 会话日志（需网关密钥，约 40s，隔离 HOME）
yarn smoke:codex
```

---

## 📦 打包与安装

项目内置了一体化发布、打包、重签名与就地安装流程：

### 1. 构建 macOS 发布包 (Release)
```bash
# 自动编译前端、Daemon 及 Tauri Bundle，并执行 codesign 签名与 Zip 归档
bash scripts/package-tauri-app.sh
```
产物将输出至：
- `target/release/bundle/macos/OpenPI.app`
- `target/release/bundle/OpenPI_<version>_<arch>.zip`

### 2. 一键安装到本地系统
```bash
# 停止旧进程、清空过期 Socket、原子替换至 /Applications/OpenPI.app 并就地重新签名
bash scripts/install-local.sh
```

### 3. 单独更新后台守护进程
```bash
# 编译最新 daemon 并热重载运行环境 (含 PID 确认)
bash scripts/install-daemon.sh target/release/openpi-daemon
```

---

## 📚 项目文档

| 文档 | 内容 |
| --- | --- |
| [docs/unified-abstraction-plan.md](docs/unified-abstraction-plan.md) | 三底座统一抽象的设计：ModelSpec / TurnPolicy / 权威日志 / 规则路由 |
| [docs/backend-abstraction-gaps.md](docs/backend-abstraction-gaps.md) | 缺口清单与关闭证据（含仍未处理项及原因） |
| [docs/changelog.md](docs/changelog.md) | 按版本的变更与踩坑记录 |
| [AGENTS.md](AGENTS.md) | 协作约定、CI 等价检查与历史铁律（改代码前先读） |

---

## 📄 开源许可

本项目遵循 [MIT License](LICENSE) 协议。
