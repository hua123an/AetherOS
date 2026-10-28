# OpenPI — 工作约定（每轮自动注入，保持简短）

> 本文件**每轮都会被完整读进上下文**，所以必须短。历史流水账在
> `docs/changelog.md`（按需查阅，别整篇读进来）；三底座统一抽象的设计在
> `docs/unified-abstraction-plan.md`。

## 上下文纪律（先读这条——它决定每一轮快不快）

- **工具输出默认截断**。命令输出先 `| head -c 4000`（要尾部就 `| tail -c 2000`），
  大小用 `wc -c` 单独问。**别把 24KB 的 JSON、`lsof` 全量、目录树灌进上下文**：
  实测每多 1 万 token 上下文，每步多 0.3–1 秒；一轮 60 步就是几十秒到几分钟。
- **能一条命令拿到的，不要分十次拿**。合并成一次调用
  （`grep -n foo f && sed -n '1,40p' f`），不要一个文件一次调用。
- **简单问题直接答**。状态类问题（当前用哪个底座/模型、配置是什么、有没有装）
  用运行时事实或**一条**针对性命令回答，不要读源码考古。
- **拿到答案就收工**。不要二次验证同一信息，不要复述自己的探索过程。
- **长输出要留证据时**：写进文件，只把结论和路径带回对话。

## 验证与 CI（别再说"本地全绿"）

## 验证与 CI（先看这条，别再说"本地全绿"）

CI 是唯一裁判：`.github/workflows/ci.yml`（`Check & Test (macOS)`，7 步）。本地绿 ≠ CI 绿，已经踩过两次：

1. **本机 rustc host 是 `x86_64-apple-darwin`，CI runner 是 arm64。** 所以
   `#[cfg(target_arch = "aarch64")]` 分支**本地根本不参与编译**。`crates/openpi-memory/src/metal.rs`
   的 `unused_assignments` 就是这样骗过本地全部检查、到 CI 才红的。
   → 已加 `scripts/check-targets.sh`（用 clippy 编译**非本机** macOS target，`-D warnings`）和
   `scripts/git-hooks/pre-push`（推送前自动跑）。`aarch64-apple-darwin` target 已装好。
2. **`apps/desktop/dist` 是 gitignore 的**，而 `tauri::generate_context!()` 在**编译期**就要求它存在
   （`frontendDist: "../dist"`）。CI 必须先 `yarn build` 再编译 Rust workspace，**顺序别改回去**，
   否则 workflow 永远不可能通过。

**本地跑一遍 CI 等价检查**（`~/.cargo/bin` 必须进 PATH，`RUSTFLAGS` 要手动给）：

```sh
export PATH="$HOME/.cargo/bin:$PATH"
yarn typecheck && yarn build && yarn test
RUSTFLAGS="-D warnings" cargo clippy --workspace --all-targets -- -D warnings
yarn check:targets          # 非本机架构的 cfg 分支
yarn smoke:codex            # 真 daemon → IPC → 真 codex → journal（要网关 key，隔离 HOME，约 40s）
yarn smoke:images           # 真 daemon → IPC → native → 上游真实 body（假上游，无需 key，约 30s；含「重启后 replay 仍带图」）
yarn smoke:followup         # follow_up 排队语义：started / queued #N / 满队列报错 / drain 真跑了（无需 key，约 40s）
```

改完 Rust 至少跑 `yarn check:targets`；它比 `cargo check` 强，是 clippy 级别。
**改到 daemon / 事件转发 / journal 落盘，还要跑 `yarn smoke:codex`** —— 单测和引擎集成测试
都不经过 daemon 这一层，codex 用量曾经就是这样"接口有了、daemon 没接、一直报 0"。

**验证 UI 别用 `osascript ... keystroke` 往 app 里打字**：这台机器默认输入法是「简体拼音」，
中文提示词会被输入法吞成乱码（实测把 `请用 bash...echo hello...` 变成「嗷嗷八十啊啊啊啊恶臭hello啊啊」）
**塞进用户当前会话**，既验证不了东西又污染对话。要验组件渲染就用
`react-dom/server` 的 `renderToStaticMarkup` 写 `.test.ts`（`vitest` 的 include 只收 `*.test.ts`，
用 `createElement` 避开 `.tsx`；无需 jsdom / 新依赖）；要验引擎行为就起**隔离 daemon**
（`HOME=/tmp/xxx` + `OPENPI_TURN_TOOL_BUDGET=...`），别碰真实数据。

## 铁律（踩过坑的，别再踩）

- **HEAD 单独不可编译**：`lib.rs` re-export 了 `skill_synthesizer` 里不存在的
  `select_skills_for_prompt`、`agent_loop.rs` 调了 `SessionJournal::count_user_turns`（HEAD 没有）……
  历史提交是「部分提交」，**只有维护者的工作树能构建**。所以别在干净 worktree 里验编译/测试
  （会撞见一堆与你无关的错），要验就把改动落到工作树再跑。

- **别用 sed 批量改 Rust**：本项目已经因此弄坏过文件（`.to_string()).into())`），用编辑工具。
- **别用 `cp` 原地覆盖运行中的 daemon 二进制**：进程会**静默冻结**（不崩溃），UI 靠内存里的
  标志把这轮谎报成"执行中"两小时。用 `scripts/install-daemon.sh`（原子替换 + 重启）。
- **总开关/端口在 `app_settings.json`，daemon 启动时才读一次** → 桌面端改完必须重启 daemon。
- **手机→LAN 的 WS 帧用 `text`，LAN→daemon 的 prompt 命令必须用 `message`**（两层键名不同，
  写错会把消息丢成空串）。
- **WebView 不能直连 `ws://`**（混合内容策略）：握手放手机端 Rust，再 `emit` 给界面。
- **别在 home 目录做递归扫描**；路径已知就用针对性命令。

## 三底座现状（native / pi / codex）

- 三个底座共用同一套抽象：**ModelSpec**（密钥只存 `~/.openpi`）、**TurnPolicy**
  （沙箱 / 工具预算 / 时间预算 / skills / MCP 三底座同源）、**journal 权威上下文**
  （`replay()` 全量回放，底座自有存储只是可弃缓存）、**routing.json 规则路由 + 降级链**。
- codex 只讲 **Responses API** → 走自家网关的 `POST /v1/responses` 适配器
  （`crates/openpi-gateway/src/responses.rs`）。
- 操作守则在 `crates/openpi-engine/src/backend/mod.rs::OPERATING_RULES`，
  codex 侧写进 `CODEX_HOME/config.toml` 的 `developer_instructions`。
- 跨底座接力摘要 **按用户轮采样**（`backend/mod.rs::build_digest`）：一条用户指令会展开成几十条
  assistant/toolResult 条目，按"最近 N 条消息"取只会捞到工具输出（实测 8 条里 7 条是 toolResult，
  用户指令全丢）。改这里必跑 `cargo test -p openpi-engine --lib backend::tests::digest`。
- 接力摘要 / 每轮 runtime facts **绝不能拼进用户消息**：codex 走两条非用户通道 ——
  thread 级摘要用 `thread/start.developerInstructions`（会**完全覆盖** `CODEX_HOME/config.toml`
  的同名项，所以 `OPERATING_RULES` 必须一起带上），每轮都变的 runtime facts / persona / skills 用
  `thread/inject_items`（`role: developer`，inject 后必须紧邻 `turn/start`，两者一起落盘）；
  失败时降级拼回用户消息并 `warn!`。pi 走 `--append-system-prompt`（spawn 时，只有摘要；overlay 仍拼在
  prompt 里，pi 没有 per-turn 通道）。否则用户会在会话记录里看到自己"说"了几千字机器文本。
  真 codex 验证入口（需要网关 key，CI 不跑）：
  `OPENPI_REAL_API_KEY=$(cat ~/.openpi/gateway-key) cargo test -p openpi-engine --test codex_real_handoff_test -- --ignored --nocapture`

## 移动端 M1：局域网实时 + 手机发指令（功能就绪，待真机验收）

- 完整方案：`~/.commandcode/plans/mobile-lan-and-oauth.md`；已完成的实现清单见
  `docs/changelog.md`。
- **未完成**：真机端到端验收（手机发"跑一下 `ls`" → Mac 逐字输出；点停止 → Mac 真中断）。
  局域网真机跑之前，桌面端要先在设置里打开 `lanEnabled` 并**重启 daemon**。
- M2：Google / GitHub 第三方登录。

### 关键坑（别再踩）

- **WebView 不能直接连 `ws://`**：页面 origin 是 `https://tauri.localhost`，明文 ws 会被混合内容策略拦掉。
  所以握手必须放在**手机端 Rust**，再 `emit` 给界面（桌面端 daemon ↔ Tauri ↔ webview 的同一套路）
- **发指令的键名有两层，别混**：手机→LAN 的 WS 帧用 `text`（`lan.rs` 读 `request["text"]`），
  但 LAN→daemon 的 prompt 命令必须用 **`message`**（`supervisor::send_rpc` 读 `command["message"]`）。
  `openpi-proto` 里的 `{"type":"prompt","text":"hello"}` 只是测试示例、**不是契约**，照它写会把消息丢成空串。
  现在 `lan.rs::prompt_command()` 统一映射，并有单测钉住（`prompt_command_uses_message_key`）
- **手机端解密走 Rust**（`decrypt_transcript`）：浏览器 WASM 的 Argon2 与桌面不一致，且并发会把 App 卡死；
  现在有**派生密钥缓存**（否则每条消息重跑一次 19MiB Argon2，列表会卡在"加载中…"）
- **别用 sed 批量改 Rust**：本项目里 sed 已经弄坏过文件（`.to_string()).into())`），用 edit 工具
- **总开关/端口存 `app_settings.json`，daemon 启动时才读一次**：桌面端点开关或改端口后必须**重启 daemon** 才生效
  （`lan_set_enabled` / `lan_begin_pairing` 都只是写文件）。手机侧断线会自动重连，不用改代码

### 怎么验证

- 真机调试：`adb shell input tap/text` + `adb exec-out screencap -p`（我能自己看画面，不用你描述）
- LAN 自测：用 python `websockets` 客户端连 `ws://127.0.0.1:8765`（配对码可用 `lan_begin_pairing` op 拿），
  跑在**数据库副本 + 独立 socket** 上（`OPENPI_DB_PATH` / `OPENPI_SOCKET_PATH`），别动真实数据
- 改完必跑：`cargo check -p openpi-daemon` / 手机端 `cd openpi-mobile/src-tauri && cargo check`
- **打包 APK**：工具链不在默认 PATH，要显式给（`tauri` 找 `rustup` 依赖 `~/.cargo/bin`）：
  ```sh
  export JAVA_HOME=~/.toolchain/jdk-17.0.20.1+1/Contents/Home
  export ANDROID_HOME=~/.toolchain/android-sdk
  export NDK_HOME=~/.toolchain/android-sdk/ndk/26.1.10909125
  export PATH=~/.cargo/bin:$JAVA_HOME/bin:$PATH
  cd ~/openpi-mobile && npx tauri android build --apk --debug
  ```
  产物在 `src-tauri/gen/android/app/build/outputs/apk/universal/debug/app-universal-debug.apk`，再拷成 `OpenPI-mobile-debug.apk`
