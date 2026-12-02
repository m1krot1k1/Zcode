import { describe, expect, it } from "vitest";
import {
  DEFAULT_SWARM_START_TASK,
  getSwarmStartEntry,
  isExplicitRoutingCommandInput,
  shouldRunRootSwarmPlanner,
} from "../src/runtime/helpers/swarm-planner-gate.js";
import { buildSwarmPlannerPrompt } from "../src/runtime/methods/turn-swarm-plan.js";
import { resolveSwarmFallbackRole } from "../src/runtime/methods/turn-swarm-types.js";

describe("root swarm planner gate", () => {
  it("does not run the planner for auto mode", () => {
    expect(
      shouldRunRootSwarmPlanner({
        ownsRootRunBudget: true,
        orchestrationMode: "auto",
      }),
    ).toBe(false);
  });

  it("does not run the planner without an orchestration intent", () => {
    expect(shouldRunRootSwarmPlanner({ ownsRootRunBudget: true })).toBe(false);
  });

  it("runs the planner for an explicit swarm root turn", () => {
    expect(
      shouldRunRootSwarmPlanner({
        ownsRootRunBudget: true,
        orchestrationMode: "swarm",
      }),
    ).toBe(true);
  });

  it("does not reopen the planner for a descendant with inherited swarm root run", () => {
    expect(
      shouldRunRootSwarmPlanner({
        ownsRootRunBudget: true,
        orchestrationMode: "swarm",
        internalSwarmRootRunId: "root-run-1",
      }),
    ).toBe(false);
  });

  it("does not run the planner when the turn does not own the root run budget", () => {
    expect(
      shouldRunRootSwarmPlanner({
        ownsRootRunBudget: false,
        orchestrationMode: "swarm",
      }),
    ).toBe(false);
  });

  // 回归：`/start` больше не конкурирующая explicit-route. Core превращает его в
  // swarm-entry, поэтому planner должен открываться, а задача — приходить без префикса.
  it("runs the planner for an explicit swarm turn started by /start", () => {
    expect(
      shouldRunRootSwarmPlanner({
        ownsRootRunBudget: true,
        orchestrationMode: "swarm",
        explicitRoutingCommand: isExplicitRoutingCommandInput("/start fix the build"),
      }),
    ).toBe(true);
  });

  it("still runs the planner for an explicit swarm turn with free-form input", () => {
    expect(
      shouldRunRootSwarmPlanner({
        ownsRootRunBudget: true,
        orchestrationMode: "swarm",
        explicitRoutingCommand: false,
      }),
    ).toBe(true);
  });
});

describe("explicit routing command detection", () => {
  it.each(["review", "evolve", "evaluate"])("recognises /%s", (name) => {
    expect(isExplicitRoutingCommandInput(`/${name} do the thing`)).toBe(true);
    expect(isExplicitRoutingCommandInput(`/${name}`)).toBe(true);
    expect(isExplicitRoutingCommandInput(`  /${name.toUpperCase()} do the thing  `)).toBe(true);
  });

  // `/start` — swarm-entry, а не отдельная роль: planner получает исходную задачу.
  it("does not treat /start as a competing explicit route", () => {
    expect(isExplicitRoutingCommandInput("/start do the thing")).toBe(false);
    expect(isExplicitRoutingCommandInput("/start")).toBe(false);
  });

  // `/init` 是一次普通写入任务，`/workflow` 的工具面由动态工作流闸门管；两者都不该关掉 swarm。
  it.each(["init", "workflow", "compact", "help"])("ignores /%s", (name) => {
    expect(isExplicitRoutingCommandInput(`/${name} do the thing`)).toBe(false);
  });

  it("ignores ordinary prose that merely mentions the command", () => {
    expect(isExplicitRoutingCommandInput("please /start this")).toBe(false);
    expect(isExplicitRoutingCommandInput("run the start profile")).toBe(false);
    expect(isExplicitRoutingCommandInput("/starting point")).toBe(false);
    expect(isExplicitRoutingCommandInput("")).toBe(false);
    expect(isExplicitRoutingCommandInput(undefined)).toBe(false);
  });
});

describe("swarm /start entry", () => {
  it("extracts the original task and drops the command prefix", () => {
    expect(getSwarmStartEntry("/start fix the failing test")).toEqual({
      role: "start",
      task: "fix the failing test",
    });
    expect(getSwarmStartEntry("  /START   build the report  ")).toEqual({
      role: "start",
      task: "build the report",
    });
  });

  it("uses the gateway default for an empty /start", () => {
    expect(getSwarmStartEntry("/start")).toEqual({
      role: "start",
      task: DEFAULT_SWARM_START_TASK,
    });
    expect(getSwarmStartEntry("/start   ")).toEqual({
      role: "start",
      task: DEFAULT_SWARM_START_TASK,
    });
  });

  it("does not capture lookalike text", () => {
    expect(getSwarmStartEntry("/starting point")).toBeUndefined();
    expect(getSwarmStartEntry("please /start this")).toBeUndefined();
    expect(getSwarmStartEntry("run the start profile")).toBeUndefined();
    expect(getSwarmStartEntry(undefined)).toBeUndefined();
  });
});

describe("swarm planner best-practice contract", () => {
  it("adds start-gateway rules only for the /start entry", () => {
    const startPrompt = buildSwarmPlannerPrompt(
      "fix the build",
      [],
      [],
      { freeWorkerSlots: 3 },
      { role: "start" },
    );
    expect(startPrompt).toContain("Entry mode: the user invoked /start");
    expect(startPrompt).toContain("Never create a node whose subagent_type is start");
    expect(startPrompt).toContain("Create one node per independently valuable deliverable");
    expect(startPrompt).toContain("Each node prompt assigns one deliverable");
    expect(startPrompt).toContain("independent verifier node");

    const buttonPrompt = buildSwarmPlannerPrompt("fix the build", [], [], { freeWorkerSlots: 3 });
    expect(buttonPrompt).not.toContain("Entry mode: the user invoked /start");
  });

  it("routes leaf fallback to start for /start and to orchestrator otherwise", () => {
    const base = { rootRunId: "run", rootTurnId: "turn" as never, showPlanningStatus: true };
    expect(resolveSwarmFallbackRole({ ...base, entryRole: "start" })).toBe("start");
    expect(resolveSwarmFallbackRole(base)).toBe("orchestrator");
  });
});
