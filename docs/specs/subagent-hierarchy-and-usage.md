# Иерархия субагентов и агрегированный расход

## Зачем

Плоский список агентов не отвечает на вопросы «кто кого запустил», «сколько токенов
потратила вся ветка» и «какие skill/MCP/plugin были установлены или использованы».
Правая панель «Агенты» и карточка роя должны показывать дерево запусков и расход по
поддереву.

## Контракт данных

`ZCodeSessionRunningSubagent` / `ZCodeSessionEndedSubagent` (legacy protocol) и
`runningSubagentSummarySchema` (v4 snapshot) получают additive-поля:

- `parentChildSessionId?: string` — родительский child session для вложенного агента;
  отсутствует у прямого ребёнка корневой сессии.
- `usage?: { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens }` — собственный
  расход агента из `AgentCompletedOutput.usage`.
- `subtreeUsage?: то же` — собственный расход плюс все потомки; отсутствует у листьев.
- `capabilities?: string[]` — `skill:<name>`, `mcp:<server>`, `plugin:<name>`,
  `capability:<id>` из tool-вызовов дочерней сессии (Skill/InstallCapability/mcp\_\_\*).

Поля optional и не ломают старые Host/клиенты. Проекция `projectSessionSubagents`
заполняет parent по `childSession.parentID`, usage из tool output, capabilities из
сообщений ребёнка и считает `subtreeUsage` рекурсивно.

## UI

- Правая панель «Агенты»: элементы дерева с отступом по глубине, подписью родителя,
  строкой usage (`вход/выход/кэш`, для родителя — «с детьми») и чипами capabilities.
- Карточка роя: статус каждого агента берётся из running snapshot, а не из общего статуса.
- Remote Source Server: `promptEnhancerService` входит в remote workspace RPC contract,
  поэтому улучшение промптов исполняется на Host с моделью/провайдером.

## Проверка

- `hostRemoteWorkspaceServices.test.ts`: контракт remote-каналов и форвардинг энхансера.
- `subagentDirectorySidePane.test.ts`: рендер панели и переход в дочерний чат.
- `v4ConversationRowViewSwarmRun.test.tsx`: per-agent статус в карточке роя.
- `bootstrap` typecheck: поля проекции и subtree usage.
