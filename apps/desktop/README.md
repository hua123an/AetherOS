# AetherOS desktop

Electron owns the desktop lifecycle and starts the TypeScript Node daemon. The
renderer receives the constrained `window.aether` API through preload.

## Development

From the repository root, run `yarn install`, then from this directory run
`yarn dev`. This builds the daemon, bundles Electron main/preload, starts Vite,
and launches Electron.

## Build and package

`yarn build` builds the Node daemon, renderer, Electron main/preload, and stages
the daemon for packaging. Use `yarn package:electron` to produce a distributable
Electron app. The root `scripts/package-electron-app.sh` and
`scripts/install-local.sh` provide the local macOS packaging and install flows.
