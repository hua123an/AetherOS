# @openpi/desktop

OpenPI 桌面客户端，基于 **Tauri (Rust)** 与 **React 19** 构建。

## 架构

- **src-tauri/**: Tauri 2.x 原生 Rust 入口，负责 macOS 原生窗口、托盘管理、IPC 路由与守护进程桥接。
  守护进程由它拉起并监管：异常退出约 2 秒内自愈；同一数据目录已有实例时由 daemon 侧单实例锁拒绝，
  界面不会出现两个进程各写一份会话。
- **web/**: React 19 + TypeScript + Vite 构建的现代化响应式前端，在原生 Webview 中流畅运行。
  追问排队（显示 `#N`）、底座切换与用量展示都在这一层，回包一律以 daemon 的真实应答为准，不做本地假成功。

架构、三底座抽象与端到端冒烟说明见仓库根目录 [README](../../README.md) 与
[docs/backend-abstraction-gaps.md](../../docs/backend-abstraction-gaps.md)。

## 开发与构建

```bash
# 本地前端开发服务 (Vite)
yarn dev

# 编译前端静态资源
yarn build

# 运行单元测试
yarn test
```
