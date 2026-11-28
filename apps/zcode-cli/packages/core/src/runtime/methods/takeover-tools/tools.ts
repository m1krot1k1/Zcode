import {
  SessionEventType,
  type ModelInputMessage,
  type ModelToolCall,
  type ModelToolContract,
} from "@zcode/contracts";
import { createRuntimeAssistantEntry, createRuntimeToolResultEntry } from "../../../agent/message-history.js";
import { modelMessageContentToText } from "../../deps.js";
import { modelContentForToolResult } from "../../helpers/index.js";
import type { AgentRuntimeInternal } from "../../internal.js";
import type { RuntimeModelTextResult } from "../../types.js";
import { commitTurnRequestEntries } from "../turn-output-token-continuation.js";
import { recordModelHistoryRound, type RegularTurnLoopState } from "../turn-loop-state.js";

/** Сколько раундов «модель → инструменты» перехват даёт резервной модели. */
export const TAKEOVER_TOOL_ROUNDS = 30;
/**
 * Суммарный бюджет текста результатов инструментов на одну попытку. Раунды ограничивают
 * число шагов, но не объём: без этого 30 раундов по 6 000 символов раздувают историю
 * запроса и следующий вызов падает по контексту. При исчерпании бюджета перехват
 * останавливает инструменты и просит итог, а не молча обрывается.
 */
export const TAKEOVER_TOOL_OUTPUT_CHAR_BUDGET = 120_000;
/** Потолок выходных токенов одного раунда: длинный вывод читается, но не съедает бюджет. */
const TOOL_RESULT_MAX_CHARS = 6_000;

/** Строка live-activity для карточки перехвата: команда до запуска, статус после. */
export function formatTakeoverToolActivity(
  calls: readonly ModelToolCall[],
  results?: readonly ExecutedToolCall[],
): string {
  if (results) {
    return results
      .map(
        (item) =>
          `${item.isError ? "✗" : "✓"} ${item.toolName}: ${
            item.isError ? "error" : "ok"
          } (${item.content.length} chars)`,
      )
      .join("\n");
  }
  return calls
    .map((call) => {
      const input = call.input as Record<string, unknown>;
      const raw = typeof input.command === "string" ? input.command : JSON.stringify(input);
      return `▶ ${call.name}: ${raw.replace(/\s+/gu, " ").slice(0, 180)}`;
    })
    .join("\n");
}

/**
 * Пишет live-activity в SubagentMessage: projection складывает её в `summaryText`
 * takeover-строки, а карточка показывает, что именно выполняется сейчас. Без этого
 * пользователь видел только спиннер на много минут (hydra/nmap) и считал, что работа
 * не идёт.
 */
export async function appendTakeoverToolActivity(
  runtime: AgentRuntimeInternal,
  state: RegularTurnLoopState,
  agentId: string,
  text: string,
): Promise<void> {
  const event = runtime.createEvent(
    SessionEventType.SubagentMessage,
    {
      agentId,
      text: `\n${text}`,
    },
    state.turnTraceContext,
  );
  await runtime.appendEvent(event, state.turnTraceContext);
  state.events.push(event);
}

/** Один раунд исполнения с live-activity до и после: команда и её статус. */
export async function executeTakeoverToolRound(
  runtime: AgentRuntimeInternal,
  state: RegularTurnLoopState,
  agentId: string,
  calls: readonly ModelToolCall[],
): Promise<ExecutedToolCall[]> {
  await appendTakeoverToolActivity(runtime, state, agentId, formatTakeoverToolActivity(calls));
  const executed = await Promise.all(
    calls.map((call) => executeTakeoverToolCall(runtime, state, call)),
  );
  await appendTakeoverToolActivity(
    runtime,
    state,
    agentId,
    formatTakeoverToolActivity(calls, executed),
  );
  return executed;
}

/**
 * Финальный запрос после исчерпания раундов/бюджета. Инструменты уже выполнены, но
 * последний ответ модели — пред-тул фраза («сейчас проверю...»). Один вызов без tools
 * заставляет её подвести итог, а не оставить пользователя с оборванной разведкой.
 *
 * Возвращает `undefined`, если итог не получен: вызывающая сторона обязана синтезировать
 * текст из факта `toolsExecuted`, а не возвращать пред-тул фразу.
 */
export async function requestTakeoverClosingSummary<
  T extends { text: string; finishReason: string },
>(input: {
  requestMessages: ModelInputMessage[];
  request: (withTools: boolean) => Promise<T>;
  logger?: {
    info?: (message: string, payload?: Record<string, unknown>) => void;
    warn?: (message: string, payload?: Record<string, unknown>) => void;
  };
  rounds: number;
  toolsExecuted: number;
  toolOutputChars: number;
}): Promise<T | undefined> {
  input.logger?.info?.("Uncensored takeover asks for a closing summary", {
    module: "core.runtime",
    event: "uncensored_takeover.summary_after_tool_limit",
    rounds: input.rounds,
    toolsExecuted: input.toolsExecuted,
    toolOutputChars: input.toolOutputChars,
  });
  input.requestMessages.push({
    role: "user",
    content:
      "Лимит раундов инструментов исчерпан. Не вызывай больше инструменты. " +
      "Подведи итог на языке пользователя: что уже выполнено, какие команды и " +
      "проверки проведены, какие результаты получены. Если доступ получить не " +
      "удалось, скажи это прямо.",
  });
  try {
    return await input.request(false);
  } catch (error) {
    input.logger?.warn?.("Uncensored takeover closing summary failed", {
      module: "core.runtime",
      event: "uncensored_takeover.summary_failed",
      reason: error instanceof Error ? error.message : String(error),
      rounds: input.rounds,
      toolsExecuted: input.toolsExecuted,
    });
    return undefined;
  }
}

export interface ExecutedToolCall {
  toolCallId: string;
  toolName: string;
  content: string;
  isError: boolean;
}

/**
 * Один инструмент исполняется уже при завершённом шаге, вне turn-loop, поэтому
 * реестр от него не ждёт `state.activeTurn`. Ассоциация к turn и участие в
 * permission-потоке работают как обычно.
 */
export async function executeTakeoverToolCall(
  runtime: AgentRuntimeInternal,
  state: RegularTurnLoopState,
  toolCall: ModelToolCall,
): Promise<ExecutedToolCall> {
  try {
    const result = await runtime.executor.execute(
      { id: toolCall.id, name: toolCall.name, input: toolCall.input },
      { traceContext: state.turnTraceContext },
    );
    const text = modelMessageContentToText(modelContentForToolResult(result));
    return {
      toolCallId: toolCall.id,
      toolName: toolCall.name,
      content: text.length > TOOL_RESULT_MAX_CHARS ? `${text.slice(0, TOOL_RESULT_MAX_CHARS)}…` : text,
      isError: result.success === false,
    };
  } catch (error) {
    return {
      toolCallId: toolCall.id,
      toolName: toolCall.name,
      content: error instanceof Error ? error.message : String(error),
      isError: true,
    };
  }
}

/**
 * Дописывает раунд резервной модели в ту же request-историю: assistant с tool calls и
 * результаты инструментов. Без этого следующий шаг основной модели не увидел бы работу
 * резервной модели и не смог бы её отбросить.
 */
export function commitTakeoverToolRound(
  runtime: AgentRuntimeInternal,
  state: RegularTurnLoopState,
  result: Pick<RuntimeModelTextResult, "text">,
  calls: readonly ModelToolCall[],
  executed: readonly ExecutedToolCall[],
): void {
  commitTurnRequestEntries(runtime, state.turnRequestState, [
    createRuntimeAssistantEntry(
      result.text,
      calls.map((call) => ({ id: call.id, name: call.name, input: call.input })),
    ),
    ...executed.map((item) =>
      createRuntimeToolResultEntry(item.toolCallId, item.toolName, item.content, item.isError),
    ),
  ]);
  state.toolCallCount += calls.length;
  recordModelHistoryRound(state);
}

/**
 * Какие инструменты получает резервная модель. Тот же список, что у main turn, поэтому
 * наследуются и ограничения turn (allowlist, выключенные subagents, automation-границы).
 * `ToolSearch`/`DeferredToolCall` отфильтрованы: у перехвата нет их состояния загрузки.
 */
export function takeoverToolContracts(
  runtime: AgentRuntimeInternal,
  state: RegularTurnLoopState,
): ModelToolContract[] {
  let tools: ModelToolContract[];
  try {
    tools = runtime.getTools(state.model);
  } catch {
    return [];
  }
  return tools.filter(
    (tool) => tool.name !== "ToolSearch" && tool.name !== "DeferredToolCall",
  );
}

/**
 * Сообщения одного раунда для повторного запроса: assistant со **структурными**
 * `toolCalls` и tool-результаты с `toolCallId`/`toolName`.
 *
 * РЕГРЕССИЯ (живой лог 2026-11-28, 11:45:37Z): раньше раунд собирался текстом —
 * `{role:"tool", content:"Bash (ok): …"}`, — и адаптер (`adapters/src/model/transform.ts`)
 * отвергал его ещё до сети: «Tool model messages require toolCallId and toolName».
 * Инструменты исполнялись, а результаты до модели не доезжали, и раунд обрывался.
 * Текстовое представление вызовов не заменяет их: провайдер сопоставляет результат
 * с вызовом только по этим двум полям.
 */
export function takeoverRoundMessages(
  text: string,
  calls: readonly ModelToolCall[],
  executed: readonly ExecutedToolCall[],
): ModelInputMessage[] {
  return [
    {
      role: "assistant",
      content: text.trim(),
      toolCalls: calls.map((call) => ({ id: call.id, name: call.name, input: call.input })),
    },
    ...executed.map((item) => ({
      role: "tool" as const,
      content: item.content,
      toolCallId: item.toolCallId,
      toolName: item.toolName,
      isError: item.isError,
    })),
  ];
}
