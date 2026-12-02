import { AgentErrorCode, isCoreError } from "@zcode/contracts";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_DIRECT_SUBAGENT_MAX_INPUT_TOKENS,
  DEFAULT_DIRECT_SUBAGENT_MAX_WALL_TIME_MS,
  applyDefaultSubagentExecutionBudget,
  toSubagentExecutionBudget,
} from "../src/subagent/runner-admission.js";
import { assertSubagentFinalReport } from "../src/subagent/runner-execution.js";
import { isSubagentLimitError } from "../src/subagent/runner-task-runtime.js";
import { deriveWorkResult } from "../src/subagent/runner-work-result.js";

const details = {
  agentId: "agent-empty",
  agentType: "researcher",
  parentToolCallId: "tool-empty",
};

describe("subagent terminal result contract", () => {
  it("rejects an empty final report with a typed empty-report failure", () => {
    let thrown: unknown;
    try {
      assertSubagentFinalReport(" \n\t ", details);
    } catch (error) {
      thrown = error;
    }
    expect(isCoreError(thrown)).toBe(true);
    if (!isCoreError(thrown)) throw new Error("expected CoreError");
    expect(thrown.context?.code).toBe(AgentErrorCode.SUBAGENT_EMPTY_REPORT);
  });

  it("accepts a non-empty final report", () => {
    expect(() => assertSubagentFinalReport("status=completed\nfiles: none", details)).not.toThrow();
  });

  it("does not mark an empty work result as completed", () => {
    const result = deriveWorkResult({ text: "   ", events: [] });
    expect(result.status).toBe("failed");
    expect(result.unresolved).toContain("no textual summary");
  });

  it("keeps an explicit fallback status for legacy derivations", () => {
    const result = deriveWorkResult({ text: "", events: [], fallbackStatus: "partial" });
    expect(result.status).toBe("partial");
  });

  it("marks a coordinator without a handoff status as partial", () => {
    const result = deriveWorkResult({
      text: "Ветки завершены, подробности в файлах.",
      events: [],
      requireHandoffStatus: true,
    });
    expect(result.status).toBe("partial");
    expect(result.unresolved).toContain("handoff status missing");
  });

  it("keeps a coordinator with an explicit status completed", () => {
    const result = deriveWorkResult({
      text: "status=completed\nfiles: src/a.ts\ntests: pnpm test",
      events: [],
      requireHandoffStatus: true,
    });
    expect(result.status).toBe("completed");
    expect(result.unresolved).not.toContain("handoff status missing");
  });

  it("does not require a handoff status from worker roles", () => {
    const result = deriveWorkResult({
      text: "Реализовано, тесты прогнаны.",
      events: [],
    });
    expect(result.status).toBe("completed");
  });
});

describe("direct subagent execution budget", () => {
  it("maps snake_case tool budget to the runtime contract", () => {
    expect(
      toSubagentExecutionBudget({
        max_turns: 7,
        max_input_tokens: 1234,
        max_wall_time_ms: 5678,
      }),
    ).toEqual({ maxTurns: 7, maxInputTokens: 1234, maxWallTimeMs: 5678 });
  });

  it("applies token and wall-time defaults when the caller omits them", () => {
    expect(applyDefaultSubagentExecutionBudget(undefined)).toEqual({
      maxInputTokens: DEFAULT_DIRECT_SUBAGENT_MAX_INPUT_TOKENS,
      maxWallTimeMs: DEFAULT_DIRECT_SUBAGENT_MAX_WALL_TIME_MS,
    });
  });

  it("keeps explicit limits and does not invent maxTurns", () => {
    expect(
      applyDefaultSubagentExecutionBudget({
        maxTurns: 3,
        maxInputTokens: 100,
        maxWallTimeMs: 200,
      }),
    ).toEqual({ maxTurns: 3, maxInputTokens: 100, maxWallTimeMs: 200 });
  });
});

describe("subagent limit error detection", () => {
  it("detects a direct max-turns result", () => {
    expect(
      isSubagentLimitError(Object.assign(new Error("stopped"), { resultType: "error_max_turns" })),
    ).toBe(true);
  });

  it("detects a wrapped max-turns cause", () => {
    const cause = Object.assign(new Error("max turns reached"), {
      resultType: "error_max_turns",
    });
    expect(isSubagentLimitError(Object.assign(new Error("wrapper"), { cause }))).toBe(true);
  });

  it("detects budget-exhausted messages", () => {
    expect(
      isSubagentLimitError(new Error("SUBAGENT_INPUT_TOKEN_BUDGET_EXHAUSTED: limit hit")),
    ).toBe(true);
  });

  it("does not classify an unrelated failure as a limit", () => {
    expect(isSubagentLimitError(new Error("provider returned 500"))).toBe(false);
  });
});
