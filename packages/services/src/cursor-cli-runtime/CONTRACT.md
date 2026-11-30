# cursor-cli-runtime

Host-local discovery, model catalog and installer adapter for the official Cursor
CLI (`cursor-agent`). The service owns process-level facts only: where the binary
is, its version, and the model IDs the CLI reports. Prompt execution never happens
here; the Agent worker runs it through the ordinary Provider Registry
(`api.type: "cursor-cli"`).

## Ownership

- The Host service owns binary resolution, the short-lived status/catalog caches
  and the optional last-good cache file. There is no second catalog in the UI.
- The renderer only reads `getCliStatus()` / `listModels()`; it never spawns the
  binary and never parses `settings.json` into a model list.

## Invariants

- `getCliStatus` runs only `cursor-agent --version`. It retains no process and
  starts no session.
- Resolution order is `CURSOR_AGENT_PATH` (must be absolute) → `PATH` →
  `~/.local/bin/cursor-agent` → `~/.cursor/bin/cursor-agent`. A relative or
  non-executable env path does not block the remaining candidates; the reason is
  carried in the diagnostic.
- `listModels` runs `cursor-agent models` and then `cursor-agent --list-models`
  once each. Only parsed model descriptors are returned. When the CLI exits 0 but
  its output is empty/unrecognized, the documented baseline list is published with
  `source: "baseline"`; `source: "cli"` is reserved for CLI-reported models.
- Authentication is never inspected: an available catalog always reports
  `authentication: "not-checked"`. ZCode does not read or validate Cursor
  credentials.
- `installCli` runs the official installer (`curl https://cursor.com/install -fsS
| bash`) at most once and only after UI confirmation. The installer's exit code
  is not proof of success: the binary must resolve again and answer `--version`.
  Windows uses a different PowerShell flow and is reported as
  `install-platform-unsupported`.
- Failures cross the boundary as fixed statuses/diagnostics with the official
  install command; raw stderr is bounded and never treated as a catalog.
- Caches: successful status/catalog entries live 60 s by default, negative and
  last-good entries 15 s. The optional cache file is versioned, written atomically
  with mode `0600`, and only accepts a status whose `executablePath` matches the
  persisted key.
- Concurrent refreshes for one executable are coalesced into one spawn; a refresh
  failure clears only that executable's in-flight entry.
