# openpi-bench — 三底座基准与冒烟

把 `native`（Rust 引擎）、`pi`（bun/node CLI）、`codex`（codex-main app-server）
放在**同一个入口、同一份模型配置、同一个场景**下跑，比较它们本身。

三个底座都通过 `AgentLoop::run_turn` 驱动——引擎按 `OPENPI_BACKEND` 分派，
所以数字比的是底座，不是管道。

## 用法

```sh
cargo run -p openpi-bench -- smoke      # 只看正确性（回答、工具、预算）
cargo run -p openpi-bench -- bench      # 只看性能（耗时/工具/往返/token）
cargo run -p openpi-bench -- all        # 一次矩阵，两种视图
```

环境变量：

| 变量 | 作用 |
|---|---|
| `OPENPI_BENCH_ONLY` | 只跑某一格：`codex` 或 `codex/status_lookup` |
| `OPENPI_BENCH_JSON` | 把结果写成 JSON 到指定路径 |
| `OPENPI_PI_BIN` / `OPENPI_CODEX_BIN` | 覆盖后端二进制（默认自动指向 `/Applications/OpenPI.app` 里的捆绑版） |

## 场景

| 场景 | 形状 | 断言 |
|---|---|---|
| `status_lookup` | 运行时已经知道答案的状态问题 | 工具 ≤3 次（防止「考古式过度探索」回归） |
| `code_lookup` | 需要读一个文件 | 工具 ≥1 次，回答含 `prompt` 字段名 |
| `tool_exec` | 需要真的写文件并读回 | 文件 `/tmp/openpi-bench-marker.txt` 存在且含 `hello` |
| `cache_warm` | 同一 session 连跑两轮 | 第二轮的缓存命中（量 prompt cache） |

`tool_exec` 断言的是**结果**不是工具次数：一次 `bash` 调用可以「写 + 读」两步完成，
「2 次工具」是愿望不是契约。

## 指标口径

| 指标 | 来源 | 说明 |
|---|---|---|
| 墙钟 | 本地计时 | 含后端冷启动（每次换底座都是新进程，与用户切底座一致） |
| 工具调用 | 事件流 `tool_execution_start` | 三个底座统一事件，计数可比 |
| 往返 | journal 的 assistant 条目数 | **口径有差异**：native/pi 会把中间工具回合也写进 journal，codex 只写最终消息。跨底座比较请看墙钟与 token，不要拿「往返」当主指标 |
| 输入/输出/缓存 token | journal `usage`（`replay()`） | 三个底座同一套词表（`input/output/cacheRead/cacheWrite`） |
| 新输入 token | 输入 − 缓存命中 | 真实需要重新 prefill 的量 |

## 注意

- 基准会**真的调模型**（花钱、花时间）。默认 180s 超时。
- `cache_warm` 需要上游支持 prompt cache；当前中转支持，但缓存按前缀命中，
  所以第一轮通常命中为 0，第二轮才有意义。
- 网关必须先跑起来（`scripts/install-gateway.sh`），codex 底座经
  `POST /v1/responses` 走自家网关。
