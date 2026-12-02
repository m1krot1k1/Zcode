# Терминальный результат субагента

Статус: реализовано для прямых `Agent`/`Task` запусков и их background-финализации.

Связанные документы:

- [Лимит ходов turn](./max-turns-limit.md) — `error_max_turns` как ограниченный, а не успешный
  результат turn; здесь описано, как subagent runner превращает его в честный terminal-факт.
- [Относительный класс effort](./2026-11-14-subagent-reasoning-effort-level.md) — порядок резолва профиля,
  на который опирается default budget.

## Scope

Спецификация описывает терминальный контракт локального субагента:

1. пустой финальный отчёт не может быть `completed`;
2. прямой `Agent`/`Task` запуск получает default budget, если вызывающий его не задал;
3. при max-turns/limit-подобной ошибке уже собранный assistant-текст сохраняется как `Partial report:`;
4. координаторы (`start`, `orchestrator`) обязаны явно указать handoff status.

Не входит в scope: изменение семантики `task_graph` узлов, worker-ролей, hard deadline
(`subagentTaskTimeoutMinutes`) и пользовательского Stop. Deadline сохраняет прежнее
поведение: partial report читается тем же bounded reader.

## R1. Пустой отчёт — это failed

Владелец решения — `runAgentToCompletion` (`apps/zcode-cli/packages/core/src/subagent/runner-execution.ts`).
Сразу после возврата `runExploreAgent` и readiness hook он проверяет финальный `response`:

- `response` из одних пробелов/переводов строк — отчёта нет;
- наличие `<zcode-work-result>` (или presentation-конверта Start) означает, что отчёт есть,
  даже если вокруг блока нет прозы.

Пустой отчёт бросает `CoreError` с `context.code = AgentErrorCode.SUBAGENT_EMPTY_REPORT`
(`agent_subagent_empty_report`). Ошибка не глотается: foreground `runExploreSubagent`
финализирует задачу как `failed`, пишет failed-артефакт и возвращает ошибку родительскому
`Agent` tool result; background `runBackgroundAgent` вызывает `finalizeBackgroundFailure`,
поэтому registry, artifact и notification несут тот же failed-факт.

`deriveWorkResult` следует тому же правилу: пустой текст без явного `fallbackStatus` даёт
`status: "failed"` и `unresolved: ["no textual summary"]`. Явный `fallbackStatus` остаётся
победителем (DAG/lifecycle-пути сохраняют свою семантику).

## R2. Default budget прямого Agent/Task

`AgentInputObjectSchema` и `TaskInputSchema` принимают optional-поле `budget` той же формы,
что и `task_graph` узел:

```ts
budget?: { max_turns?: number; max_input_tokens?: number; max_wall_time_ms?: number };
```

Значения конвертируются в `SubagentExecutionBudget` один раз (snake_case → camelCase) и
передаются в `SubagentPort.launch`. В `launchSubagent` (единственная точка прямого запуска)
недостающие поля заполняются именованными константами:

- `DEFAULT_DIRECT_SUBAGENT_MAX_INPUT_TOKENS = 400_000`;
- `DEFAULT_DIRECT_SUBAGENT_MAX_WALL_TIME_MS = 900_000` (15 минут).

`maxTurns` по умолчанию **не** подставляется: единственный владелец этого лимита — профиль
и `subagents.maxTurns` (см. max-turns spec). Явные значения вызывающего всегда побеждают.
`task_graph` узлы идут через `port.run` со своим `budget` и поведения не меняют.

## R3. Partial checkpoint на limit

Bounded reader последнего assistant-текста из `runner-task-runtime.ts` экспортируется как
`readSubagentPartialReport` (лимит 4 000 символов) и используется не только hard deadline.

`isSubagentLimitError(error)` проходит по цепочке `cause` и возвращает `true` для:

- `resultType === "error_max_turns"` на ошибке или в её `context`;
- сообщения о max-turns/turn limit;
- budget-exhausted сообщений (`BUDGET_EXHAUSTED`, wall-time/input-token budget).

Когда `runExploreSubagent` или `finalizeBackgroundFailure` финализируют такую ошибку, к
сообщению добавляется:

```text
<canonical error>

Partial report:
<last assistant text>
```

Тот же текст попадает в failed artifact, registry `error`, `SubagentStopped`/background
notification и в ошибку, которую видит родитель. Registry `status` остаётся `failed`;
partial не превращает ограниченный результат в success. Успешно завершённая задача
(R1 пройден, terminal status `completed`) partial-ветку не задевает.

## R4. Handoff status координатора

Для ролей `start` и `orchestrator` (`isDelegationRouterAgentType`) `deriveWorkResult`
получает `requireHandoffStatus: true`. Если финальный текст непустой, но не содержит ни
валидного `<zcode-work-result>`, ни явного токена `status=completed|partial|blocked|failed`
(`status:` допускается), то:

- `workResult.status = "partial"`;
- в `workResult.unresolved` добавляется `handoff status missing`.

Задача при этом не помечается failed и `AgentOutput.status` остаётся `completed`:
неполный контракт виден в machine-readable WorkResult. Валидный блок или явный status
сохраняют вычисленный статус (`completed`). Worker-роли проверку не получают.

Дополнительно routing-контракт `start`/`orchestrator` запрещает после
`agent_subagent_empty_report`/`budget_exhausted` запускать новую широкую волну: родитель
читает artifact/output, сужает задачу до конкретного провала и делает не более одного
узкого retry либо возвращает `blocked` с evidence.

## Состояние и порядок событий

- Единственный владелец terminal-перехода — `RuntimeTaskRegistry` через
  `beginSubagentTaskFinalization`; новые проверки не пишут статус напрямую.
- Foreground: `runExploreAgent` → проверка R1 → `deriveWorkResult` → (limit? R3) →
  `writeFailedAgentArtifacts` → registry `failed` → `SubagentStopped` → throw в Agent tool.
- Background: тот же порядок внутри `runBackgroundAgent` → `finalizeBackgroundFailure`
  (artifact → registry → notification → background completed event).
- Default budget применяется до admission и до создания child runtime, поэтому execution
  guard и child `maxTurns` видят уже полный `SubagentExecutionBudget`.

## Проверки

- `apps/zcode-cli/packages/core/tests/subagent-terminal-result-contract.test.ts`:
  пустой/непустой отчёт, default и явный budget, synthetic wrapped max-turns error с partial
  report, coordinator/worker handoff.
- `apps/zcode-cli/packages/core/tests/work-result.test.ts`: пустой текст без
  `fallbackStatus` → `failed` + `no textual summary`; явный `fallbackStatus` сохраняется.
- Typecheck: `pnpm --dir apps/zcode-cli/packages/core exec tsc --noEmit`,
  `pnpm --dir apps/zcode-cli/packages/cli exec tsc --noEmit`.
