# 桌面端 UI：Beautiful UI (Notchset) 接入说明

桌面端前端现在使用 **Tailwind CSS v4 + shadcn CLI + Beautiful UI 免费组件**。
本文只讲这套东西怎么接的、改的时候别踩哪些坑。

## 1. 版本与来源

- 组件来源：<https://beautiful-ui.dev>（Notchset），免费件为 MIT。
- 安装方式：`shadcn` CLI 把源码复制进仓库，**没有运行时依赖包**。
- 当前安装的组件在 `apps/desktop/web/components/ui/notchset/`，共享代码在
  `apps/desktop/web/lib/beautiful-ui/notchset/`。
- Pro 组件（`chat-app`、`agent-run`、`assistant-panel`、`app-shell`、
  `mention-composer`、`data-table`、`command-palette` 等）**没有引入**：Pro 仍在
  waitlist，需要 `BEAUTIFUL_UI_TOKEN`。官网首页那些 AI 原语大都属于 Pro，不要拿
  免费件冒充。

已安装的免费件（31 个）：

```
accordion alert animated-counter avatar badge bar-chart button code-block combobox
copy-button dialog donut-chart dropdown-menu empty-state expandable-card input
metric-card progress segmented-control select skeleton sparkline stepper
text-reveal text-shimmer textarea theme-switch toast toggle tooltip usage-meter
```

## 2. 工具链

| 文件 | 作用 |
|---|---|
| `apps/desktop/vite.config.ts` | `@tailwindcss/vite` 插件；`@` → `web/`；dev 端口 **5180**（5179 是安装版 app 的 OAuth 回调监听） |
| `apps/desktop/vitest.config.ts` | 同样的 `@` alias（少了它，引用了 Notchset 的测试会加载失败） |
| `apps/desktop/tsconfig.json` | `baseUrl` + `paths: { "@/*": ["./web/*"] }` |
| `apps/desktop/components.json` | shadcn 配置：`style: new-york`（对应 Radix 构建）、CSS 指向 `web/styles/tailwind.css` |
| `apps/desktop/web/styles/tailwind.css` | Tailwind 入口 + Notchset 调色板 + 作用域重置（见下） |
| `apps/desktop/web/styles/notchset-bridge.css` | 把老 token 映射到纸墨配色；8 个 flavor 只改信号色 |

字体：`@fontsource-variable/archivo` + `@fontsource-variable/martian-mono`，在
`main.tsx` 顶部导入。

## 3. 样式层叠：三条必须遵守的规则

这套 UI 与 25k 行手写 CSS 共存，踩过三个坑，改样式前先看：

1. **不加载 Tailwind preflight。**
   `tailwind.css` 只引 `theme.css` + `utilities.css`。Notchset 需要的重置写在
   `@layer base { :where([data-notchset]) ... }` 里，只作用于带 `data-notchset`
   的子树（每个 Notchset 根节点和 portal 出来的浮层都会带上这个属性）。

2. **重置必须放在 `@layer base`，且要写 `border-width: 0`。**
   未分层的规则优先级高于所有 layer，会把 `bg-*`、`px-*`、`border-*` 全部压掉；
   只写 `border-style: solid` 而不写 `border-width: 0`，每个元素都会长出 3px 边框。

3. **老 CSS 里的 `!important` 不会自动让路。**
   典型例子：`personal-assistant.css` 曾给助手卡片里所有 `span/div/p/li` 强制上色，
   把 badge 的文字也染成背景色。修法是给这类规则加
   `:not([data-notchset]):not([data-notchset] *)`，而不是在组件里堆 `!important`。

变量映射：

- Tailwind 层用 `--nb-*`（`@theme inline` 映射到 `--color-*`），与老 `--bg/--text/--border/--radius` 完全隔离。
- 组件源码还会直接读 `--notchset-*` 和 shadcn 的 `--background/--border/--radius`，
  这些在 `[data-notchset] { ... }` 里统一兜底，避免污染老界面。

## 4. 重新安装 / 新增组件

```sh
cd apps/desktop
# 免费件必须用显式 radix-nova URL；用 @beautiful-ui/<name> 会按 style 解析成 Base UI 构建
npx shadcn@latest add https://beautiful-ui.dev/r/radix-nova/<name>.json
```

注意事项：

- `shadcn` 会顺手把 npm 包 `cn` 写进 `package.json`（当前 CLI 的副作用），装完删掉。
- 依赖是 `radix-ui` 与 `class-variance-authority`，不要退回 `@radix-ui/react-*` 单包。
- 重新 `add --overwrite` 会覆盖我们改过的源码（例如 `select.tsx` 里对 Radix
  `SelectValue` 丢 `className` 的修补），也会重写 `tailwind.css` 末尾的 foundation CSS。
- 组件样式追加在 `tailwind.css` 末尾；自己的覆盖写在 `notchset-bridge.css`。

## 5. 开发用验收页（不进生产包）

| 地址 | 内容 |
|---|---|
| `http://127.0.0.1:5180/design.html` | 所有已装原语的画廊，light/dark |
| `http://127.0.0.1:5180/chat-preview.html` | 真实 `ReferenceWorkspacePreview` + 固定对话（thinking / tool call / markdown） |

两个页面只在 `vite dev` 下存在：生产构建只以 `index.html` 为入口。

## 6. 已完成 / 待办

已完成：

- 工具链、token 映射、全局换皮（纸墨、方角、Archivo/Martian Mono）。
- 对话消息：思考块改为 Notchset 状态条 + 真实字数（删掉了写死的「持续了几秒」）；
  `AnswerBriefCard` 改为 Notchset 卡片；助手身份栏去掉硬编码深色；流式占位用
  `TextShimmer`；工具回合不再丢弃思考内容。
- **8 套配色 flavor 已删除**：设置里只剩「跟随系统 / 浅色 / 深色」。`data-theme-flavor`
  固定写成 `light-default` / `dark-default` 仅为兼容旧 CSS；`notchset-bridge.css` 里
  浅色、深色两块都用 (0,3,0) 选择器压过 `themes.css` 的旧 flavor 规则，所以深色不再是
  老的「微光钛灰」，而是与纸墨浅色配套的 Notchset 深色（`#0C0C0B` / `#161615` / `#ECEAE4`）。

待办（按优先级）：

1. **Composer**：仍是老 `reference-composer`，被 `personal-assistant.css` 的
   `!important` 包着，需要单独一轮迁移（Notchset 的 prompt bar 形态）。
2. 设置页的开关/下拉还沿用老控件，可换 `Toggle` / `Select` / `ThemeSwitch`。
3. Today / Tasks / Memory 的指标卡与空态可换 `MetricCard` / `EmptyState`。
4. 逐步降低老 CSS 里的 `!important` 数量，只删已确认无引用的规则。
