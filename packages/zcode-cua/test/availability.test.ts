import { writeFile } from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createComputerUseRuntime } from "../index.js";
import { parseKeyChord, parseTarget, formatAxTree, coordinateFromFrame, findObservation } from "../runtime/tools.js";

const commands = vi.hoisted(() => ({ runPowerShell: vi.fn(), run: vi.fn(), commandExists: vi.fn() }));
vi.mock("../runtime/exec.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../runtime/exec.js")>()),
  ...commands,
}));

const commandOutput = (value: unknown) => ({ code: 0, stdout: JSON.stringify(value), stderr: "" });
const pixel = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6vJoAAAAASUVORK5CYII=",
  "base64",
);

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllEnvs();
});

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
    const { backend, calls } = fakeBackend();
    const runtime = createComputerUseRuntime({ platform: "test", backend });

    await expect(
      runtime.execute({
        toolName: "list_apps",
        arguments: {},
        context: { ...context, runtimeScope: "subagent" },
      }),
    ).resolves.toMatchObject({ isError: true });
    await expect(runtime.execute({
      toolName: "list_apps",
      context: { ...context, deliveryKind: "web-remote-replayable" },
    })).resolves.toMatchObject({ isError: true });
    await expect(
      runtime.execute({ toolName: "unknown", arguments: {}, context }),
    ).resolves.toMatchObject({ isError: true });
    expect(calls).toEqual([]);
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

  it("binds input to the requested app, window and current raster", () => {
    const observation = {
      app: { pid: 7, name: "Fixture" },
      window: { window_id: "win-1" },
      frameId: "frame-2",
      frameSize: [300, 180],
      origin: [-50, 20],
      scale: 2,
    };
    expect(findObservation([observation], { pid: 7, window_id: "win-1" })).toBe(observation);
    expect(findObservation([observation], { pid: 7, window_id: "win-0" })).toBeUndefined();
    expect(findObservation([observation], { pid: 8 })).toBeUndefined();
    expect(findObservation([observation], { name: "Other" })).toBeUndefined();
    expect(coordinateFromFrame(observation, { x: 30, y: 40, frame_id: "frame-2" })).toEqual({ x: -35, y: 40 });
    expect(() => coordinateFromFrame(observation, { x: 30, y: 40, frame_id: "frame-1" })).toThrow(/current screenshot/u);
    expect(() => coordinateFromFrame(observation, { x: 300, y: 40 })).toThrow(/outside/u);
    expect(() => coordinateFromFrame({ ...observation, frameSize: undefined }, { x: 30, y: 40 })).toThrow(/current screenshot/u);
  });

  it("routes Windows screen pixels to the selected top-level window and preserves Unicode text", async () => {
    const calls: Record<string, unknown>[] = [];
    commands.runPowerShell.mockImplementation(async (_script, options) => {
      const request = JSON.parse(Buffer.from(options.input, "base64").toString("utf8"));
      calls.push(request);
      if (request.action === "observe") return commandOutput({
        app: { pid: 7, name: "Fixture" },
        window: { window_id: "win-1", title: "Second window", bounds: [-20, 32, 1, 1] },
        elements: [],
      });
      if (request.action === "screenshot") {
        await writeFile(request.path, pixel);
        return commandOutput({ origin: [-20, 32], size: [1, 1] });
      }
      return commandOutput({ ok: true });
    });
    const runtime = createComputerUseRuntime({ platform: "win32" });
    const app_ref = { pid: 7, window_id: "win-1" };
    const execute = (toolName: string, args: object) => runtime.execute({ toolName, arguments: args, context });
    const frame = await execute("get_app_state", { app_ref, include_screenshot: true });
    expect(frame).toMatchObject({
      content: [expect.anything(), { type: "image" }, {
        type: "text",
        text: expect.stringMatching(/"width":1,"height":1,"actionable":true/u),
      }],
      structuredContent: { window_id: "win-1" },
    });
    // getApp 绑定会先做一次无图观察；位置没变时不丢弃上一帧坐标。
    await execute("get_app_state", { app_ref, include_screenshot: false });
    await execute("left_click", { app_ref, target: { type: "coordinate", x: 0, y: 0 } });
    await execute("type", { app_ref, text: "Привет +%{world}" });
    expect(calls.map(({ action, windowIndex }) => [action, windowIndex])).toEqual([
      ["observe", 1], ["screenshot", 1], ["observe", 1], ["click", 1], ["type", 1],
    ]);
    expect(calls.at(-2)).toMatchObject({ x: -20, y: 32, pid: 7 });
    expect(calls.at(-1)).toMatchObject({ text: "Привет +%{world}", pid: 7 });
    await runtime.dispose();
  });

  it.each([
    ["x11", ":99", undefined, "x11", true],
    ["wayland", undefined, "wayland-0", "wayland", false],
    ["wayland", ":99", "wayland-0", "wayland-with-xwayland", false],
  ] as const)("reports Linux %s capability without pretending XWayland is X11", async (type, display, wayland, session, physicalInput) => {
    vi.stubEnv("XDG_SESSION_TYPE", type);
    vi.stubEnv("DISPLAY", display);
    vi.stubEnv("WAYLAND_DISPLAY", wayland);
    commands.commandExists.mockResolvedValue(true);
    commands.run.mockResolvedValue(commandOutput({ apps: [{ name: "Fixture", pid: 7 }] }));
    const runtime = createComputerUseRuntime({ platform: "linux" });
    const result = await runtime.execute({ toolName: "request_access", context }) as { content: { text: string }[] };
    expect(JSON.parse(result.content[0].text)).toMatchObject({ ready: true, session, physicalInput });
    expect(commands.run).toHaveBeenCalledWith("python3", expect.any(Array), expect.any(Object));
    expect(commands.commandExists).not.toHaveBeenCalledWith("ydotool");
    await runtime.dispose();
  });
});
