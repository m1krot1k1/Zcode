# Chat Agent Idle Reclaim

## Problem

Desktop kept one `zcode-cli` process per workspace alive indefinitely. Six open projects
held 60–430 MB each after hours of inactivity, while `zcode-host-local-1` and the
renderer added another ~1.4 GB. The process manager already had idle reclaim, but
`CreateZCodeAgentServiceOptions` deliberately excluded `idleTimeoutMs` for chat, so every
workspace process stayed resident forever.

## Behavior

- Chat agent process idle timeout defaults to **15 minutes** after pending requests drain.
- `ZCODE_AGENT_IDLE_TIMEOUT_MS` overrides it without a release; `0` disables reclaim.
- Negative/NaN values fall back to the safe default.
- Reclaim kills the whole managed process tree (including MCP children) with reason
  `idle-timeout`; persisted sessions are reloaded on the next request.
- MCP-status probe keeps its own independent timeout (unchanged).

## Verification

- `agentIdleTimeout.test.ts`: default, explicit, zero-disable, env override.
- Existing process-manager idle-reclaim/lifecycle tests cover the actual kill path.
