/**
 * Root swarm planner gate.
 *
 * 原因：`auto` intent 曾和 явный `swarm` 一样 запускал второй root planner, поэтому
 * сложная задача могла планироваться дважды (planner, затем Start/Orchestrator).
 * 修复依据：runtime planner остаётся только у явного `swarm` на root turn; `auto`
 * продолжает обычный model turn и маршрутизируется через Root → Start → Orchestrator.
 * Потомок с унаследованным `internalSwarmRootRunId` никогда не открывает новый planner.
 *
 * `/start` больше не считается конкурирующей explicit-route: Core превращает его в
 * тот же явный swarm и передаёт planner исходную задачу с ролью-шлюзом `start`.
 * Иначе развёрнутый prompt «root вызывает Task(start)» и planner, забирающий у root
 * инструменты, взаимно отменяли друг друга.
 */
interface RootSwarmPlannerGateInput {
  ownsRootRunBudget: boolean;
  orchestrationMode?: "auto" | "swarm";
  internalSwarmRootRunId?: string;
  /** 本回合的原文 — explicit-route с собственной ролью (`/review`, `/evolve`, `/evaluate`). */
  explicitRoutingCommand?: boolean;
}

export function shouldRunRootSwarmPlanner(input: RootSwarmPlannerGateInput): boolean {
  return (
    input.ownsRootRunBudget &&
    input.orchestrationMode === "swarm" &&
    !input.internalSwarmRootRunId &&
    // `/start` разворачивается в тот же swarm-entry (см. getSwarmStartEntry), поэтому
    // здесь остаются только команды с собственной ролью, которым planner не нужен.
    !input.explicitRoutingCommand
  );
}

/**
 * 显式路由命令：用户点名把活交给某个角色。只看命令原文（`displayInput`），不看展开后的
 * 提示词——展开文本里同样会出现 `/start` 字样，用它判定会把普通消息误当命令。
 * `/start` сюда не входит: его планирует явный Swarm planner; `/init` — обычная задача,
 * `/workflow` 的工具面由动态工作流闸门自己管.
 */
const EXPLICIT_ROUTING_COMMAND_PATTERN = /^\/(?:review|evolve|evaluate)(?:\s|$)/iu;

export function isExplicitRoutingCommandInput(input: string | undefined): boolean {
  if (typeof input !== "string") return false;
  return EXPLICIT_ROUTING_COMMAND_PATTERN.test(input.trim());
}

/**
 * `/start` — второй вход в тот же явный Swarm. Разбор живёт здесь, рядом с gate:
 * развёрнутый CLI-промпт «root вызывает Task(start)» planner не получает, иначе
 * planner и explicit-route снова отменяли бы друг друга.
 */
export interface SwarmStartEntry {
  role: "start";
  /** Исходная задача без служебного префикса `/start`. */
  task: string;
}

export const DEFAULT_SWARM_START_TASK = "Handle the user's actionable workspace request.";

const START_COMMAND_PATTERN = /^\/start(?:\s+([\s\S]*))?$/iu;

/** Возвращает задачу для `/start` или undefined для обычного ввода/`/starting`. */
export function getSwarmStartEntry(displayInput: string | undefined): SwarmStartEntry | undefined {
  if (typeof displayInput !== "string") return undefined;
  const match = START_COMMAND_PATTERN.exec(displayInput.trim());
  if (!match) return undefined;
  const task = (match[1] ?? "").trim();
  return {
    role: "start",
    task: task || DEFAULT_SWARM_START_TASK,
  };
}
