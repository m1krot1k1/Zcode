import {
  AgentErrorCode,
  createSessionId,
  createTraceId,
  createTurnId,
  isCoreError,
} from "@zcode/contracts";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_DIRECT_SUBAGENT_MAX_INPUT_TOKENS,
  DEFAULT_DIRECT_SUBAGENT_MAX_WALL_TIME_MS,
} from "../src/subagent/runner-admission.js";
import { createExploreSubagentPort } from "../src/subagent/runner.js";
import type { ExploreSubagentRuntimeRequest } from "../src/subagent/runner-types.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("subagent runtime empty-report contract", () => {
  it("fails an empty direct Agent response and applies the default execution budget", async () => {
    const outputRootDir = await mkdtemp(join(tmpdir(), "zcode-subagent-empty-"));
    roots.push(outputRootDir);
    const sessionId = createSessionId("parent-empty-report");
    const turnId = createTurnId("turn-empty-report");
    let captured: ExploreSubagentRuntimeRequest | undefined;
    const port = createExploreSubagentPort({
      outputRootDir,
      createAgentId: () => "agent_empty_report",
      async emitParentEvent() {},
      async runExploreAgent(request) {
        captured = request;
        return {
          response: "   \n\t ",
          traceId: createTraceId(),
          events: [],
        };
      },
    });

    await expect(
      port.launch({
        agentType: "Explore",
        description: "Empty report child",
        parentToolCallId: "call_empty_report",
        prompt: "Return nothing.",
        sessionId,
        trace: {
          traceId: createTraceId(),
          sessionId,
          turnId,
        },
        turnId,
        workingDirectory: outputRootDir,
        workspaceRoot: outputRootDir,
      }),
    ).rejects.toSatisfy((error: unknown) => {
      if (!isCoreError(error)) return false;
      return error.context?.code === AgentErrorCode.SUBAGENT_EMPTY_REPORT;
    });

    expect(captured?.budget).toMatchObject({
      maxInputTokens: DEFAULT_DIRECT_SUBAGENT_MAX_INPUT_TOKENS,
      maxWallTimeMs: DEFAULT_DIRECT_SUBAGENT_MAX_WALL_TIME_MS,
    });
    expect(captured?.budget?.maxTurns).toBeUndefined();
    expect((await port.getTask?.("agent_empty_report"))?.status).toBe("failed");
  });
});
