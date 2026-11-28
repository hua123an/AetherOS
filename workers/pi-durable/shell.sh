#!/bin/sh
# NodeExecutionEnv starts this shell in its own process group.
exec "$AETHER_DURABLE_NODE" "$AETHER_DURABLE_SHELL_WATCH" "$@"
