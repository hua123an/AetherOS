# AetherOS

**Electron + TypeScript + official Pi SDK agent desktop.** The repository's
application runtime, build, and release paths use Node.js; there is no Rust
workspace or native Rust desktop daemon.

## Architecture

- `apps/desktop`: Electron main/preload and React renderer.
- `apps/node-daemon`: TypeScript daemon, application operations, persistence,
  journal, and the Pi agent runtime.
- `apps/homepage`: product website.
- `workers/pi-durable`: optional JavaScript worker package.
- `docs`: architecture notes, migration status, and changelog.

Pi owns the agent loop, provider adapters, and tool protocol. AetherOS owns the
desktop shell, IPC, conversation journal, task operations, approvals, and OS
integration. The official Pi packages are pinned together at the same version.

## Development

Requirements: Node.js 24 and Yarn 1.

```sh
yarn install
cd apps/desktop && yarn dev
```

## Verification

```sh
yarn typecheck
yarn build
yarn test
```

## Packaging

Build the Electron app with `yarn --cwd apps/desktop package:electron`. For a
local macOS install, run `scripts/install-local.sh`.

## Project docs

- [Current architecture](docs/architecture-and-node-migration-map.md)
- [Pi runtime direction](docs/unified-abstraction-plan.md)
- [Desktop migration status](docs/node-migration-execution-plan.md)
- [Changelog](docs/changelog.md)
