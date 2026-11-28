# Pi Durable backend

An opt-in fourth AetherOS backend, using `@earendil-works/pi-durable` 1.4.0 in an isolated Node.js worker. The upstream SDK is experimental; its version and dependencies are locked in `package-lock.json`.

## Install and select

Requires Node.js 24 or newer. From the repository root:

```sh
yarn durable:prepare
```

Then choose **Pi Durable** in Settings → 执行底座. A rebuilt daemon is required to expose the new backend. A normal backend switch takes effect on the next prompt. The backend is also selectable through `AETHER_BACKEND=pi-durable` or an explicit `routing.json` rule.

The prepare command creates `target/backends/pi-durable`; the desktop packaging script includes this directory when present. Node.js 24+ must also be installed on the destination machine. `AETHER_PI_DURABLE_NODE` overrides the Node executable; `AETHER_PI_DURABLE_WORKER` overrides the worker script.

## Recovery and stopping

- Normal stop cancels Durable's actual owned tasks, including running shell commands.
- After an unexpected worker exit or an interrupted turn, say `继续` / `接着做` or send `/durable resume` with Pi Durable selected to resume its previous unfinished task. Select the original model first. Natural continue phrases are ordinary prompts when there is no pending task.
- Send `/durable abort` to terminate a previously interrupted task instead. This does not resubmit its input.
- A new unrelated turn is refused while a different task remains unfinished. It never silently replays that task on another backend.

Requests use the journal's `turn_key` as Durable's `requestId`. Reopening an existing request finds its previous admission. Unsafe tools interrupted by a crash receive an interrupted result, rather than being repeated. Local shells monitor the worker's lifetime so a killed worker does not leave them producing effects in the background.

## Storage ownership

The AetherOS journal is the portable conversation history. The worker imports that history when joining a conversation or returning from a different backend. Instructions, persona, memory and skills use Durable's instruction channel; the actual user text stays unchanged.

SQLite under `$AETHER_DIR/backends/pi-durable/<hex-session-id>/state.sqlite` owns unfinished execution checkpoints. **Do not delete it while a task is unfinished.** Transcript replay alone cannot reconstruct an in-flight task. Host receipts fence task admission; mirrored entries have stable IDs and are fsynced to the journal before the worker receives an ACK. A lost ACK replays the same IDs, not the effects.

API keys are sent over stdin and kept in memory, never stored in worker configuration or SQLite. SQLite and its auxiliary files are created with a private umask.

## Supported scope

Text and user image input, coding tools, configured stdio MCP servers, streaming text, model window/output limits, thinking level, persistent tool/time budgets, actual cancellation, duplicate-request handling, and cross-backend history handoff are supported. MCP calls run as Durable tool tasks and are treated as unsafe on recovery. An error after dispatch retains checkpoints and aborts the fallback chain.

The built-in Bash tool defaults to a 120-second timeout and accepts an explicit timeout from 1 to 3600 seconds. Long builds and scans should pass the expected duration; omitted timeouts no longer leave shell tasks unbounded.

MCP calls inherit the Durable task's abort signal. Their idle timeout is 120 seconds and resets on MCP progress notifications, with a one-hour total limit; progress messages are streamed into the tool output.

`read-only` and `workspace-write` are enforced with a macOS Seatbelt profile around the worker process. Other platforms reject these restricted policies before dispatch; `danger-full-access` works on all supported Node platforms. MCP child commands run inside the same sandbox when a restricted policy is selected.

Non-text tool outputs remain intact in Durable checkpoints and the journal's `backendPayload`; restored Pi sessions use that original payload in model history. The portable transcript uses a labeled placeholder where a destination backend cannot represent the content. User-attached images retain the normal shared image format.

The `spawn_subtask` tool creates a Durable child task that queues a follow-up instruction in the same conversation. `schedule_wakeup` creates a persisted background task that submits a follow-up after its deadline. The daemon arms an in-process timer and reopens the Durable checkpoint at the due time; after a daemon restart, the next Durable worker opening re-arms pending deadlines from SQLite. Use `/durable tasks` to inspect the task graph, child tasks, and scheduled wake-ups.

## Verification

```sh
yarn durable:test
cargo test -p aether-engine --test pi_durable_backend_test
yarn typecheck
yarn check:targets
yarn smoke:durable
```

Worker tests use the real SQLite SDK with a fake model. They cover lost ACKs, duplicate request IDs, journal handoff, actual shell cancellation, budget enforcement, and killing/reopening a worker after an unsafe tool effect. The Rust integration test uses the real worker and a local fake Responses server, including credential non-persistence and refusal to fall back after dispatch.

Upstream: [Pi Durable documentation](https://github.com/earendil-works/pi/tree/main/packages/durable).
