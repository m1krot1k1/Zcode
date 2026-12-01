import type { ModelProviderId } from "@zcode/contracts";
import { createModelId } from "@zcode/contracts";
import type { RuntimeModelFactsPort } from "./model-facts.js";

/**
 * Универсальная лестница retry после отказа основной модели.
 *
 * Проблема хардкода `deepseek-v4.1-flash -> deepseek-v4-pro`: он лечил один симптом
 * (flash пост-RLHF отказывает, pro отвечает), но не работал ни для одного другого
 * провайдера. Правило вместо имени: более «сильная» модель того же провайдера —
 * по DECLARED facts реестра, а не по угадыванию в бизнес-коде.
 *
 * Факты читаются ДО создания Model (`modelFacts`, не `modelFactory`): factory
 * валидирует выбор и требует reasoningLevel, которого у вызывающего ещё нет.
 */

/** Уровни, которые не дают рассуждения, не считаются reasoning-capable. */
const NON_REASONING_LEVELS = new Set(["disabled", "none", "off", "minimal"]);

/** Семантическая сила уровня: больше — способнее. Неизвестные имена — нейтральный 0. */
const LEVEL_STRENGTH: Readonly<Record<string, number>> = {
  minimal: 1,
  low: 2,
  medium: 3,
  "medium-high": 4,
  high: 5,
  max: 6,
};

export interface RefusalRetryCandidate {
  modelId: string;
  reasoningLevel?: string;
}

function levelStrength(values: readonly string[] | undefined): number {
  if (!values || values.length === 0) return 0;
  const reasoning = values.filter((value) => !NON_REASONING_LEVELS.has(value.toLowerCase()));
  if (reasoning.length === 0) return 0;
  // values упорядочены от низкого к высокому; сильнейший — последний reasoning-уровень.
  const last = reasoning[reasoning.length - 1]!;
  return LEVEL_STRENGTH[last.toLowerCase()] ?? reasoning.length;
}

/**
 * Полный отсортированный список reasoning-сиблингов того же провайдера: по заявленной
 * силе (max > high > …), при равенстве — в порядке реестра. Порядок реестра как
 * tie-break, а не алфавит: провайдер размещает выше ту модель, которую рекомендует
 * сам (deepseek-v4-pro стоит в personalModelIds раньше beam-free); алфавит приводил
 * к retry на beam-free с его 400 `unsupported_parameter: thinking`.
 * Заявленная сила текущей модели не участвует: flash декларирует `max`, но фактически
 * отказывает на отказо-склонных билетах — заявка реестра не равна фактической
 * устойчивости.
 */
export function rankRefusalRetryCandidates(input: {
  modelFacts: RuntimeModelFactsPort;
  providerId: ModelProviderId;
  currentModelId: string;
  siblingModelIds: readonly string[];
}): RefusalRetryCandidate[] {
  const candidates: (RefusalRetryCandidate & { strength: number; order: number })[] = [];
  for (let order = 0; order < input.siblingModelIds.length; order += 1) {
    const modelId = input.siblingModelIds[order]!;
    if (modelId === input.currentModelId) continue;
    const specs = input.modelFacts.optionSpecs({
      providerId: input.providerId,
      modelId: createModelId(modelId),
    });
    const strength = levelStrength(specs?.reasoningLevel?.values);
    // Retry имеет смысл только на способной модели: слабая вторая попытка на том же
    // классе модели повторит отказ и съест бюджет ответа.
    if (strength <= 0) continue;
    candidates.push({
      modelId,
      reasoningLevel: specs?.reasoningLevel?.values
        ?.filter((value) => !NON_REASONING_LEVELS.has(value.toLowerCase()))
        .at(-1),
      strength,
      order,
    });
  }
  return candidates.sort(
    (left, right) => right.strength - left.strength || left.order - right.order,
  );
}

/** Первый элемент `rankRefusalRetryCandidates` или `null`, когда сиблингов нет. */
export function selectRefusalRetryModel(input: {
  modelFacts: RuntimeModelFactsPort;
  providerId: ModelProviderId;
  currentModelId: string;
  siblingModelIds: readonly string[];
}): RefusalRetryCandidate | null {
  const best = rankRefusalRetryCandidates(input)[0];
  if (!best) return null;
  return {
    modelId: best.modelId,
    ...(best.reasoningLevel ? { reasoningLevel: best.reasoningLevel } : {}),
  };
}
