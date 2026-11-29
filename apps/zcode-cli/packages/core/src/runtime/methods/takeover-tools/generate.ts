import type { ModelInputMessage, ModelToolContract } from "@zcode/contracts";
import { createModelId, createModelProviderId } from "@zcode/contracts";
import type { MessageId } from "../../deps.js";
import type { AgentRuntimeInternal } from "../../internal.js";
import type {
  AttributedTakeoverItem,
  UncensoredGeneratePort,
} from "../../uncensored-takeover/index.js";
import { isModelSelectionError, isToolsRejection } from "../../uncensored-takeover/index.js";
import { decideTakeoverLoop, verifyTakeoverCompletion } from "./completion.js";
import {
  commitTakeoverToolRound,
  executeTakeoverToolRound,
  hasTakeoverCompleteMarker,
  requestTakeoverClosingSummary,
  takeoverBudget,
  takeoverRoundMessages,
} from "./tools.js";
import type { RegularTurnLoopState } from "../turn-loop-state.js";

export type TakeoverModelBudget = {
  options: { reasoningLevel?: string; maxOutputTokens?: number };
  maxOutputTokens?: number;
};

export interface TakeoverGenerateInput {
  runtime: AgentRuntimeInternal;
  state: RegularTurnLoopState;
  item: AttributedTakeoverItem;
  assistantMessageId: MessageId;
  startedAt: number;
  toolContracts: ModelToolContract[];
  optionFor: (providerId: string, modelId: string) => TakeoverModelBudget;
  /** Счётчик переживает `generate`: по нему строится напоминание владельцу хода. */
  stats: { toolsExecuted: number };
}

/**
 * Адаптер одного deep-прогона: раунды инструментов, аудит завершения и продолжения.
 * Вынесен из гейта, чтобы оркестрация хода и цикл модели не разрастались в один файл.
 */
export function createTakeoverGenerate(input: TakeoverGenerateInput): UncensoredGeneratePort {
  const { runtime, state, item, assistantMessageId, startedAt, toolContracts, optionFor, stats } =
    input;
  return {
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
        return runtime.generateWorkspaceText(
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
      // Независимый аудит завершения: та же резервная модель, но отдельный запрос без
      // истории инструментов и без tools. Маркер в тексте работника не доказательство.
      const verifyCompletion = (reportText: string) => {
        const timeout = AbortSignal.timeout(60_000);
        const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
        return verifyTakeoverCompletion({
          itemText: item.itemText,
          reportText,
          request: async (auditMessages) => {
            const verdict = await runtime.generateWorkspaceText(
              {
                selection: { providerId, modelId, options: budget.options },
                messages: auditMessages,
                querySource: "uncensored_takeover_verifier",
                ...(budget.maxOutputTokens === undefined
                  ? {}
                  : { maxOutputTokens: budget.maxOutputTokens }),
              },
              { abortSignal: combined, traceContext: state.turnTraceContext },
            );
            return verdict.text;
          },
        });
      };
      // Объявленный факт «модель не умеет tools» — положительное свидетельство, а не догадка:
      // идём текстовым путём сразу, не тратя заведомо падающий раунд. Отсутствие факта
      // (`undefined`) не доказывает ничего, поэтому tools отправляются как обычно.
      const declaresNoTools =
        toolContracts.length > 0 &&
        runtime.modelFacts?.supportsToolCall({
          providerId: createModelProviderId(providerId),
          modelId: createModelId(modelId),
        }) === false;
      // Отправлены ли инструменты в текущем запросе: повтор «без tools» имеет смысл только
      // тогда, когда они там были.
      let toolsSent = toolContracts.length > 0 && !declaresNoTools;
      if (declaresNoTools) {
        runtime.logger?.info("Uncensored takeover skips tools: model declares no tool support", {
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
          runtime.logger?.warn("Uncensored takeover request shape rejected", {
            module: "core.runtime",
            event: "uncensored_takeover.request_invalid",
            reason: error instanceof Error ? error.message : String(error),
          });
          throw error;
        }
        if (!isToolsRejection(error)) {
          throw error;
        }
        runtime.logger?.info("Uncensored takeover retried without tools", {
          module: "core.runtime",
          event: "uncensored_takeover.tools_unsupported",
          reason: error instanceof Error ? error.message : String(error),
        });
        result = await request(false);
        toolsSent = false;
      }
      const limits = takeoverBudget(item.itemText);
      let calls = (result.toolCalls ?? []).filter((call) => call.name.length > 0);
      let rounds = 0;
      let toolOutputChars = 0;
      let continuationCount = 0;
      // Прогресс = выполненные раунды + инструменты. Если модель пишет отчёт, но не
      // делает новых шагов, три таких продолжения подряд — это тупик, а не работа.
      let lastProgress = -1;
      let stalledContinuations = 0;
      for (;;) {
        while (calls.length > 0 && rounds < limits.rounds) {
          if (toolOutputChars >= limits.outputChars) break;
          if (Date.now() - startedAt >= limits.durationMs) break;
          const executed = await executeTakeoverToolRound(runtime, state, assistantMessageId, calls);
          commitTakeoverToolRound(runtime, state, result, calls, executed);
          requestMessages.push(...takeoverRoundMessages(result.text, calls, executed));
          stats.toolsExecuted += executed.length;
          toolOutputChars += executed.reduce((total, item) => total + item.content.length, 0);
          rounds += 1;
          toolsSent = true;
          try {
            result = await request(true);
          } catch (error) {
            // После выполненной работы нельзя откатываться на путь без tools.
            runtime.logger?.warn("Uncensored takeover follow-up round failed", {
              module: "core.runtime",
              event: "uncensored_takeover.round_failed_after_tools",
              reason: error instanceof Error ? error.message : String(error),
              toolsExecuted: stats.toolsExecuted,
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
              toolsExecuted: stats.toolsExecuted,
            };
          }
          calls = (result.toolCalls ?? []).filter((call) => call.name.length > 0);
        }
        const progress = rounds + stats.toolsExecuted;
        const stalled = progress === lastProgress;
        lastProgress = progress;
        stalledContinuations = stalled ? stalledContinuations + 1 : 0;
        const withinBudget =
          Date.now() - startedAt < limits.durationMs && toolOutputChars < limits.outputChars;
        const deep = limits.rounds === Number.POSITIVE_INFINITY;

        if (calls.length === 0) {
          const decision = await decideTakeoverLoop({
            text: result.text,
            deep,
            withinBudget,
            stalledContinuations,
            verify: verifyCompletion,
          });
          if (decision.verification) {
            const verified = decision.verification.complete;
            runtime.logger?.info(
              verified
                ? "Uncensored takeover completion verified"
                : "Uncensored takeover completion rejected",
              {
                module: "core.runtime",
                event: verified
                  ? "uncensored_takeover.completion_verified"
                  : "uncensored_takeover.completion_rejected",
                missing: decision.verification.missing.length,
                continuations: continuationCount,
                rounds,
                toolsExecuted: stats.toolsExecuted,
              },
            );
          } else if (deep && hasTakeoverCompleteMarker(result.text)) {
            runtime.logger?.warn("Uncensored takeover verifier failed", {
              module: "core.runtime",
              event: "uncensored_takeover.verifier_failed",
              continuations: continuationCount,
              rounds,
              toolsExecuted: stats.toolsExecuted,
            });
          }
          if (decision.action === "continue") {
            continuationCount += 1;
            requestMessages.push({ role: "user", content: decision.text });
            result = await request(true);
            calls = (result.toolCalls ?? []).filter((call) => call.name.length > 0);
            continue;
          }
          if (decision.action === "finish") result = { ...result, text: decision.text };
        }
        if (calls.length > 0) {
          const summary = await requestTakeoverClosingSummary({
            requestMessages,
            request,
            logger: runtime.logger,
            rounds,
            toolsExecuted: stats.toolsExecuted,
            toolOutputChars,
          });
          result = summary ?? { ...result, text: "", finishReason: "stop" };
        }
        break;
      }
      return {
        text: result.text,
        finishReason: result.finishReason,
        toolsExecuted: stats.toolsExecuted,
      };
    },
  };
}
