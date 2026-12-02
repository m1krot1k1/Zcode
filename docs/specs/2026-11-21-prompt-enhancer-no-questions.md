# Prompt enhancer without questions

The default structured rewrite scales to the size of the task. It produces a compact instruction
for one action and uses sections only when they help distinguish deliverables, scope or verification.
The author's current draft owns requirements. Repository and conversation context are evidence.
Unsupported inferences appear only in preview metadata and important unknowns become checks.

A custom system prompt defines durable instructions for the author's agent. The shared enhancer
keeps its role, scope, authority and decision rules while retaining explicit requirements and examples.
Composer mode, repository hints and incidental task keywords cannot turn it into a one-off work order.
The shared pipeline carries inputs as JSON strings so prompt text with closing tags or role-like
markers remains in the same field. Host and CLI use the same encoder and contract.
Both App entry points use the target Host's saved style and enabled flag with Structured as the
common default. The shared extractor protects literal `@path` and `$skill` markers in UI and CLI
drafts using the existing mention validation on model output.

Date: 2026-11-21. Status: implemented in 3.17.143.

## Problem

The composer enhance button produced a structured rewrite, but it did not classify the
task, choose a prompt framework, or surface capability suggestions. It also had no
explicit consent boundary before mutating the composer draft. The product rule is now:
**never ask the author a clarifying question; infer, mark assumptions, and let the author
accept or reject the result.**

## Ownership

- `packages/shared/src/prompt-enhancer/classify.ts` owns deterministic domain/task/framework
  classification.
- `packages/shared/src/prompt-enhancer/meta-prompts.ts` owns the enhancer contract and
  framework guidance.
- `packages/shared/src/prompt-enhancer/pipeline.ts` owns parsing and bounds.
- `packages/services/src/prompt-enhancer/service.ts` binds classification, model call,
  streaming, cancellation and result provenance.
- `packages/ui/src/prompt-enhancer-ui/*` owns preview, Apply, Cancel and Undo.

## Rules

1. **No clarifying questions.** The system prompt explicitly forbids them. Ambiguity is
   resolved with an assumption record (`draft` / `repository` / `model`).
2. **Automatic classification.** The classifier derives a coarse `domain` and `taskKind`
   from the draft, target and collaboration mode. It is a hint, not a new requirement.
3. **Framework selection.**
   - `TAG` for a short single action;
   - `CARE` when an example/style reference is requested;
   - `RISE` for multi-step, implementation, bugfix, refactor, planning or plan mode;
   - `ORACLE` for long/open-ended work and the fallback.
4. **Capability suggestions.** The model may return
   `skill`/`mcp`/`agent`/`plugin` suggestions with a reason. The Host marks every
   suggestion `requiresConsent: true`; that flag is a provenance marker only.
   Skills that the app itself suggested are installed **automatically by the system** as
   soon as the suggestion list arrives (an effect after the enhance result, never a render
   side effect): no click and no extra confirmation. Installation is idempotent and
   observable (`installing` / `installed` / `error`); a failure is shown on its row with
   the Host message and never breaks the composer or the preview. Only skills the enhancer
   suggested are auto-installed; arbitrary skills still install manually from the
   marketplace panel. `promptEnhancerSettings.autoInstallSuggestedSkills` (default `true`,
   exposed as the "Auto-install suggested skills" switch in Settings → Prompt enhancer)
   controls the behaviour; when it is off, the row falls back to a manual install button.
5. **Preview/consent.** Composer enhancement opens a before/after dialog. The editor is
   not mutated until Apply. Cancel discards. After Apply, Undo restores the exact original
   draft for 30 seconds.
   System-instruction editors (e.g. the subagent system prompt field) apply the result
   straight into the field as a form draft, without a dialog; only explicitly saving the
   form commits it. Composer preview/consent behavior is unchanged.
6. **Cancellation/timeout.** Existing request abort/timeout behavior is preserved; a
   canceled request never applies text.
7. **Language and mentions.** The rewrite stays in the author's language and preserves
   protected mentions byte-for-byte.
8. **Provenance UI.** The preview shows framework, domain, task kind, assumptions and
   capability suggestions with live install status and `skills.sh` provenance. The only
   side effect is the declared auto-install, and it is visible per row.

## Target-host routing (2026-11-23)

The system-instruction enhancer must run on the host that owns the target workspace,
not on the ambient settings host.

- `SubagentsSection` resolves the target scope through
  `useWorkspaceServicesResolution(targetWorkspacePath, …, targetWorkspaceIdentity)` and
  passes that accessor to `SubagentForm`.
- `SubagentForm` passes the accessor to `SystemPromptEnhanceAction`.
- `SystemPromptEnhanceAction` prefers the supplied accessor's
  `promptEnhancerService` and falls back to the ambient provider only when no
  target-scoped accessor is available (previews/tests).
- The request carries `targetWorkspacePath`/`targetWorkspaceIdentity`, so model
  selection, provider configuration, skills/subagents and any host-owned MCP execution
  stay on the SSH server. The local scenario resolves to the local host and keeps its
  previous behavior.

## Acceptance

- A short "rename the button" draft selects `TAG`.
- A multi-step TypeScript implementation selects `RISE`, `domain=coding`,
  `taskKind=feature`.
- An explicit "like this example" selects `CARE`.
- A long open-ended brief falls back to `ORACLE`.
- The system prompt contains "Never ask the author a question" and the selected
  framework.
- Capability suggestions are returned with `requiresConsent: true`; malformed entries are
  dropped.
- Composer does not mutate the draft before Apply; Cancel leaves it unchanged; Undo
  restores the original.
- Arriving capability suggestions start exactly one automatic install per skill; no click
  and no confirmation is required, and an already installed skill is skipped.
- An install failure is reported on its row (with the Host message), does not throw in the
  composer, and leaves the other suggestions and the preview usable. Retry happens only on
  explicit user action.
- With `autoInstallSuggestedSkills: false` the row keeps the manual install button.
- An automatically installed suggestion can be removed from the row after one inline
  confirmation.
- Existing streaming/cancel/mention-protection tests stay green.
- With an SSH workspace selected, the system-prompt enhance request is sent to the
  remote host's `promptEnhancerService` even when the settings page is rendered under
  the local host; a target-scoped accessor wins over the ambient one.
- With a local workspace, the request still goes to the local host.

## Evidence

- `packages/shared/src/prompt-enhancer/classify.test.ts`
- `packages/shared/src/prompt-enhancer/contract.test.ts`
- `packages/services/src/prompt-enhancer/contract.test.ts`
- `packages/services/test/prompt-enhancer/promptEnhancerService.test.ts`
- `packages/ui/src/prompt-enhancer-ui/enhancePromptButton.test.tsx`
- `packages/ui/src/prompt-enhancer-ui/EnhancePromptDetails.test.tsx`
- `packages/ui/src/prompt-enhancer-ui/useSuggestedSkillAutoInstall.test.tsx`
- `packages/ui/src/prompt-enhancer-ui/systemPromptEnhanceAction.test.tsx`
- `apps/zcode-cli/packages/cli/tests/enhance-command.test.ts`

## Capability Resolver follow-up

The suggestion list is now resolved against the installed capability index and surfaced
with `installed`/`source` provenance; see
[`2026-11-21-task-brief-capability-resolver.md`](./2026-11-21-task-brief-capability-resolver.md).
Skill suggestions are installed automatically: when the enhance result arrives, the
composer starts one marketplace install per suggested, not-yet-installed skill through the
existing skills service. `requiresConsent` stays in the payload as provenance only and is
no longer rendered as a confirmation step. MCP/plugin/agent suggestions are still not
installed automatically, and arbitrary skills keep their manual install path in the
marketplace panel.

## Транзиентный канал после переключения workspace (2026-11-26)

После смены workspace или переподключения SSH Host пересоздаётся, канал
`prompt-enhancer` на короткое время ещё не зарегистрирован. Одиночный клик `Enhance`
падал сразу с `Unknown channel: prompt-enhancer`, и улучшение «переставало работать»
именно на remote.

- Транспортная ошибка (`unknown channel`, закрытое/потерянное соединение,
  `not connected`, `ECONNREFUSED`) повторяется до трёх раз с задержками 300/700/1500 мс —
  за это время Host успевает подняться, а повтор идемпотентен: запрос несёт один
  `requestId`, стрим-подписка уже установлена.
- Содержательные ошибки модели (коды провайдера, 4xx/5xx) не повторяются: их повтор
  только тратит токены и время.
- Отмена пользователем по-прежнему даёт статус `cancelled` без повтора.

Acceptance: тест `usePromptEnhancer` — транзиентная ошибка → второй вызов и успешный
результат; ошибка модели → ровно один вызов и статус `error`.
