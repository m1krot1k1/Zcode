import { describe, expect, it } from "vitest";

import { createComputerUseRuntime } from "../index.js";
import type { ComputerUseRuntimeContext } from "./contract.js";
import { cuaRuntimeModule } from "./module.js";

const context: ComputerUseRuntimeContext = {
  sessionId: "session-1",
  runtimeScope: "main",
  workspaceKey: "workspace",
};

function fakeBackend(overrides: Record<string, unknown> = {}) {
  const calls: string[] = [];
  const backend = {
    async listApps() {
      calls.push("listApps");
      return { content: [{ type: "text", text: "[]" }] };
    },
    async getAppState() {
      calls.push("getAppState");
      return {
        content: [{ type: "text", text: "Application: Fake" }],
        structuredContent: { state_id: "state-1" },
      };
    },
    async leftClick() {
      calls.push("leftClick");
      return {};
    },
    async requestAccess() {
      calls.push("requestAccess");
      return { content: [{ type: "text", text: JSON.stringify({ ready: true }) }] };
    },
    async stopComputerControl() {
      calls.push("stopComputerControl");
      return {};
    },
    async closeSession() {
      calls.push("closeSession");
    },
    async dispose() {
      calls.push("dispose");
    },
    ...overrides,
  };
  return { backend, calls };
}

describe("cua-runtime contract", () => {
  it("declares its module manifest", () => {
    expect(cuaRuntimeModule.id).toBe("cua-runtime");
    expect(cuaRuntimeModule.requires).toEqual([]);
  });

  it("passes discovery envelopes through and wraps actions in a receipt", async () => {
    const { backend, calls } = fakeBackend();
    const runtime = createComputerUseRuntime({ platform: "test", backend });

    await expect(
      runtime.execute({ toolName: "list_apps", arguments: {}, context }),
    ).resolves.toEqual({ content: [{ type: "text", text: "[]" }] });
    await expect(
      runtime.execute({ toolName: "left_click", arguments: {}, context }),
    ).resolves.toMatchObject({
      content: [],
      structuredContent: { action_sent: true, dispatch_status: "sent" },
    });
    expect(calls).toEqual(["listApps", "leftClick"]);
    await runtime.dispose();
  });

  it("rejects subagents, unknown tools and missing context with typed envelopes", async () => {
    const { backend } = fakeBackend();
    const runtime = createComputerUseRuntime({ platform: "test", backend });

    await expect(
      runtime.execute({
        toolName: "list_apps",
        arguments: {},
        context: { ...context, runtimeScope: "subagent" },
      }),
    ).resolves.toMatchObject({ isError: true, content: [{ text: expect.stringContaining("not_authorized") }] });
    await expect(
      runtime.execute({ toolName: "unknown", arguments: {}, context }),
    ).resolves.toMatchObject({ isError: true });
    await expect(
      runtime.execute({ toolName: "list_apps", arguments: {}, context: undefined as never }),
    ).resolves.toMatchObject({ isError: true });
    await runtime.dispose();
  });

  it("keeps the session stopped until request_access resumes it", async () => {
    const { backend } = fakeBackend();
    const runtime = createComputerUseRuntime({ platform: "test", backend });

    await runtime.execute({ toolName: "stop_computer_control", arguments: {}, context });
    const blocked = await runtime.execute({
      toolName: "left_click",
      arguments: { target: { type: "coordinate", x: 1, y: 1 } },
      context,
    });
    expect(blocked).toMatchObject({ isError: true });
    await runtime.execute({ toolName: "request_access", arguments: {}, context });
    const resumed = await runtime.execute({
      toolName: "left_click",
      arguments: { target: { type: "coordinate", x: 1, y: 1 } },
      context,
    });
    expect(resumed).not.toMatchObject({ isError: true });
    await runtime.dispose();
  });

  it("reports an unavailable platform and a disposed runtime as envelopes", async () => {
    const runtime = createComputerUseRuntime({ platform: "sunos" });
    await expect(
      runtime.execute({ toolName: "list_apps", arguments: {}, context }),
    ).resolves.toMatchObject({ isError: true });
    await runtime.dispose();
    await expect(
      runtime.execute({ toolName: "list_apps", arguments: {}, context }),
    ).resolves.toMatchObject({ isError: true });
  });

  it("closes sessions through the backend exactly once", async () => {
    const { backend, calls } = fakeBackend();
    const runtime = createComputerUseRuntime({ platform: "test", backend });

    await runtime.execute({ toolName: "list_apps", arguments: {}, context });
    await runtime.closeSession(context);
    await runtime.closeSession(context);
    expect(calls).toEqual(["listApps", "closeSession"]);
    await runtime.dispose();
  });
});
