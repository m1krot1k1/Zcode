import { describe, expect, it } from "vitest";
import { createComputerUseRuntime } from "../index.js";
import { parseKeyChord, parseTarget, formatAxTree } from "../runtime/tools.js";

function fakeBackend(overrides = {}) {
  const calls = [];
  const runtime = {
    platform: "test",
    async listApps() {
      calls.push(["listApps"]);
      return { content: [{ type: "text", text: "[]" }], structuredContent: { apps: [] } };
    },
    async getAppState(_context, args) {
      calls.push(["getAppState", args]);
      return {
        content: [{ type: "text", text: "Application: Fake" }],
        structuredContent: {
          state_id: "state-1",
          app: { pid: 1, name: "Fake" },
          window: { window_id: "win-0", title: "Main" },
          elements: [],
          text: "Application: Fake",
        },
      };
    },
    async leftClick(_context, args) {
      calls.push(["leftClick", args]);
      return {};
    },
    async requestAccess() {
      calls.push(["requestAccess"]);
      return {
        content: [
          { type: "text", text: JSON.stringify({ ready: true, accessibility: "granted" }) },
        ],
      };
    },
    async stopComputerControl() {
      calls.push(["stopComputerControl"]);
      return {};
    },
    async closeSession() {},
    async dispose() {},
    ...overrides,
  };
  return { backend: runtime, calls };
}

const context = { sessionId: "session-1", runtimeScope: "main", workspaceKey: "workspace" };

describe("open Computer Use runtime", () => {
  it("routes the capability vocabulary through the injected backend", async () => {
    const { backend, calls } = fakeBackend();
    const runtime = createComputerUseRuntime({ platform: "test", backend });

    const state = await runtime.execute({ toolName: "get_app_state", arguments: {}, context });
    expect(state).toMatchObject({ structuredContent: { state_id: "state-1" } });
    const click = await runtime.execute({
      toolName: "left_click",
      arguments: { target: { type: "element", index: 2 } },
      context,
    });
    expect(click).toMatchObject({
      structuredContent: { action_sent: true, dispatch_status: "sent" },
    });
    expect(calls.map(([name]) => name)).toEqual(["getAppState", "leftClick"]);
    await runtime.dispose();
  });

  it("rejects subagents and unknown tools with typed wire errors", async () => {
    const { backend } = fakeBackend();
    const runtime = createComputerUseRuntime({ platform: "test", backend });

    await expect(
      runtime.execute({
        toolName: "list_apps",
        arguments: {},
        context: { ...context, runtimeScope: "subagent" },
      }),
    ).resolves.toMatchObject({ isError: true });
    await expect(
      runtime.execute({ toolName: "unknown", arguments: {}, context }),
    ).resolves.toMatchObject({ isError: true });
    await runtime.dispose();
  });

  it("stops the session until request_access resumes it", async () => {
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

  it("reports an unavailable platform instead of throwing", async () => {
    const runtime = createComputerUseRuntime({ platform: "sunos" });
    await expect(
      runtime.execute({ toolName: "list_apps", arguments: {}, context }),
    ).resolves.toMatchObject({ isError: true });
    await runtime.dispose();
  });

  it("normalizes targets, key chords and accessibility trees", () => {
    expect(parseTarget(3)).toEqual({ type: "element", index: 3 });
    expect(parseTarget([10, 20])).toEqual({ type: "coordinate", x: 10, y: 20 });
    expect(parseKeyChord("cmd+shift+s")).toEqual({ modifiers: ["cmd", "shift"], key: "s" });
    expect(parseKeyChord("Ctrl+Alt+Delete")).toEqual({ modifiers: ["ctrl", "alt"], key: "delete" });
    expect(parseKeyChord("Enter")).toEqual({ modifiers: [], key: "enter" });
    expect(
      formatAxTree("Finder", "Desktop", [
        { index: 0, role: "AXWindow", title: "Desktop", depth: 0, actions: [] },
        { index: 1, role: "AXButton", title: "OK", depth: 1, actions: ["AXPress"] },
      ]),
    ).toContain('[1] AXButton "OK" actions=[AXPress]');
  });
});
