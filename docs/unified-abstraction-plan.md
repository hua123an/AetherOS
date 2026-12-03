# Agent runtime direction

The desktop application uses one agent runtime: the official Pi SDK, without a
fork or local changes to its runtime packages.

## Ownership

- Pi owns the agent loop, model provider adapters, tool execution protocol, and
  Pi session format.
- AetherOS owns the Electron desktop shell, Node daemon, IPC, authoritative
  conversation journal, task recovery, approvals, and operating-system
  capabilities.
- The journal is the durable source of conversation history. Pi session files
  are runtime state that can be rebuilt from it.

## Dependencies

Use the three official packages together at the same pinned version:

- `@earendil-works/pi-ai`
- `@earendil-works/pi-agent-core`
- `@earendil-works/pi-coding-agent`

Do not fork or patch these packages, add another agent runtime, or create a
runtime routing and fallback layer. Product capabilities belong in the AetherOS
daemon and should use Pi's supported extension points.

## Migration rule

When moving a feature, preserve its user-visible behavior and persistence
contract, then remove the obsolete implementation and its tests, dependencies,
settings, and documentation. The Electron desktop path must not depend on a
native desktop implementation.
