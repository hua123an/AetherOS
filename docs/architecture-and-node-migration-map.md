# Current architecture

The desktop application uses Electron and a TypeScript Node daemon. The agent
runtime is the official Pi SDK packages listed in
[`unified-abstraction-plan.md`](unified-abstraction-plan.md).

Electron owns desktop integration and IPC. The Node daemon owns application
operations, the conversation journal, task recovery, approvals, and access to
OS capabilities. Pi owns the agent loop, provider adapters, tools protocol, and
runtime session format.

Desktop execution must not depend on Rust or Tauri. Keep Rust only where a
separate product surface still requires it, such as the mobile application;
do not restore a second desktop agent runtime or a runtime routing layer.
