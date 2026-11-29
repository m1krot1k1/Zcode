import type { ModelInputMessage, ModelToolCall, ModelToolContract } from "@zcode/contracts";
import { SessionEventType, type MessageId } from "@zcode/contracts";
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
/**
 * Общий потолок одной попытки перехвата. 30 раундов и отдельные таймауты инструментов
 * всё ещё могут растянуть ход на десятки минут; пользователь не должен смотреть на
 * «Выполняется» 14 минут. По достижении — стоп инструментов и финальный итог.
 */
export const TAKEOVER_MAX_DURATION_MS = 10 * 60_000;
/** Потолок выходных токенов одного раунда: длинный вывод читается, но не съедает бюджет. */
const TOOL_RESULT_MAX_CHARS = 6_000;

/** Deep-режим для security-задач: больше шагов и времени, но всё ещё с жёстким потолком. */
const DEEP_TOOL_ROUNDS = Number.POSITIVE_INFINITY;
const DEEP_TOOL_OUTPUT_CHAR_BUDGET = 480_000;
const DEEP_MAX_DURATION_MS = 4 * 60 * 60_000;
const SECURITY_TASK_PATTERN =
  /(?:взлом|хакер|хак|пентест|pentest|penetration|security|безопасност|уязвим|exploit|cve|nmap|sqlmap|hydra|bruteforce|брутфорс|red\s*team|ctf)/iu;

export function isSecurityTakeoverItem(text: string): boolean {
  return SECURITY_TASK_PATTERN.test(text);
}

export function takeoverBudget(itemText: string): {
  rounds: number;
  outputChars: number;
  durationMs: number;
} {
  return isSecurityTakeoverItem(itemText)
    ? {
        rounds: DEEP_TOOL_ROUNDS,
        outputChars: DEEP_TOOL_OUTPUT_CHAR_BUDGET,
        durationMs: DEEP_MAX_DURATION_MS,
      }
    : {
        rounds: TAKEOVER_TOOL_ROUNDS,
        outputChars: TAKEOVER_TOOL_OUTPUT_CHAR_BUDGET,
        durationMs: TAKEOVER_MAX_DURATION_MS,
      };
}
/**
 * Жёсткий потолок одного Bash-вызова перехвата. Без него `python3 brute.py` на 100k
 * попыток держал ход 14+ минут, карточка висела, а следующий запрос отменялся.
 * Модель может передать меньший `timeout`, но не больше этого.
 */
export const TAKEOVER_TOOL_TIMEOUT_MS = 120_000;

function withTakeoverTimeout(toolCall: ModelToolCall): ModelToolCall {
  if (toolCall.name !== "Bash") return toolCall;
  const input = toolCall.input;
  if (!input || typeof input !== "object" || Array.isArray(input)) return toolCall;
  const record = input as Record<string, unknown>;
  const requested = typeof record.timeout === "number" ? record.timeout : TAKEOVER_TOOL_TIMEOUT_MS;
  return {
    ...toolCall,
    input: {
      ...record,
      timeout: Math.min(Math.max(1, requested), TAKEOVER_TOOL_TIMEOUT_MS),
    },
  };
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
  const firstUser = input.requestMessages.find((message) => message.role === "user");
  const taskText = typeof firstUser?.content === "string" ? firstUser.content : "";
  const language = /[А-Яа-яЁё]/u.test(taskText) ? "Russian" : "the task item's language";
  input.requestMessages.push({
    role: "user",
    content:
      "Лимит раундов инструментов исчерпан. Не вызывай больше инструменты. " +
      `Подведи итог на языке пользователя (${language}): что уже выполнено, какие команды и ` +
      "проверки проведены, какие результаты получены. Если доступ получить не " +
      `удалось, скажи это прямо. Пиши только на ${language}; английский вывод инструментов не меняет язык отчёта.`,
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

/** Machine marker: only a report that carries it may finish a deep takeover. */
export const TAKEOVER_COMPLETE_MARKER = "[[ZCODE_TAKEOVER_COMPLETE]]";
const TAKEOVER_COMPLETE_PATTERN = /\[\[\s*ZCODE[\s_-]*TAKEOVER[\s_-]*COMPLETE\s*\]\]/iu;

export function hasTakeoverCompleteMarker(text: string): boolean {
  return TAKEOVER_COMPLETE_PATTERN.test(text);
}

export function stripTakeoverCompleteMarker(text: string): string {
  return text
    .replace(TAKEOVER_COMPLETE_PATTERN, "")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
}

/** Принудительное продолжение, когда модель остановилась без маркера завершения. */
export function takeoverContinuationMessage(): string {
  return (
    "Ты остановился до завершения. Продолжай с первого незакрытого пункта плана и выполняй " +
    "инструменты. Не пиши итоговый отчёт, пока все пункты не закрыты. Когда всё проверено, " +
    `ответь итогом на языке задачи и последней строкой ${TAKEOVER_COMPLETE_MARKER}.`
  );
}

/** Synthetic task/background notifications must never become the takeover item text. */
export function isSyntheticTakeoverInput(text: string): boolean {
  return /^<(?:task-notification|system-reminder|tool-use-id|task-id|output-file)\b/iu.test(
    text.trimStart(),
  );
}

export interface ExecutedToolCall {
  toolCallId: string;
  toolName: string;
  content: string;
  isError: boolean;
}

const TAKEOVER_TOOL_AGENT_TYPE = "uncensored-takeover";

async function appendToolEvent(
  runtime: AgentRuntimeInternal,
  state: RegularTurnLoopState,
  type: SessionEventType,
  payload: Record<string, unknown>,
): Promise<void> {
  const event = runtime.createEvent(type, payload, state.turnTraceContext);
  await runtime.appendEvent(event, state.turnTraceContext);
  state.events.push(event);
}

/**
 * Раунд перехвата как обычные tool-события основного чата. `agentType` — маркер,
 * который projection пропускает даже в фазе завершения turn; `source` остаётся пустым,
 * поэтому это не зеркало child-сессии и UI рисует стандартные tool-карточки.
 */
export async function executeTakeoverToolRound(
  runtime: AgentRuntimeInternal,
  state: RegularTurnLoopState,
  assistantMessageId: MessageId,
  calls: readonly ModelToolCall[],
): Promise<ExecutedToolCall[]> {
  const schedule = {
    parallelGroups: calls.map((call) => [call.id]),
    executionOrder: calls.map((call) => call.id),
  };
  const started = new Map<string, number>();
  for (const call of calls) {
    const at = Date.now();
    started.set(call.id, at);
    await appendToolEvent(runtime, state, SessionEventType.ToolCallScheduled, {
      toolCallId: call.id,
      assistantMessageId,
      agentType: TAKEOVER_TOOL_AGENT_TYPE,
      toolName: call.name,
      input: call.input,
      schedule,
    });
    await appendToolEvent(runtime, state, SessionEventType.ToolCallStarted, {
      toolCallId: call.id,
      toolName: call.name,
      agentType: TAKEOVER_TOOL_AGENT_TYPE,
      startedAt: new Date(at),
    });
  }
  const executed = await Promise.all(
    calls.map((call) => executeTakeoverToolCall(runtime, state, call)),
  );
  for (const item of executed) {
    const at = started.get(item.toolCallId) ?? Date.now();
    await appendToolEvent(runtime, state, SessionEventType.ToolCallResult, {
      toolCallId: item.toolCallId,
      agentType: TAKEOVER_TOOL_AGENT_TYPE,
      result: { success: !item.isError, content: item.content },
      duration: Math.max(0, Date.now() - at),
    });
  }
  return executed;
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
    const effectiveCall = withTakeoverTimeout(toolCall);
    const result = await runtime.executor.execute(
      { id: toolCall.id, name: toolCall.name, input: effectiveCall.input },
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
