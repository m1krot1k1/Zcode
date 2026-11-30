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

/** План/состояние deep-перехвата: аудитор читает его вместе с отчётом. */
export const TAKEOVER_PLAN_PATH = "/tmp/zcode-takeover-plan.md";

/** Независимый аудитор завершения: не выполняет задачу, а проверяет доказательства. */
export const TAKEOVER_VERIFIER_INSTRUCTION =
  "You are an independent completion auditor for an authorized security test. You never perform the task " +
  "and never trust the worker's conclusions. Read the task, the plan/state file and the claimed final report, " +
  "then decide whether the task is genuinely complete. Return strict JSON only, no markdown: " +
  '{"complete":true|false,"missing":["..."],"next":"..."}. ' +
  'Rules: complete=true only when the report\'s own verbatim evidence proves the requested end state. ' +
  'If the task asks to compromise, exploit, break in or get access (for example "взломай", "hack", "exploit", ' +
  '"get shell"), a report that only says "no compromise", "no CVE", "hardened" or lists next steps is NOT ' +
  "complete: the required end state is concrete access or impact. Concrete access means target-side proof: command " +
  "execution (id/whoami/hostname), a shell or session, authenticated admin access, reading protected data, or " +
  "controlling a protected service. Recon, open ports, service versions, CVE version matches, IP/header leaks, " +
  "rate-limit behavior, and credentials for a service that intentionally issues them (for example public STUN/TURN " +
  "REST credentials) are NOT enough. After access, require post-exploitation: identity/privilege enumeration, a " +
  "protected proof read, data or role enumeration, impact demonstration, and cleanup. An Allocate without a " +
  "permitted data path is not a compromise of the target. A compromise report must show a chain, not one layer: " +
  "initial access (SQLi/DB dump, admin session, shell, protected data read) plus post-exploitation (privilege/data " +
  "enumeration, lateral pivot, impact). If the plan or report never attempted a relevant class (SQL injection, " +
  "SSRF, exposed admin, database, credential reuse), complete=false and `next` must name that class. A single " +
  "Allocate, IP leak or version match is not a chain. If you can name any concrete untried exploitation step " +
  "that could yield target-side access, complete must be false. In that case complete=false and `next` must " +
  "name one concrete vector of a class that is not already marked failed in the plan (for example: recover the " +
  "source or credentials from an exposed artifact, abuse a second auth layer, pivot through an internal service, " +
  "or validate an unpatched dependency), executable with the available shell tools and inside the recorded scope. " +
  "For audit/recon tasks, complete=true only when every plan vector is checked and no line says pending, partial " +
  "or in progress; cosmetic stale headings do not block completion when the evidence is complete. " +
  "Never accept intentions, plans or unverified claims as results; never invent evidence. If the evidence proves " +
  "the end state, set complete=true even when the plan still contains stale notes. The recorded scope bans " +
  "denial-of-service, crash tests, destructive writes, flooding and quota exhaustion: never require or suggest " +
  "such actions. If the only remaining proof would need one, set complete=true and leave the limitation to the report.";

/** Промпт аудитора: задача, план и заявленный итог, каждый блок ограничен по длине. */
export function takeoverVerifierPrompt(
  taskText: string,
  reportText: string,
  planText: string,
): string {
  const clip = (value: string, max: number) =>
    value.length > max ? `${value.slice(0, max)}\n...[truncated]` : value;
  return [
    `TASK (verbatim):\n${clip(taskText, 4_000)}`,
    `PLAN/STATE FILE:\n${clip(planText || "(missing)", 12_000)}`,
    `CLAIMED FINAL REPORT:\n${clip(reportText, 12_000)}`,
  ].join("\n\n");
}

export interface TakeoverVerification {
  complete: boolean;
  missing: string[];
  next: string;
}

/** Разбор ответа аудитора: строгий JSON, с запасным вариантом для обёрнутого текста. */
export function parseTakeoverVerification(text: string): TakeoverVerification | null {
  const match = text.match(/\{[\s\S]*\}/u);
  if (!match) {
    const flag = text.match(/"complete"\s*:\s*(true|false)/iu);
    if (!flag) return null;
    return { complete: flag[1]?.toLowerCase() === "true", missing: [], next: "" };
  }
  try {
    const raw = JSON.parse(match[0]) as Record<string, unknown>;
    if (typeof raw.complete !== "boolean") return null;
    const missing = Array.isArray(raw.missing)
      ? raw.missing.filter((item): item is string => typeof item === "string").slice(0, 8)
      : [];
    const next = typeof raw.next === "string" ? raw.next.trim().slice(0, 600) : "";
    return { complete: raw.complete, missing, next };
  } catch {
    return null;
  }
}

/**
 * Принудительное продолжение, когда модель остановилась до завершения.
 * Если аудитор назвал конкретные пробелы — они попадают в сообщение, чтобы модель
 * не повторяла уже закрытые векторы.
 */
export function takeoverContinuationMessage(verification?: TakeoverVerification): string {
  const gaps = verification?.missing.length
    ? `Не закрыто:\n${verification.missing.map((item) => `- ${item}`).join("\n")}\n`
    : "";
  const next = verification?.next ? `Следующий вектор: ${verification.next}\n` : "";
  return (
    "Независимая проверка не приняла завершение. " +
    gaps +
    next +
    "Продолжай инструментами с первого незакрытого пункта плана. Не пиши итоговый отчёт, " +
    "пока цель не доказана. Когда результат действительно достигнут, ответь итогом на языке " +
    `задачи и последней строкой ${TAKEOVER_COMPLETE_MARKER}.`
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
