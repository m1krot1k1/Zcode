# cua-runtime

Open cross-platform Computer Use runtime. It implements the published CUA SDK's
`createComputerUseRuntime` surface without the closed producer's Helper: macOS uses
System Events/JXA plus a small Swift input shim, Windows uses UI Automation through
PowerShell, and Linux uses AT-SPI, xdotool/wmctrl and grim/ImageMagick.

## Ownership

- The runtime owns session state: the per-`sessionId` stop switch and the lazily
  loaded backend. It owns the MCP `CallToolResult` envelopes (discovery
  pass-through, action receipts, typed error envelopes).
- Platform backends own accessibility/input I/O and screenshot capture. No caller
  imports `runtime/macos.js`, `runtime/windows.js` or `runtime/linux.js` directly.
- The agent host supplies `sessionId`, `runtimeScope` and `workspaceKey`; the
  runtime never derives workspace identity on its own.

## Invariants

- `runtimeScope: "subagent"` is rejected with `not_authorized`; subagents cannot
  drive the user's desktop.
- `stop_computer_control` stops the session; every action except `request_access`
  returns `not_authorized` until `request_access` resumes it. The stop state is
  per session and in-memory only.
- Unknown tool names, missing session context and invalid arguments become
  `invalid_request` envelopes; the runtime never throws for them.
- Discovery tools (`list_apps`, `list_windows`, `get_app_state`,
  `request_access`) return the backend envelope unchanged. Action tools return an
  empty content list plus a receipt (`action_sent`, `dispatch_status`,
  `state_sync_status`).
- A platform without a backend returns `cua_unavailable` instead of throwing; a
  backend method that is missing on that platform returns `unimplemented`.
- `closeSession` is idempotent and releases the backend's per-session state.
  `dispose` is idempotent, clears all sessions and makes later `execute` calls
  answer `cua_unavailable`.
- The runtime never connects to the producer's broker socket: a non-empty
  `ZCODE_CUA_PERMISSION_BROKER_SOCKET` does not change behavior, and the work is
  performed locally.
- Tool payloads and screenshots are never logged; the optional logger receives
  only backend-load failures and coarse diagnostics.
- `packages/zcode-cua/index.js` is the package entry; `runtime/index.js` is the
  runtime entry used by tests and internal composition.
