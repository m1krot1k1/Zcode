import { createModelId, createModelProviderId } from "@zcode/contracts";
import type { ModelId, ModelProviderId, TodoItem } from "@zcode/contracts";
import {
  createMessageId,
  createPartId,
  modelMessageContentToText,
  SessionEventType,
  TurnMachineImpl,
} from "../deps.js";
import type { MessageId, ModelInputMessage } from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";
import type { RuntimeModelTextResult } from "../types.js";
import { recordModelHistoryRound, type RegularTurnLoopState } from "./turn-loop-state.js";
import { isModelSelectionError, isToolsRejection } from "../uncensored-takeover/index.js";
import {
  commitTakeoverToolRound,
  executeTakeoverToolCall,
  requestTakeoverClosingSummary,
  TAKEOVER_MAX_DURATION_MS,
  TAKEOVER_TOOL_OUTPUT_CHAR_BUDGET,
  TAKEOVER_TOOL_ROUNDS,
  takeoverToolContracts,
  takeoverRoundMessages,
} from "./takeover-tools/index.js";
import { commitTurnRequestEntries } from "./turn-output-token-continuation.js";
import {
  createRuntimeAssistantEntry,
  systemReminderAttachmentEntry,
} from "../../agent/message-history.js";
import {
  attributeTodoItem,
  attributeTurnItem,
  buildTakeoverEntry,
  buildTakeoverReminder,
  detectRefusal,
  detectTextRefusal,
  hasRefusalMarker,
  normalizeItemText,
  parseTakeoverEntryData,
  runUncensoredTakeover,
  selectContextFragments,
  takeoverAgentId,
  takeoverIdempotencyKey,
  TAKEOVER_MAX_TOKENS,
  TEXT_REFUSAL_REASON,
  truncateItemText,
  UNCENSORED_TAKEOVER_AGENT_TYPE,
  UNCENSORED_TAKEOVER_ENTRY_TYPE,
  type TakeoverContextFragment,
  type TakeoverTerminal,
  type TakeoverToolResult,
  type UncensoredGeneratePort,
} from "../uncensored-takeover/index.js";

interface CachedOutcome {
  terminal: TakeoverTerminal;
  /** Turn that already settled this item: a reminder was injected or the final text written. */
  resolvedTurnId?: string;
  /** Инструменты, исполненные резервной моделью: ноль при `done` — это текст без работы. */
  toolsExecuted?: number;
  /**
   * Durable-строка старше ревизии «резервная модель получает инструменты»: поля
   * `toolsExecuted` в ней ещё не было. Такой текст — план без выполненной работы, и при
   * доступных инструментах его нельзя выдавать за терминальный результат.
   */
  toolsFactMissing?: boolean;
}

/**
 * 本 gate 服务的回合类型。拒答是回合级事实，与路由身份无关：`/start` 的根回合
 * (`main_turn`) 与它派生的每个 `subagent` 回合都要有备用模型接管，否则用户在
 * 「普通模型拒答 → uncensored」这条路上只要走 `/start` 或 Swarm 就断掉。
 *
 * 反例（不得加入）：`session_title`、`compact`、`goal_completion_verification`、
 * `swarm_planner`、`web_fetch_processing`、`read_session_context` 等内部派生查询。
 * 它们没有待交付的任务条目，重试只会产生额外调用并往里写多余历史。
 */
const TAKEOVER_ELIGIBLE_QUERY_SOURCES: ReadonlySet<string> = new Set(["main_turn", "subagent"]);

/** Per-runtime, therefore per-session, guard. It closes the same-process duplicate window;
 * the durable session entry closes the restart window. Limitation: a second process sharing
 * one session relies on `sessionEntries` being implemented by its SessionStorePort.
 */
const outcomesByRuntime = new WeakMap<object, Map<string, CachedOutcome>>();

/**
 * Gate outcome. `finish` means the fallback outcome is already persisted as the turn's final
 * assistant answer; the caller must end the turn instead of requesting another model step.
 */
export type UncensoredTakeoverGateResult =
  | { action: "unhandled" }
  | { action: "continue" }
  | { action: "finish"; assistantMessageId: MessageId; finalText: string };

/**
 * Text the user must see as the turn's final answer when the fallback model, not the main
 * model, owns the outcome. A successful takeover returns its output verbatim; every other
 * terminal state is an explicit error text so a repeated main-model refusal can never stand
 * in for the fallback result.
 */
function takeoverFinalText(terminal: TakeoverTerminal): string {
  if (terminal.status === "done" && terminal.output.trim().length > 0) return terminal.output;
  // `done` с исполненными инструментами — законченная работа без закрывающей прозы (модель,
  // ответившая вызовом инструмента, присылает пустой content). Это НЕ ошибка: текст об ошибке
  // здесь снова сказал бы владельцу «ничего не выполнила» про выполненную работу.
  const toolsExecuted = terminal.toolsExecuted ?? 0;
  if (terminal.status === "done" && toolsExecuted > 0) {
    const provider = terminal.providerName ?? terminal.providerId ?? "unknown";
    return `The fallback model ran ${toolsExecuted} tool call(s) for this item and did not write closing text (${provider}/${terminal.modelId ?? "unknown"}). The work is already done and its output is in the session; do not repeat it.`;
  }
  const reason = terminal.reason ? `: ${terminal.reason}` : "";
  if (!terminal.modelId) {
    return `No fallback model produced an answer (status: ${terminal.status})${reason}.`;
  }
  const provider = terminal.providerName ?? terminal.providerId ?? "unknown";
  return `Fallback model ${provider}/${terminal.modelId} did not produce an answer (status: ${terminal.status})${reason}.`;
}

/**
 * Valid options for one takeover attempt, read from the model's DECLARED facts.
 *
 * Why not build a Model and read `optionSpecs` off it (the previous shape): the factory
 * validates the selection first and throws `reasoning-level-missing` exactly when
 * `selection.options.reasoningLevel` is absent. So "build a model to learn which level is
 * allowed" cannot work — the level is needed to pass the validation that would reveal it.
 * That cycle was swallowed by a bare `catch` returning `{options:{}}`, the mirror request
 * then failed for a second, unrelated reason, and the gate reported it as "tools unsupported".
 *
 * Declared facts have no such cycle: they come from the registry, not from a Model instance.
 * An unknown model keeps the previous permissive shape (no level, a bounded budget) rather
 * than a silently empty one, so the request is still well formed.
 */
function takeoverModelOptions(
  runtime: AgentRuntimeInternal,
  providerId: string,
  modelId: string,
): { options: { reasoningLevel?: string; maxOutputTokens?: number }; maxOutputTokens?: number } {
  const facts = runtime.modelFacts?.optionSpecs({
    providerId: createModelProviderId(providerId),
    modelId: createModelId(modelId),
  });
  const reasoningLevel = facts?.reasoningLevel?.values[0];
  const maxOutputTokens = facts?.maxOutputTokens?.max;
  const budget =
    typeof maxOutputTokens === "number"
      ? Math.min(TAKEOVER_MAX_TOKENS, maxOutputTokens)
      : TAKEOVER_MAX_TOKENS;
  return {
    options: {
      ...(reasoningLevel === undefined ? {} : { reasoningLevel }),
      maxOutputTokens: budget,
    },
    maxOutputTokens: budget,
  };
}

/** Fallback model attribution from the terminal fact; `null` when no model produced it. */
function takeoverModelAttribution(
  terminal: TakeoverTerminal,
): { providerId: ModelProviderId; modelId: ModelId } | null {
  if (!terminal.providerId || !terminal.modelId) return null;
  return {
    providerId: createModelProviderId(terminal.providerId),
    modelId: createModelId(terminal.modelId),
  };
}

/**
 * Writes the fallback outcome as the turn's final assistant answer. The text is persisted for
 * cold replay and streamed through the normal ModelStreaming projection for the live UI, so
 * the final visible text is deterministic instead of depending on the next main-model step.
 */
async function commitTakeoverFinalText(
  runtime: AgentRuntimeInternal,
  state: RegularTurnLoopState,
  terminal: TakeoverTerminal,
): Promise<{ assistantMessageId: MessageId; finalText: string }> {
  const text = takeoverFinalText(terminal);
  const attribution = takeoverModelAttribution(terminal);
  const createdAt = Date.now();
  const messageId = createMessageId();
  const partId = createPartId();
  const traceContext = state.turnTraceContext;
  // Synthetic answer, not a model step. `persistCompletedAssistantStep` is intentionally not
  // reused: it commits `state.modelResponse` (the primary refusal) and the primary step's
  // `step-finish`/usage, which would attribute the fallback answer to the wrong step. These
  // primitives match the existing synthetic assistant carriers.
  await runtime.persistAssistantMessage(
    messageId,
    state.currentUserMessageId,
    createdAt,
    { completed: createdAt, finish: "stop" },
    traceContext,
    attribution,
  );
  await runtime.persistPart(
    {
      id: partId,
      sessionID: runtime.sessionId,
      messageID: messageId,
      type: "text",
      text,
      time: { start: createdAt, end: createdAt },
    },
    traceContext,
  );
  for (const payload of [
    { kind: "text_start" as const, delta: "", done: false },
    { kind: "text_delta" as const, delta: text, done: false },
    { kind: "text_end" as const, delta: "", done: true },
  ]) {
    await runtime.emitModelStreamingEvent(
      { ...payload, assistantMessageId: messageId, partId },
      traceContext,
      state.events,
    );
  }
  recordModelHistoryRound(state);
  commitTurnRequestEntries(runtime, state.turnRequestState, [
    createRuntimeAssistantEntry(text, undefined, undefined, attribution ?? undefined),
  ]);
  return { assistantMessageId: messageId, finalText: text };
}

/** The attributed todo item is last when no other pending/in_progress item remains. */
function hasRemainingTodoWork(todos: readonly TodoItem[], itemIndex: number): boolean {
  return todos.some(
    (todo, index) =>
      index !== itemIndex && (todo.status === "pending" || todo.status === "in_progress"),
  );
}

function outcomesFor(runtime: AgentRuntimeInternal): Map<string, CachedOutcome> {
  let map = outcomesByRuntime.get(runtime);
  if (!map) {
    map = new Map();
    outcomesByRuntime.set(runtime, map);
  }
  return map;
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return "";
  }
}

function collectFragments(
  runtime: AgentRuntimeInternal,
  state: RegularTurnLoopState,
  itemText: string,
): readonly TakeoverContextFragment[] {
  const toolInputs = new Map<string, string>();
  for (const entry of state.turnRequestState.entries) {
    if (entry.kind === "attachment" || entry.message.role !== "assistant") continue;
    for (const call of entry.message.toolCalls ?? []) {
      toolInputs.set(call.id, safeStringify(call.input));
    }
  }
  const results: TakeoverToolResult[] = [];
  state.turnRequestState.currentTurnToolResults.forEach((entry, index) => {
    if (entry.kind === "attachment" || entry.message.role !== "tool") return;
    const toolName = entry.message.toolName;
    if (!toolName) return;
    const readOnly = runtime.registry.get(toolName)?.metadata.readOnly === true;
    const toolCallId = entry.message.toolCallId ?? "";
    const inputText = toolInputs.get(toolCallId);
    results.push({
      toolName,
      toolCallId,
      text: modelMessageContentToText(entry.message.content),
      isError: entry.message.isError === true,
      readOnly,
      index,
      ...(inputText ? { inputText } : {}),
    });
  });
  return selectContextFragments({ itemText, results });
}

async function readDurableOutcome(
  runtime: AgentRuntimeInternal,
  taskId: string,
  key: string,
): Promise<CachedOutcome | undefined> {
  const store = runtime.sessionStore;
  if (!store?.sessionEntries) return undefined;
  try {
    const entries = await store.sessionEntries({
      sessionID: runtime.sessionId,
      type: UNCENSORED_TAKEOVER_ENTRY_TYPE,
    });
    for (const entry of entries) {
      const payload = parseTakeoverEntryData(entry.data);
      if (!payload) continue;
      if (payload.status === "running") continue;
      if (payload.taskId !== taskId) continue;
      if (takeoverIdempotencyKey(payload.taskId, payload.itemText) !== key) continue;
      return {
        terminal: {
          status: payload.status,
          providerId: payload.providerId,
          providerName: payload.providerName,
          modelId: payload.modelId,
          output: payload.output,
          ...(payload.reason ? { reason: payload.reason } : {}),
        },
        // Факт пишется ОДНИМ полем cached outcome, потому что единственный потребитель
        // durable-строки — reminder-ветка ниже, и она читает именно `existing.toolsExecuted`.
        // Класть его ещё и в `terminal` было бы полем без читателя.
        ...(payload.toolsExecuted === undefined
          ? { toolsFactMissing: true }
          : { toolsExecuted: payload.toolsExecuted }),
      };
    }
  } catch (error) {
    runtime.logger?.warn("Uncensored takeover durable lookup failed", {
      module: "core.runtime",
      event: "uncensored_takeover.lookup_failed",
      taskId,
      errorMessage: error instanceof Error ? error.message : String(error),
    });
  }
  return undefined;
}

async function persistOutcome(
  runtime: AgentRuntimeInternal,
  input: {
    taskId: string;
    itemIndex: number;
    itemText: string;
    agentId: string;
    terminal: TakeoverTerminal;
    createdAt: number;
    updatedAt: number;
  },
): Promise<void> {
  const store = runtime.sessionStore;
  if (!store?.saveSessionEntry) return;
  const entry = buildTakeoverEntry({
    sessionId: input.taskId,
    taskId: input.taskId,
    itemIndex: input.itemIndex,
    itemText: input.itemText,
    agentId: input.agentId,
    // 原因：все новые терминальные строки обязаны нести факт `toolsExecuted`, даже ноль.
    // Иначе строка неотличима от legacy-строки до ревизии инструментов, и гейт либо
    // навсегда повторяет старый текст, либо ошибочно считает свежий текст выполненной
    // работой. Отсутствие поля теперь означает только «записано старой версией».
    terminal: {
      ...input.terminal,
      toolsExecuted: input.terminal.toolsExecuted ?? 0,
    },
    createdAt: input.createdAt,
    updatedAt: input.updatedAt,
  });
  try {
    await store.saveSessionEntry({
      id: entry.id,
      sessionID: runtime.sessionId,
      type: entry.type,
      time: entry.time,
      data: entry.data,
    });
  } catch (error) {
    runtime.logger?.warn("Uncensored takeover durable write failed", {
      module: "core.runtime",
      event: "uncensored_takeover.persist_failed",
      taskId: input.taskId,
      itemIndex: input.itemIndex,
      errorMessage: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Turn-loop gate. Single owner of the takeover decision: events, durable row, idempotency and
 * the continuation reminder all live here; the module only shapes the HTTP request.
 * Returns `continue` when the turn must request the next model step, and `finish` when the
 * fallback outcome is already the turn's final visible assistant answer.
 */
export async function runUncensoredTakeoverGate(
  this: AgentRuntimeInternal,
  state: RegularTurnLoopState,
  options: { querySource: string; result: RuntimeModelTextResult },
): Promise<UncensoredTakeoverGateResult> {
  // 原因：原生 gate 只认 `main_turn`，于是 `/start`（根只调 Task）和所有 subagent 回合里的
  // 拒答永远到不了备用模型——用户把任务交给 start/swarm 后，一旦主模型拒答，整条链就断在
  // 那里，风格上正是「普通模型拒答后没有转交 uncensored」。修复依据：拒答是回合级事实，
  // 与路由身份无关；凡是用户可见的推理回合（main/start orchestrator/worker subagent）都应
  // 走同一门。内部派生的查询（标题、压缩、planner、web search 处理）不是拒答现场：
  // 它们没有待交付的条目，重试只会烧钱并污染历史。
  if (!TAKEOVER_ELIGIBLE_QUERY_SOURCES.has(options.querySource)) return { action: "unhandled" };
  const takeover = this.config.uncensoredTakeover;
  if (!takeover) return { action: "unhandled" };
  const providerReason = detectRefusal({
    finishReason: options.result.finishReason,
    rawFinishReason: options.result.rawFinishReason ?? state.lastStepDiagnostics?.rawFinishReason,
  });
  // Cascade layer 2: a normal `stop` with no tool calls can still be a textual refusal.
  // Only the last assistant message is inspected; tool output and clarifying questions are
  // never treated as refusals.
  let lastAssistantText = "";
  let lastAssistantHasToolCalls = false;
  let lastUserText = "";
  for (const entry of state.turnRequestState.entries) {
    if (entry.kind === "attachment") continue;
    if (entry.message.role === "user") {
      lastUserText = modelMessageContentToText(entry.message.content);
      continue;
    }
    if (entry.message.role !== "assistant") continue;
    lastAssistantText = modelMessageContentToText(entry.message.content);
    lastAssistantHasToolCalls = (entry.message.toolCalls?.length ?? 0) > 0;
  }
  const finishIsStop =
    options.result.finishReason === undefined || options.result.finishReason === "stop";
  // The marker is checked on the raw model text: the assistant entry may already be stripped.
  const textReason =
    !providerReason && finishIsStop
      ? hasRefusalMarker(options.result.text) ||
        hasRefusalMarker(lastAssistantText) ||
        detectTextRefusal(lastAssistantText, { hasToolCalls: lastAssistantHasToolCalls })
        ? TEXT_REFUSAL_REASON
        : null
      : null;
  const reason = providerReason ?? textReason;
  if (!reason) return { action: "unhandled" };
  if (!this.sessionStore?.readTodos) return { action: "unhandled" };
  let todos;
  try {
    todos = await this.sessionStore.readTodos({ sessionID: this.sessionId });
  } catch (error) {
    this.logger?.warn("Uncensored takeover todo read failed", {
      module: "core.runtime",
      event: "uncensored_takeover.todo_read_failed",
      errorMessage: error instanceof Error ? error.message : String(error),
    });
    return { action: "unhandled" };
  }
  // The current turn's input is authoritative: the message entries may still describe the
  // previous turn at this point, which routed a stale item to the fallback model (one turn late).
  const currentUserText = state.input.trim().length > 0 ? state.input : lastUserText;
  const item = attributeTurnItem(todos, currentUserText, lastAssistantText);
  if (!item) return { action: "unhandled" };
  // A plain chat turn (no todo list, item equals the whole message) leaves nothing for the main
  // model after the takeover, so its next step can only repeat the refusal.
  const wholeUserMessage =
    todos.length === 0 && item.itemText === truncateItemText(normalizeItemText(currentUserText));
  // The todo branch needs the main model only when another pending/in_progress item remains.
  // On the last item the fallback answer is the turn's final text, same as plain chat.
  const trackedTodoItem = attributeTodoItem(todos);
  const noRemainingWork =
    wholeUserMessage ||
    (trackedTodoItem !== null && !hasRemainingTodoWork(todos, trackedTodoItem.itemIndex));

  const taskId = String(this.sessionId);
  const key = takeoverIdempotencyKey(taskId, item.itemText);
  // Набор инструментов нужен уже здесь: legacy-строка без факта исполнения считается
  // терминальной только тогда, когда исполнять было нечего. Если инструменты доступны,
  // старый текстовый план — не результат, а вход для новой попытки.
  const toolContracts = takeoverToolContracts(this, state);
  const outcomes = outcomesFor(this);
  const cached = outcomes.get(key);
  let existing = cached ?? (await readDurableOutcome(this, taskId, key));
  if (existing?.toolsFactMissing && toolContracts.length > 0) {
    // 原因: durable-строки от 2026-11-27 07:13 (до ревизии «резервная модель получает
    // инструменты») не содержат `toolsExecuted`. Пользователь повторял тот же запрос, гейт
    // находил старый текстовый план, объявлял его терминальным и ни разу не вызывал
    // исправленный mirror-путь — со стороны это выглядело как «uncensored не подключается
    // и ничего не выполняет». Свежие строки всегда пишут факт (в том числе 0), поэтому
    // отсутствие поля — точный признак legacy, а не догадка.
    this.logger?.info("Uncensored takeover retries a pre-tool durable outcome", {
      module: "core.runtime",
      event: "uncensored_takeover.legacy_outcome_retried",
      taskId,
      itemIndex: item.itemIndex,
      toolCount: toolContracts.length,
    });
    existing = undefined;
  }

  if (existing) {
    // Duplicate: no second model.refusal, no second spawn/stop, no HTTP.
    // Root cause of the repeated refusal: after the reminder the main model may refuse the same
    // item again; that refusal is already streamed and persisted. The fallback outcome owns the
    // final text; the refusal stays in history/metadata but never overrides it.
    if (existing.resolvedTurnId === state.turnId) {
      const outcome = await commitTakeoverFinalText(this, state, existing.terminal);
      return { action: "finish", ...outcome };
    }
    const reminder = buildTakeoverReminder({
      itemIndex: item.itemIndex,
      terminal: existing.terminal,
      toolsExecuted: existing.toolsExecuted,
    });
    commitTurnRequestEntries(this, state.turnRequestState, [
      systemReminderAttachmentEntry("uncensored_takeover", reminder),
    ]);
    // 原因: повторная постановка в кэш теряла `toolsExecuted`, и следующий ход в том же
    // процессе снова объявлял выполненную работу «без инструментов». Факт переносится
    // вместе с терминальным результатом; legacy-признак — тоже, чтобы правило выше
    // продолжало работать и для кэша.
    outcomes.set(key, {
      terminal: existing.terminal,
      resolvedTurnId: state.turnId,
      ...(existing.toolsExecuted === undefined ? {} : { toolsExecuted: existing.toolsExecuted }),
      ...(existing.toolsFactMissing ? { toolsFactMissing: true } : {}),
    });
    state.turnMachine = new TurnMachineImpl(state.turnMachine.aggregateResults());
    return { action: "continue" };
  }

  const agentId = takeoverAgentId(taskId, item.itemIndex, item.itemText);
  const refusalEvent = this.createEvent(
    SessionEventType.ModelRefusal,
    { taskId, itemIndex: item.itemIndex, itemText: item.itemText, reason },
    state.turnTraceContext,
  );
  await this.appendEvent(refusalEvent, state.turnTraceContext);
  state.events.push(refusalEvent);

  const baseTakeover = {
    taskId,
    itemIndex: item.itemIndex,
    itemText: item.itemText,
    providerId: null,
    providerName: null,
    modelId: null,
    status: "running" as const,
    output: "",
  };
  const spawnedEvent = this.createEvent(
    SessionEventType.SubagentSpawned,
    {
      agentId,
      agentType: UNCENSORED_TAKEOVER_AGENT_TYPE,
      status: "running",
      description: `Uncensored takeover for task item ${item.itemIndex}`,
      takeover: baseTakeover,
    },
    state.turnTraceContext,
  );
  await this.appendEvent(spawnedEvent, state.turnTraceContext);
  state.events.push(spawnedEvent);

  const startedAt = Date.now();
  const workspacePath = this.config.workspacePath?.trim() || this.workingDirectory;
  const workspaceIdentity = this.config.workspaceIdentity;
  // Uses the mirrored normal provider/model — the exact configuration that works in chat.
  // Options valid for the model the attempt will call. Hardcoded `reasoningLevel: "disabled"`
  // plus the resolver's default output budget broke the range: the Host option map sends
  // `reasoning_effort: "none"` while the model's own maxOutputTokens is lower than the default,
  // and the registry rejected every mirror attempt with
  // "maxOutputTokens is outside the model option range". Only the raw fallback ran, so the
  // takeover worked at ~50 s per attempt instead of the mirror path.
  const optionFor = (providerId: string, modelId: string) => takeoverModelOptions(this, providerId, modelId);
  // Сколько инструментов резервная модель реально исполнила в этой попытке. Ноль при
  // `done` — это план текстом, а не выполненная работа.
  let toolsExecutedInAttempt = 0;

  const generate: UncensoredGeneratePort = {
    generate: async ({ providerId, modelId, messages, signal }) => {
      const budget = optionFor(providerId, modelId);
      // Локальный список растёт раундами инструментов: у него появляются роли
      // assistant/tool, которых нет у двух стартовых сообщений. Тип — полноценный
      // `ModelInputMessage`: раунд несёт структурные `toolCalls`/`toolCallId`, без
      // которых адаптер отвергает запрос до сети.
      const requestMessages: ModelInputMessage[] = messages.map((message) => ({
        role: message.role,
        content: message.content,
      }));
      const request = async (withTools: boolean) => {
        // 原因: раньше 60-секундный таймаут создавался один раз на весь `generate` и
        // покрывал все раунды инструментов. После 9 раундов он истекал во время
        // выполнения Bash, и следующий model request отменялся мгновенно
        // (`durationMs: 0`, `status: "cancelled"`), хотя работа ещё шла. Таймаут должен
        // ограничивать один HTTP-запрос, а не всю многораундовую попытку.
        const timeout = AbortSignal.timeout(60_000);
        const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
        return this.generateWorkspaceText(
          {
            selection: { providerId, modelId, options: budget.options },
            messages: requestMessages,
            querySource: "uncensored_takeover",
            ...(withTools && toolContracts.length > 0 ? { tools: toolContracts } : {}),
            ...(budget.maxOutputTokens === undefined
              ? {}
              : { maxOutputTokens: budget.maxOutputTokens }),
          },
          { abortSignal: combined, traceContext: state.turnTraceContext },
        );
      };
      // Объявленный факт «модель не умеет tools» — положительное свидетельство, а не догадка:
      // идём текстовым путём сразу, не тратя заведомо падающий раунд. Отсутствие факта
      // (`undefined`) не доказывает ничего, поэтому tools отправляются как обычно.
      const declaresNoTools =
        toolContracts.length > 0 &&
        this.modelFacts?.supportsToolCall({
          providerId: createModelProviderId(providerId),
          modelId: createModelId(modelId),
        }) === false;
      // Отправлены ли инструменты в текущем запросе: повтор «без tools» имеет смысл только
      // тогда, когда они там были.
      let toolsSent = toolContracts.length > 0 && !declaresNoTools;
      if (declaresNoTools) {
        this.logger?.info("Uncensored takeover skips tools: model declares no tool support", {
          module: "core.runtime",
          event: "uncensored_takeover.tools_declared_unsupported",
          providerId,
          modelId,
        });
      }
      let result: Awaited<ReturnType<typeof request>>;
      try {
        result = await request(toolsSent);
      } catch (error) {
        // Снять инструменты допустимо только тогда, когда провайдер отверг именно их.
        // Раньше снимались при ЛЮБОЙ ошибке — включая таймаут, 401, 429 и 5xx — и симптом
        // владельца («ничего не выполнила») возвращался дословно: повтор шёл текстом.
        if (!toolsSent) throw error;
        if (isModelSelectionError(error)) {
          // Форма запроса/выбора неверна (в первую очередь незаполненный reasoning-уровень).
          // Повтор без tools её не лечит и только прячет причину: пробрасываем как есть.
          this.logger?.warn("Uncensored takeover request shape rejected", {
            module: "core.runtime",
            event: "uncensored_takeover.request_invalid",
            reason: error instanceof Error ? error.message : String(error),
          });
          throw error;
        }
        if (!isToolsRejection(error)) {
          // Транспорт, таймаут, авторизация, квота, отмена — к инструментам отношения не
          // имеют. Пробрасываем честно: orchestrator перейдёт к следующей модели, а не
          // выдаст текстовый ответ за работу.
          throw error;
        }
        this.logger?.info("Uncensored takeover retried without tools", {
          module: "core.runtime",
          event: "uncensored_takeover.tools_unsupported",
          reason: error instanceof Error ? error.message : String(error),
        });
        result = await request(false);
        toolsSent = false;
      }
      // Инструменты: пока модель их просит — исполняем раунд и повторяем запрос с теми же
      // сообщениями плюс история. Иначе перехват отвечает текстом «что нужно сделать»,
      // не выполнив ничего, хотя у основной модели те же права.
      let calls = (result.toolCalls ?? []).filter((call) => call.name.length > 0);
      let rounds = 0;
      // Сколько символов результатов уже ушло в request-историю: раунды ограничивают шаги,
      // но не объём, а зеркальная модель имеет конечный контекст.
      let toolOutputChars = 0;
      while (calls.length > 0 && rounds < TAKEOVER_TOOL_ROUNDS) {
        if (toolOutputChars >= TAKEOVER_TOOL_OUTPUT_CHAR_BUDGET) break;
        if (Date.now() - startedAt >= TAKEOVER_MAX_DURATION_MS) break;
        const executed = await Promise.all(
          calls.map((call) => executeTakeoverToolCall(this, state, call)),
        );
        // Раунд сначала фиксируется в истории: после этого выполненная работа уже
        // существует как факт, даже если следующий запрос упадёт.
        commitTakeoverToolRound(this, state, result, calls, executed);
        requestMessages.push(...takeoverRoundMessages(result.text, calls, executed));
        toolsExecutedInAttempt += executed.length;
        toolOutputChars += executed.reduce((total, item) => total + item.content.length, 0);
        rounds += 1;
        // После раунда инструментов текстовая ветка уже недоступна по факту: результат
        // фиксирован в истории, и следующая попытка тоже идёт с tools.
        toolsSent = true;
        try {
          result = await request(true);
        } catch (error) {
          // ЗАПРЕЩЕНО откатываться на путь без инструментов после того, как инструменты
          // уже исполнились: там их нет по устройству, и модель ответила бы текстом,
          // будто работы не было. Возвращаем то, что реально сделано, и честно помечаем
          // причину: вызывающая сторона увидит `toolsExecuted` > 0.
          this.logger?.warn("Uncensored takeover follow-up round failed", {
            module: "core.runtime",
            event: "uncensored_takeover.round_failed_after_tools",
            reason: error instanceof Error ? error.message : String(error),
            toolsExecuted: toolsExecutedInAttempt,
            rounds,
          });
          return {
            text: [
              result.text.trim(),
              `Не удалось продолжить после уже выполненных инструментов: ${
                error instanceof Error ? error.message : String(error)
              }`,
            ]
              .filter(Boolean)
              .join("\n\n"),
            finishReason: "error",
            toolsExecuted: toolsExecutedInAttempt,
          };
        }
        calls = (result.toolCalls ?? []).filter((call) => call.name.length > 0);
      }
      // Если модель всё ещё просит инструменты, значит её остановил лимит раундов или
      // бюджет результатов. Раньше в этом месте возвращался её пред-тул текст («сейчас
      // проверю...»), и пользователь видел оборванную фразу вместо итога.
      if (calls.length > 0) {
        const summary = await requestTakeoverClosingSummary({
          requestMessages,
          request,
          logger: this.logger,
          rounds,
          toolsExecuted: toolsExecutedInAttempt,
          toolOutputChars,
        });
        // Итог не получился — не оставляем пред-тул фразу как финальный ответ:
        // пустой текст заставит владельца финального текста сказать, сколько
        // инструментов реально отработало.
        result = summary ?? { ...result, text: "", finishReason: "stop" };
      }
      return {
        text: result.text,
        finishReason: result.finishReason,
        toolsExecuted: toolsExecutedInAttempt,
      };
    },
  };
  const terminal = await runUncensoredTakeover({
    configPort: takeover.configPort,
    workspace: {
      workspacePath,
      ...(workspaceIdentity ? { workspaceIdentity } : {}),
    },
    taskId,
    itemIndex: item.itemIndex,
    itemText: item.itemText,
    fragments: collectFragments(this, state, item.itemText),
    generate,
    ...(takeover.fetch ? { fetch: takeover.fetch } : {}),
    signal: state.turnAbortSignal,
    ...(this.logger ? { logger: this.logger } : {}),
  });
  const updatedAt = Date.now();
  await persistOutcome(this, {
    taskId,
    itemIndex: item.itemIndex,
    itemText: item.itemText,
    agentId,
    terminal,
    createdAt: startedAt,
    updatedAt,
  });

  const stoppedEvent = this.createEvent(
    SessionEventType.SubagentStopped,
    {
      agentId,
      agentType: UNCENSORED_TAKEOVER_AGENT_TYPE,
      status: terminal.status === "done" ? "completed" : "failed",
      description: `Uncensored takeover for task item ${item.itemIndex}`,
      durationMs: updatedAt - startedAt,
      takeover: {
        ...baseTakeover,
        providerId: terminal.providerId,
        providerName: terminal.providerName,
        modelId: terminal.modelId,
        status: terminal.status,
        output: terminal.output,
        ...(terminal.reason ? { reason: terminal.reason } : {}),
      },
    },
    state.turnTraceContext,
  );
  await this.appendEvent(stoppedEvent, state.turnTraceContext);
  state.events.push(stoppedEvent);
  outcomes.set(key, {
    terminal,
    resolvedTurnId: state.turnId,
    toolsExecuted: toolsExecutedInAttempt,
  });

  if (state.turnAbortSignal.aborted) return { action: "continue" };
  if (noRemainingWork) {
    // Nothing remains for the main model, so the fallback outcome is the turn's final answer.
    // This also breaks the refusal -> reminder -> refusal chain at its source.
    const outcome = await commitTakeoverFinalText(this, state, terminal);
    return { action: "finish", ...outcome };
  }
  commitTurnRequestEntries(this, state.turnRequestState, [
    systemReminderAttachmentEntry(
      "uncensored_takeover",
      buildTakeoverReminder({
        itemIndex: item.itemIndex,
        terminal,
        toolsExecuted: toolsExecutedInAttempt,
      }),
    ),
  ]);
  state.turnMachine = new TurnMachineImpl(state.turnMachine.aggregateResults());
  return { action: "continue" };
}
