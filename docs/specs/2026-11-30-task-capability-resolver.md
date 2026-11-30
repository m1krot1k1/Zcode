# Task capability resolver (`CapabilitySearch` + `/start` preflight)

Status: first bounded slice. Scope: `apps/zcode-cli/packages/contracts`,
`apps/zcode-cli/packages/core`, `apps/zcode-cli/packages/bootstrap` profile/tool wiring.
No UI or marketplace write-path changes.

## Problem

A task may need a skill, plugin or MCP server that is not installed yet. Today:

- `SkillSearch` / `SkillInstall` can find and install public skills.sh entries;
- `InstallCapability` can install an exact MCP config or plugin (with approval);
- `Task.requires` rejects a spawn with `capability_missing`, and the worker/orchestrator
  can then call `InstallCapability` and retry once;
- the `start` router has only `Task` / `Todo*` and returns a missing plugin skill as a
  blocker to the parent.

There is no single read-only lookup that maps a task to reviewed candidates across all
three catalogs, and `/start` does not do the preflight itself.

## Ownership

| Fact | Owner |
| --- | --- |
| Search results (read-only) | `CapabilitySearch` core tool; no persistence |
| Skill install + files | `SkillInstall` / existing skill port |
| MCP connect + durable config | `InstallCapability` → `CapabilityInstallPort` (Host) |
| Plugin install + activation | `InstallCapability` → `CapabilityInstallPort` (Host) |
| Required-capability preflight | `Task.requires` + `capability_missing` |
| `/start` routing envelope | `start` profile |

`CapabilitySearch` never writes config, connects a server or installs a skill. It returns
exact arguments for the existing owners.

## Sources and trust boundary

- **Skills**: public skills.sh through the existing `skillPort.searchMarketplace`; results
  include canonical `source` + `skillId` and install count. Install remains `SkillInstall`
  (workspace/user scope, validated bundle).
- **Plugins**: `getZCodePluginsOverview` from the Host bootstrap; only entries present in
  the user's configured/reviewed marketplaces. Install remains `InstallCapability` with
  `marketplace` + `pluginName`; approval is owned by the tool permission.
- **MCP**: only `COMMUNITY_MCP_PRESETS` — exact pinned/curated configs. The Cline feed and
  arbitrary registry entries are **not** installable; they may be shown elsewhere as
  metadata, but this tool does not emit a config for them.
- **Approval**: `InstallCapability` keeps `needsApproval: true` and
  `askOptions.allowAlways: false`. In yolo the existing runtime policy still applies; this
  slice does not add a silent installer path.

## Flow

```text
user: /start <task>
  → start profile
  → CapabilitySearch { query, kinds? }
      → skills.sh (read-only)
      → plugin marketplace overview (read-only)
      → curated MCP presets + isInstalled (read-only)
  → exact candidates
  → user-approved install (SkillInstall | InstallCapability)
  → Task { requires: ["skill:…"|"plugin:…"|"mcp:…"], prompt with exact skill name }
  → worker loads/uses the capability, or returns capability_missing
```

If no reviewed candidate matches, the tool fails closed:
`No reviewed capability candidates … Do not install unknown …`. The router returns the
exact blocker instead of substituting a generic worker.

## Contracts

- `CapabilitySearchInput`: `{ query: string(1..500), kinds?: ("skill"|"plugin"|"mcp")[], limit?: 1..20 }`.
- Output: bounded text; one block per candidate with exact install arguments:
  - `[skill] <source>/<skillId>` + `SkillInstall {source, skillId}`
  - `[plugin] <id>` + `InstallCapability {kind:"plugin", id, marketplace, pluginName}`
  - `[mcp] <presetId>` + `InstallCapability {kind:"mcp", id, config}`
- Installed candidates are marked `[installed]` but remain visible.
- `start` tools: `Task`, `TodoRead`, `TodoWrite`, `CapabilitySearch`, `InstallCapability`,
  `SkillSearch`, `SkillInstall`; no Read/Glob/Grep/Skill/Bash/Write/Edit.
- `start` prompt: run `CapabilitySearch` once before routing; install only exact reviewed
  entries with approval; pass exact `requires` and skill name to the worker; on rejection
  or no exact match return the blocker.

## Acceptance

1. Handler returns exact `SkillInstall` / `InstallCapability` arguments for each kind and
   marks installed MCP.
2. No match returns a fail-closed message and no install hint.
3. Unknown/Cline MCP entries are never converted to a config (only curated presets are
   iterated).
4. `start` exposes the four capability tools and the preflight contract; it still lacks
   repository read/mutation tools.
5. `Task.requires` remains the spawn gate; no new persistence owner.

## Out of scope

- Automatic installation without approval.
- Making arbitrary Cline/registry MCP entries executable.
- Plugin marketplace integrity/signing.
- UI changes to the consent dialog (existing `InstallCapability` approval is reused).
