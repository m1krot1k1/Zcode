# MCP settings: one marketplace, durable removal, honest auth labels

Status: implementation in the settings surface (`packages/ui/src/settings/McpSettingsSection.tsx`).
Owner: Settings UI + Host MCP sync service.

## Goal

The MCP section answers three questions quickly: what is installed, what can be added, and what will not
start. It must not show a server after the user deleted it, must not demand a credential for a server that
does not use one, and must present exactly one marketplace.

## Single marketplace

- The section renders one catalog: the official MCP Registry (`McpRegistryMarketplace`). The extra
  "community" catalog (reviewed presets + Cline discovery) is not rendered inside the MCP settings page
  anymore, because the same servers appeared in both catalogs and the page read as two competing stores.
- The official registry remains the only source of "add" suggestions in this section. Its curated list,
  sorting, capability-family dedupe, and "show similar" controls are unchanged.
- When the draft is already configured (same npm package or HTTPS endpoint), its registry card is hidden,
  so the catalog and the installed list never describe the same server twice.

## Catalog freshness

- Entering the section refreshes the registry catalog when the session cache is older than 10 minutes.
  The first five-minute window after a successful load is reused, so moving between settings pages does
  not re-query the registry on every keystroke.
- A failed refresh keeps the previous catalog and surfaces the existing error state; it never clears the
  list the user is looking at.

## Durable removal

- Deleting a server removes it from the file it was actually read from. Servers discovered in a project
  or user `.agents` configuration are deleted from that file, not from the ZCode settings file, so the
  next reload cannot resurrect them.
- The UI removes the exact `source + name + projectPath + location` entry immediately after the write is
  scheduled; a failed write is logged and the next successful reload remains the source of truth.

## Credential labels

- `requiresAuth` means "this option needs a secret credential". A required plain environment variable
  (workspace root, log level, transport flag) is configuration, not authentication.
- Required env/header lists are shown only when at least one item is actually required; optional metadata
  is not labelled "required".
- Both the registry card and the install form use the same predicate, so a server without a secret can be
  saved without inventing a header or key.

## Installed list

- The installed list is grouped once: local servers first, plugin-provided MCP servers in their own plugin
  group. A server belongs to exactly one group; no row is rendered twice.
- Attention rows (error, requires approval, pending authorization) sort first inside their group without
  creating a second group.

## Acceptance scenarios

- Install a server from the registry, open the section again: it appears once in "Connected" and its card
  is gone from the catalog.
- Delete a server that came from `.agents/mcp.json`: it disappears, and reopening the section does not
  bring it back.
- Open a registry entry whose only requirement is `WORKSPACE_ROOT`: no "authorization required" label and
  the form saves without an API key.
- Reopen the MCP section after ten minutes: the registry is queried again; within the window it is not.
