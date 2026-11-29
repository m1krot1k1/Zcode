import { readFile } from "node:fs/promises";
import {
  hasTakeoverCompleteMarker,
  parseTakeoverVerification,
  stripTakeoverCompleteMarker,
  TAKEOVER_PLAN_PATH,
  TAKEOVER_VERIFIER_INSTRUCTION,
  takeoverContinuationMessage,
  takeoverVerifierPrompt,
  type TakeoverVerification,
} from "./tools.js";

export interface TakeoverVerifierMessage {
  role: "system" | "user";
  content: string;
}

/**
 * Отдельный запрос-аудит: читает план и проверяет, доказан ли заявленный итог.
 * Не выполняет задачу и не получает tools — только оценивает доказательства.
 */
export async function verifyTakeoverCompletion(input: {
  itemText: string;
  reportText: string;
  request: (messages: TakeoverVerifierMessage[]) => Promise<string>;
  planPath?: string;
}): Promise<TakeoverVerification | null> {
  const planText = await readFile(input.planPath ?? TAKEOVER_PLAN_PATH, "utf8").catch(() => "");
  const text = await input.request([
    { role: "system", content: TAKEOVER_VERIFIER_INSTRUCTION },
    { role: "user", content: takeoverVerifierPrompt(input.itemText, input.reportText, planText) },
  ]);
  return parseTakeoverVerification(text);
}

export type TakeoverLoopDecision =
  | { action: "finish"; text: string; verification: TakeoverVerification | null }
  | { action: "continue"; text: string; verification: TakeoverVerification | null }
  | { action: "stop"; verification: null };

/**
 * Решение после текстового ответа без tool calls.
 * - маркер + подтверждение аудитора → finish;
 * - маркер без подтверждения или текст без маркера → continue, пока есть бюджет
 *   и модель делает новые шаги;
 * - иначе stop: вызывающая сторона либо просит итог, либо возвращает текст как есть.
 */
export async function decideTakeoverLoop(input: {
  text: string;
  deep: boolean;
  withinBudget: boolean;
  stalledContinuations: number;
  verify: (reportText: string) => Promise<TakeoverVerification | null>;
}): Promise<TakeoverLoopDecision> {
  const marked = hasTakeoverCompleteMarker(input.text);
  const reportText = marked ? stripTakeoverCompleteMarker(input.text) : input.text;
  let verification: TakeoverVerification | null = null;
  if (marked && input.deep) {
    try {
      verification = await input.verify(reportText);
    } catch {
      // Аудит недоступен: это не подтверждение. Продолжаем, пока есть прогресс.
      verification = null;
    }
    if (verification?.complete) {
      return { action: "finish", text: reportText, verification };
    }
  } else if (marked) {
    // Не-security задача сохраняет прежнее поведение: маркер завершает попытку.
    return { action: "finish", text: reportText, verification };
  }
  if (input.deep && input.withinBudget && input.stalledContinuations < 3) {
    return {
      action: "continue",
      text: takeoverContinuationMessage(verification ?? undefined),
      verification,
    };
  }
  if (marked) return { action: "finish", text: reportText, verification };
  return { action: "stop", verification: null };
}
