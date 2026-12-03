# Marketplace auto-accept policy (skills / plugins / MCP)

| 字段      | 值                                                                                   |
| --------- | ------------------------------------------------------------------------------------ |
| 状态      | Spec-first, slice A1 implemented (shared settings contract only)                     |
| 日期      | 2026-12-03                                                                           |
| 范围      | `packages/shared` (settings schema/defaults/validation) + this spec                  |
| 后续切片  | A2 services enforcement, A3 Host/RPC wiring, B UI + marketplace flows                |
| 关联      | `skill-marketplace.md`, `mcp-marketplace-discovery.md`, `2026-11-15-capability-install.md`, `2026-11-11-plugin-hooks-trust.md`, `2026-11-11-mcp-project-trust.md`, `2026-11-11-untrusted-external-content.md` |

## 1. Problem

Today every marketplace install is manual:

- skills: `packages/ui/src/hooks/useSkillsMarketplace.ts` only installs on explicit user action
  (`installMarketplaceSkill` at `:45`/`:295`);
- plugins: `packages/ui/src/store/pluginManagementStore.ts:341` installs only on explicit action;
- MCP marketplace: no auto-install policy exists (grep: no `autoAccept`/auto-install for it).

The only existing "auto install" setting is
`promptEnhancerSettings.autoInstallSuggestedSkills` (`packages/shared/src/chat-autocomplete/contract.ts:106`,
default `true`, surfaced at `packages/ui/src/settings-stage4/SettingsStage4Section.tsx:289-293`).
That flag belongs to the prompt-enhancer "suggested skill" flow. It is a **different** flow and
must never be reused as a marketplace policy: conflating them would silently turn on automatic
marketplace installs for every user who left the enhancer default untouched.

## 2. Product rule

Introduce one settings section with one boolean per install kind:

```ts
marketplaceAutoAcceptSettings = {
  skills: boolean;  // default false
  plugins: boolean; // default false
  mcp: boolean;     // default false
}
```

- **Default is explicit opt-in (`false` for all three).** The current product behaviour is manual
  install, so any other default would be a silent behaviour change. The prompt-enhancer default
  (`true`) is evidence for that *other* flow only.
- Auto-accept means: when ZCode itself is the initiator of a marketplace install (prompt-enhancer
  suggestion, `capability_missing` recovery, background marketplace sync), the install may proceed
  without an extra marketplace confirmation. It does **not** mean "install anything the UI asks".
- A renderer command can never turn auto-accept on per request. The policy is read from the
  resolved `AppSettings` snapshot at decision time; there is no `autoAccept` field on install RPC
  payloads.
- Turning a kind off only removes the shortcut; manual install keeps working exactly as today.

### Scoping

The policy is a global `AppSettings` preference (one owner: `settingService`). Workspace/project
trust is an orthogonal gate and is not encoded here: trust remains per-workspace/per-identity
(`2026-11-11-mcp-project-trust.md`, `2026-11-11-plugin-hooks-trust.md`). An auto-accept flag can
never upgrade an untrusted workspace, plugin, or MCP server into a trusted one.

## 3. Security invariants

These checks **always** run for every install, independent of the policy values:

1. Permission evaluation of the install capability (`InstallCapability` keeps
   `needsApproval: true`; see `2026-11-15-capability-install.md`). Auto-accept is not a permission
   mode and does not convert `ask`/`deny` into `allow`.
2. Signature/source verification and the marketplace snapshot validation (relative paths, size
   limits, mandatory `SKILL.md`, no overwrite of hand-written skills).
3. Plugin hook trust gate (`pluginId + version + hook digest`) and MCP project trust gate.
4. Untrusted-content framing for every external payload (`2026-11-11-untrusted-external-content.md`).
5. Fail closed: any failed/ambiguous trust check aborts the install even when the policy is on.

The policy only removes the *marketplace confirmation step* for ZCode-initiated installs. It can
never bypass 1–5. A per-request override is forbidden: the policy has exactly one write path (the
settings patch) and one read path (resolved settings snapshot).

## 4. Ownership and event order

Single state owner: `settingService`, persisted in `~/.zcode/v2/setting.json` as
`AppSettings.marketplaceAutoAcceptSettings`. `packages/shared` owns only the strict schema,
defaults and validation; it performs no IO and no install.

```text
UI toggle (A3/B)
   │  appSettingsPatchSchema (strict)
   ▼
settingService.update  ──►  ~/.zcode/v2/setting.json      (single writer)
   │
   └─ resolved AppSettings snapshot (resolveStage4Settings fills defaults)

ZCode-initiated install (suggestion / capability_missing / sync)     (A2)
   │
   ├─ read policy = settings.marketplaceAutoAcceptSettings[kind]
   ├─ permission gate            (always)
   ├─ signature/source validation(always)
   ├─ plugin-hook / MCP trust    (always)
   ├─ untrusted content framing  (always)
   │
   ├─ all gates pass && policy[kind]  → install, emit result (installed/already_installed)
   ├─ all gates pass && !policy[kind] → marketplace confirmation → install
   └─ any gate fails                  → blocked, no write, no partial install
```

Ordering/idempotency:

- The policy is read once per install decision from the resolved snapshot; a concurrent settings
  update affects only later decisions.
- Install is idempotent (`already_installed`); a retry after restart re-reads the persisted policy.
- Partial failure never flips the policy and never caches a failed capability as installed.

## 5. RPC contract

No new RPC method and no `zcode-protocol` change are needed in this slice. The field rides the
existing `AppSettings` contract:

- read: existing settings snapshot path, which validates through `appSettingsObjectSchema`
  (`packages/shared/src/validationAppSettings.ts:582-585`);
- write: existing settings update path, which validates through `appSettingsPatchSchema`
  (`packages/shared/src/validationAppSettings.ts:713-714`);
- both pick up the new section via `stage4SettingsObjectSchema.shape` / `stage4SettingsPatchSchema.shape`.

Runtime validation is the strict Zod schema: unknown keys and wrong types are rejected, never
silently coerced. No per-request `autoAccept` field is introduced.

## 6. Acceptance scenarios

| #   | Scenario                                             | Expected                                                              |
| --- | ---------------------------------------------------- | --------------------------------------------------------------------- |
| 1   | Legacy `setting.json` without the section            | resolves `{ skills: false, plugins: false, mcp: false }`              |
| 2   | `skills: true`                                       | skills auto-accepted; plugins/MCP stay manual                         |
| 3   | `plugins: true`                                      | plugins auto-accepted; skills/MCP stay manual                         |
| 4   | `mcp: true`                                          | MCP auto-accepted; skills/plugins stay manual                         |
| 5   | `skills: false` explicitly persisted                 | stays manual after re-read (explicit value wins over default)         |
| 6   | Wrong types (`"true"`, `1`, `null`) or unknown keys  | schema rejects (`safeParse.success === false`)                        |
| 7   | Patch with a single kind                             | only that kind changes; others remain untouched                       |
| 8   | Restart / persistence round-trip                     | serialized section re-parses to the same values                       |
| 9   | Partial install failure                              | failure surfaced; policy unchanged; nothing cached as installed       |
| 10  | Untrusted source while policy on                     | install blocked by trust/signature gate; policy does not bypass it    |

## 7. Shared interface contract for A2/A3/B

Exported from `packages/shared/src/stage4-settings/settings.ts` (re-exported via
`packages/shared/src/index.ts`):

```ts
export const marketplaceAutoAcceptSettingsSchema; // strict object, three boolean defaults false
export type MarketplaceAutoAcceptSettings = {
  skills: boolean;
  plugins: boolean;
  mcp: boolean;
};
// section on Stage4Settings / AppSettings:
marketplaceAutoAcceptSettings: MarketplaceAutoAcceptSettings;
// partial patch field:
stage4SettingsPatchSchema.shape.marketplaceAutoAcceptSettings;
```

- Defaults: `false` for `skills`, `plugins`, `mcp`. Do not duplicate them; call
  `resolveStage4Settings` / `stage4SettingsHostRuntime.resolveSettings`.
- Enforcement (A2) reads the resolved `AppSettings.marketplaceAutoAcceptSettings[kind]`; it must not
  accept an override argument from the caller.
- UI (B) writes only through the existing settings patch path.
- No service/UI code is part of this slice.
