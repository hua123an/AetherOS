# Desktop migration status

The desktop runtime direction is Electron + TypeScript Node daemon + official
Pi SDK, as documented in [`unified-abstraction-plan.md`](unified-abstraction-plan.md).

Migrate remaining user-facing desktop operations into the Node daemon, then
delete their native desktop implementations, IPC channels, tests, and build
dependencies. Do not add another agent runtime or routing/fallback layer.

The mobile application is a separate product surface and may keep its native
transport and integrations. Desktop features must not acquire a native
dependency through that path.
