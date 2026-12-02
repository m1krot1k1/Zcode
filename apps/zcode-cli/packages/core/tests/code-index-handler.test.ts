import {
  CoreErrorType,
  createCoreError,
  createSessionId,
  createToolCallId,
  createTurnId,
  type CodeIntelligencePort,
} from "@zcode/contracts";
import { describe, expect, it, vi } from "vitest";
import { codeIndexToolEntry } from "../src/tool/handlers/code-index.js";
import type { ToolExecutionContext } from "../src/tool/types.js";

const readyStatus = {
  action: "status" as const,
  status: {
    state: "ready" as const,
    generation: 1,
    counts: { files: 1, chunks: 1, symbols: 1, edges: 0 },
    embedding: { configured: false, available: false },
    diagnostics: [],
  },
};

function context(overrides: {
  codeIntelligencePort?: CodeIntelligencePort;
  abortSignal?: AbortSignal;
}): ToolExecutionContext {
  return {
    abortSignal: new AbortController().signal,
    sessionId: createSessionId("code-index-handler"),
    toolCallId: createToolCallId("code-index-handler"),
    traceId: "trace-code-index-handler" as never,
    turnId: createTurnId("code-index-handler"),
    workingDirectory: "/tmp/workspace",
    workspaceRoot: "/tmp/workspace",
    ...overrides,
  };
}

function runHandler(input: unknown, executionContext: ToolExecutionContext) {
  return codeIndexToolEntry.handler(input, executionContext);
}

describe("CodeIndex handler", () => {
  it("keeps the unavailable failure when the Host has no code index port", async () => {
    const result = await runHandler({ action: "status" }, context({}));

    expect(result).toEqual({
      result: false,
      errorCode: 41,
      message:
        "code_index_unavailable: this Host does not provide the local workspace code index. Continue with regular file search tools.",
    });
  });

  it("converts a throwing port into a structured failure with the fallback hint", async () => {
    const query = vi.fn(async (): Promise<never> => {
      throw new TypeError("token=sk-live-secret at /Users/private/index.sqlite");
    });
    const result = await runHandler(
      { action: "search", query: "runTurn" },
      context({ codeIntelligencePort: { query } }),
    );

    expect(result).toEqual({
      result: false,
      errorCode: 42,
      message:
        "code_index_query_failed: TypeError. Continue with regular file search tools (Grep/Glob/Read).",
    });
    // В модель не должны попадать исходный текст ошибки, пути и stack.
    const message = (result as { message: string }).message;
    expect(message).not.toContain("sk-live-secret");
    expect(message).not.toContain("/Users/private");
    expect(message).not.toContain("index.sqlite");
  });

  it("reports an unknown class when a port throws a non-Error value", async () => {
    const query = vi.fn(async (): Promise<never> => {
      throw "raw reviewer failure";
    });
    const result = await runHandler(
      { action: "status" },
      context({ codeIntelligencePort: { query } }),
    );

    expect(result).toEqual({
      result: false,
      errorCode: 42,
      message:
        "code_index_query_failed: unknown_error. Continue with regular file search tools (Grep/Glob/Read).",
    });
  });

  it("passes a successful query result through unchanged", async () => {
    const query = vi.fn(async () => readyStatus);
    const executionContext = context({ codeIntelligencePort: { query } });

    await expect(runHandler({ action: "status" }, executionContext)).resolves.toBe(readyStatus);
    expect(query).toHaveBeenCalledWith(
      { action: "status" },
      expect.objectContaining({ signal: executionContext.abortSignal }),
    );
  });

  it("preserves cancellation when the signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const query = vi.fn(async () => readyStatus);

    await expect(
      runHandler(
        { action: "status" },
        context({ codeIntelligencePort: { query }, abortSignal: controller.signal }),
      ),
    ).rejects.toMatchObject({ type: CoreErrorType.ToolCancelled });
    expect(query).not.toHaveBeenCalled();
  });

  it("rethrows an AbortError from the port instead of reporting an index failure", async () => {
    const abortError = new DOMException("The operation was aborted.", "AbortError");
    const query = vi.fn(async (): Promise<never> => {
      throw abortError;
    });

    await expect(
      runHandler({ action: "status" }, context({ codeIntelligencePort: { query } })),
    ).rejects.toBe(abortError);
  });

  it("rethrows a ToolCancelled port error and a generic error raised after abort", async () => {
    const cancelled = createCoreError(CoreErrorType.ToolCancelled, "Index generation cancelled", {
      recoverable: true,
    });
    await expect(
      runHandler(
        { action: "status" },
        context({ codeIntelligencePort: { query: async () => Promise.reject(cancelled) } }),
      ),
    ).rejects.toBe(cancelled);

    // Гонка: сигнал отменили, пока запрос уже летел; обёртка в failure скрыла бы отмену.
    const controller = new AbortController();
    const generic = new Error("index exploded");
    const query = vi.fn(async (): Promise<never> => {
      controller.abort();
      throw generic;
    });
    await expect(
      runHandler(
        { action: "status" },
        context({ codeIntelligencePort: { query }, abortSignal: controller.signal }),
      ),
    ).rejects.toBe(generic);
  });
});
