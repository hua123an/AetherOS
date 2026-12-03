# TypeScript Node daemon

This is the desktop application's daemon. Electron starts it as a child process
and sends JSON IPC requests over a Unix-domain socket. The daemon owns
application operations, the conversation journal, task state, and database
access. Agent turns run through the official Pi SDK.

The daemon loads provider credentials and the selected default model from the
Aether agent configuration, registers the model with Pi in memory, replays the
journal into Pi sessions, and forwards Pi events to subscribed desktop clients.

## Development

Use Node.js 24 or newer:

```sh
yarn --cwd apps/node-daemon build
yarn --cwd apps/node-daemon start
```

Set `AETHER_DIR` and `AETHER_SOCKET_PATH` to use an isolated data directory and
socket during local development. Electron sets both when it launches the
packaged daemon.
