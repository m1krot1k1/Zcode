# Remote Browser Control Bridge

## Problem

For an SSH/Source Server workspace the agent runs on the remote Host, while the
embedded browser tabs (WebContentsView + CDP) live in the Desktop main process.
The remote Host had no `browserControlExecutor`, so `interaction/browserList` and
`interaction/browserExecute` returned `backend_unavailable` and the agent could not
see or drive the open tabs.

## Contract

The Desktop Window Host exposes a private reverse channel over the existing remote
handshake, next to `host-topic-resource`:

- channel name: `host-browser-control` (`BROWSER_CONTROL_RELAY_CHANNEL`);
- commands: `list` (`zcodeBrowserListParamsSchema`) and `execute`
  (`zcodeBrowserExecuteParamsSchema`);
- results are the same `BrowserBackendDescriptor[]` / browser command result the
  local browser bridge already produces.

Only a `desktop-attached-remote` Source Server receives the channel. A standalone
Source Server keeps no executor and continues to report `backend_unavailable`.
The Desktop relay validates `remoteSessionId` + `workspaceIdentity` against the
physical connection and current logical session before calling
`browserControlMainBridge`; a mismatched route is rejected.

## Verification

- `remoteBrowserControl` unit test forwards both commands unchanged.
- Desktop/server typecheck covers the channel registration on both WebSocket and
  duplex paths.
- Existing local Browser Use tests remain unchanged (local executor path).
