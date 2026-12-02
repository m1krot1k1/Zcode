/**
 * macOS backend for the open Computer Use runtime.
 *
 * Accessibility work goes through `osascript -l JavaScript` (System Events), so
 * it works without an installed Helper and attributes TCC to the process that
 * spawned the agent. Pointer events use the Core Graphics APIs bridged by
 * the system's JXA runtime. Screenshots use the system screencapture executable.
 */
import { readFile } from "node:fs/promises";
import { copyToClipboard, run, runOsascript, withScratchRaster } from "./exec.js";
import { CuaRuntimeError } from "./result.js";
import {
  appRefLabel,
  attachPngFrame,
  coordinateFromFrame,
  findObservation,
  classifyScreenCaptureFailure,
  formatAxTree,
  kindForRole,
  makeStateId,
  nextSerial,
  parseAppRef,
  parseKeyChord,
  parseTarget,
  rememberObservation,
  resolveWindowIndex,
} from "./tools.js";

const MAX_ELEMENTS = 500;
const MAX_DEPTH = 14;

const FIND_PROCESS = `
function findProcess(se, ref) {
  const procs = se.applicationProcesses();
  for (const proc of procs) {
    try {
      if (ref.pid != null && proc.unixId() === ref.pid) return proc;
      if (ref.bundle_id) {
        let id = null;
        try { id = proc.bundleIdentifier(); } catch {}
        if (id && id === ref.bundle_id) return proc;
      }
      if (ref.name) {
        let name = null;
        try { name = proc.name(); } catch {}
        if (name && name.toLowerCase() === ref.name.toLowerCase()) return proc;
      }
    } catch {}
  }
  return null;
}
function processFacts(proc) {
  let bundleId = null;
  try { bundleId = proc.bundleIdentifier(); } catch {}
  return { pid: proc.unixId(), name: proc.name(), bundle_id: bundleId ?? null };
}
`;

function parseJson(stdout) {
  const trimmed = stdout.trim();
  if (!trimmed) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    return undefined;
  }
}

async function jxa(source, args = {}) {
  const script = `const __ARGS = ${JSON.stringify(args)};\n${source}`;
  const result = await runOsascript(script);
  if (result.code !== 0) {
    const stderr = result.stderr.trim();
    if (/-1743|not authorized to send apple events/iu.test(stderr)) {
      throw new CuaRuntimeError("permission_denied", "Allow ZCode to control System Events in System Settings › Privacy & Security › Automation.");
    }
    if (/not allowed assistive access|-1719|-25211|-1002/iu.test(stderr)) {
      throw new CuaRuntimeError(
        "permission_denied",
        "Accessibility permission is not granted to ZCode. Enable it in System Settings › Privacy & Security › Accessibility.",
      );
    }
    throw new CuaRuntimeError("internal", stderr || "osascript failed");
  }
  return parseJson(result.stdout);
}

const LIST_APPS = `
${FIND_PROCESS}
const se = Application("System Events");
const out = [];
for (const proc of se.applicationProcesses()) {
  try {
    if (proc.backgroundOnly()) continue;
    out.push({ ...processFacts(proc), active: Boolean(proc.frontmost()) });
  } catch {}
}
JSON.stringify(out);
`;

const OBSERVE = `
${FIND_PROCESS}
const se = Application("System Events");
const proc = findProcess(se, __ARGS.ref);
if (!proc) { JSON.stringify({ notRunning: true }); } else {
try { proc.frontmost = true; } catch {}
ObjC.import("Foundation");
$.NSThread.sleepForTimeInterval(0.15);
const facts = processFacts(proc);
let windows = [];
try { windows = proc.windows(); } catch {}
const windowFacts = windows.map((win, index) => {
  let title = ""; let position = null; let size = null;
  try { title = win.name() ?? ""; } catch {}
  try { position = win.position(); } catch {}
  try { size = win.size(); } catch {}
  return { index, title, position, size };
});
if (windowFacts.length === 0) {
  JSON.stringify({ app: facts, windows: [], noWindow: true });
} else {
const requested = Number.isInteger(__ARGS.windowIndex) ? __ARGS.windowIndex : 0;
if (!windowFacts[requested]) {
  JSON.stringify({ app: facts, noWindow: true });
} else {
const windowIndex = requested;
const win = windows[windowIndex];
const elements = [];
let truncated = false;
function safe(fn, fallback) { try { const value = fn(); return value === undefined ? fallback : value; } catch { return fallback; } }
function walk(container, depth, path) {
  if (elements.length >= ${MAX_ELEMENTS} || depth > ${MAX_DEPTH}) { truncated = true; return; }
  let children = [];
  try { children = container.uiElements(); } catch { return; }
  for (let i = 0; i < children.length; i += 1) {
    if (elements.length >= ${MAX_ELEMENTS}) { truncated = true; return; }
    const child = children[i];
    const childPath = path.concat(i);
    const role = String(safe(() => child.role(), "AXUnknown") || "AXUnknown");
    const title = String(safe(() => child.name(), "") || "");
    const description = String(safe(() => child.description(), "") || "");
    let value = "";
    const rawValue = safe(() => child.value(), null);
    if (rawValue !== null && rawValue !== undefined && typeof rawValue !== "object") value = String(rawValue);
    const actions = safe(() => child.actions().map((a) => a.name()), []) || [];
    const position = safe(() => child.position(), null);
    const size = safe(() => child.size(), null);
    elements.push({
      index: elements.length,
      role,
      kind: "",
      title,
      description,
      value,
      actions,
      position,
      size,
      depth,
      path: childPath,
    });
    walk(child, depth + 1, childPath);
  }
}
walk(win, 1, []);
JSON.stringify({
  app: facts,
  windows: windowFacts,
  window: { ...windowFacts[windowIndex], window_id: "win-" + windowIndex },
  windowIndex,
  elements,
  truncated,
});
}
}
}
`;

const LIST_WINDOWS = `
${FIND_PROCESS}
const se = Application("System Events");
const proc = findProcess(se, __ARGS.ref);
if (!proc) { JSON.stringify({ notRunning: true }); } else {
try { proc.frontmost = true; } catch {}
ObjC.import("Foundation");
$.NSThread.sleepForTimeInterval(0.15);
const facts = processFacts(proc);
let windows = [];
try { windows = proc.windows(); } catch {}
const out = windows.map((win, index) => {
  let title = ""; let position = null; let size = null;
  try { title = win.name() ?? ""; } catch {}
  try { position = win.position(); } catch {}
  try { size = win.size(); } catch {}
  return { window_id: "win-" + index, title, position, size };
});
JSON.stringify({ app: facts, windows: out });
}
`;

const ACT_ON_ELEMENT = `
${FIND_PROCESS}
const se = Application("System Events");
const proc = findProcess(se, __ARGS.ref);
if (!proc) { JSON.stringify({ notFound: true, notRunning: true }); } else {
let windows = [];
try { windows = proc.windows(); } catch {}
const win = windows[__ARGS.windowIndex] ?? windows[0];
if (!win) { JSON.stringify({ notFound: true, noWindow: true }); } else {
function safe(fn, fallback) { try { const value = fn(); return value === undefined ? fallback : value; } catch { return fallback; } }
let current = win;
for (const step of __ARGS.path) {
  const children = safe(() => current.uiElements(), []);
  if (!children[step]) { current = null; break; }
  current = children[step];
}
if (!current) { JSON.stringify({ notFound: true }); } else {
const role = String(safe(() => current.role(), ""));
if (__ARGS.role && role !== __ARGS.role) { JSON.stringify({ notFound: true, role }); } else {
if (__ARGS.action === "press") {
  const actions = safe(() => current.actions(), []);
  let pressed = false;
  for (const action of actions) {
    const name = String(safe(() => action.name(), ""));
    if (name === "AXPress" || name === "AXConfirm" || name === "AXOpen") {
      try { action.perform(); pressed = true; break; } catch {}
    }
  }
  if (!pressed) {
    try { current.actions.byName("AXPress").perform(); pressed = true; } catch {}
  }
  JSON.stringify({ ok: pressed, pressed });
} else if (__ARGS.action === "focus") {
  try { current.focused = true; JSON.stringify({ ok: true }); } catch (error) {
    JSON.stringify({ ok: false, reason: "not_settable" });
  }
} else if (__ARGS.action === "set-value") {
  try { current.value = __ARGS.value; JSON.stringify({ ok: true }); } catch (error) {
    JSON.stringify({ ok: false, reason: "not_settable" });
  }
} else if (__ARGS.action === "select-text") {
  try {
    current.selectedTextRange = __ARGS.range;
    JSON.stringify({ ok: true });
  } catch (error) {
    JSON.stringify({ ok: false, reason: "not_selectable" });
  }
} else if (__ARGS.action === "perform") {
  const actions = safe(() => current.actions(), []);
  let performed = false;
  for (const action of actions) {
    const name = String(safe(() => action.name(), ""));
    if (name === __ARGS.name) { try { action.perform(); performed = true; break; } catch {} }
  }
  JSON.stringify({ ok: performed, reason: performed ? undefined : "action_unavailable" });
} else if (__ARGS.action === "center") {
  const position = safe(() => current.position(), null);
  const size = safe(() => current.size(), null);
  JSON.stringify({ ok: Boolean(position && size), position, size });
} else {
  JSON.stringify({ ok: false, reason: "invalid_request" });
}
}
}
}
}
`;

const ACTIVATE = `
${FIND_PROCESS}
const se = Application("System Events");
const proc = findProcess(se, __ARGS.ref);
if (!proc) { JSON.stringify({ ok: false, notRunning: true }); } else {
try { proc.frontmost = true; } catch {}
JSON.stringify({ ok: true });
}
`;

const TYPE_TEXT = `
${FIND_PROCESS}
const se = Application("System Events");
const proc = findProcess(se, __ARGS.ref);
if (!proc) { JSON.stringify({ ok: false, notRunning: true }); } else {
try { proc.frontmost = true; } catch {}
const lines = String(__ARGS.text).split("\\n");
for (let i = 0; i < lines.length; i += 1) {
  if (lines[i].length > 0) se.keystroke(lines[i]);
  if (i < lines.length - 1) se.keyCode(36);
}
JSON.stringify({ ok: true });
}
`;

const PRESS_KEY = `
${FIND_PROCESS}
const se = Application("System Events");
const proc = findProcess(se, __ARGS.ref);
if (!proc) { JSON.stringify({ ok: false, notRunning: true }); } else {
try { proc.frontmost = true; } catch {}
const modifiers = __ARGS.modifiers;
const using = modifiers.map((m) => m + " down");
const codes = __ARGS.codes;
const options = using.length ? { using } : undefined;
if (codes[__ARGS.key] !== undefined) {
  if (options) se.keyCode(codes[__ARGS.key], options); else se.keyCode(codes[__ARGS.key]);
} else {
  if (options) se.keystroke(__ARGS.key, options); else se.keystroke(__ARGS.key);
}
JSON.stringify({ ok: true });
}
`;

const KEY_CODES = {
  enter: 36,
  tab: 48,
  space: 49,
  backspace: 51,
  delete: 117,
  esc: 53,
  left: 123,
  right: 124,
  down: 125,
  up: 126,
  home: 115,
  end: 119,
  pageup: 116,
  pagedown: 121,
  f1: 122,
  f2: 120,
  f3: 99,
  f4: 118,
  f5: 96,
  f6: 97,
  f7: 98,
  f8: 100,
  f9: 101,
  f10: 109,
  f11: 103,
  f12: 111,
};

// 指针输入原先在客户端临时编译 Swift，未安装 Xcode 工具链时观察正常、
// 点击失效。JXA 直接调用系统 Core Graphics，保持系统辅助功能授权检查。
const POINTER_INPUT = `
ObjC.import("ApplicationServices");
ObjC.import("Foundation");
const { kind, point, end, button, count, dy, dx } = __ARGS;
function emit(type, target, mouseButton, clicks) {
  const event = $.CGEventCreateMouseEvent(null, Number(type),
    $.CGPointMake(target.x, target.y), Number(mouseButton));
  if (clicks) $.CGEventSetIntegerValueField(event, Number($.kCGMouseEventClickState), clicks);
  $.CGEventPost(Number($.kCGHIDEventTap), event);
}
if (!$.AXIsProcessTrusted()) {
  JSON.stringify({ denied: true });
} else {
  const mouseButton = button === "right" ? $.kCGMouseButtonRight
    : button === "middle" ? $.kCGMouseButtonCenter : $.kCGMouseButtonLeft;
  emit($.kCGEventMouseMoved, point, mouseButton);
  if (kind === "click") {
    const down = button === "right" ? $.kCGEventRightMouseDown
      : button === "middle" ? $.kCGEventOtherMouseDown : $.kCGEventLeftMouseDown;
    const up = button === "right" ? $.kCGEventRightMouseUp
      : button === "middle" ? $.kCGEventOtherMouseUp : $.kCGEventLeftMouseUp;
    for (let click = 1; click <= count; click += 1) {
      emit(down, point, mouseButton, click);
      emit(up, point, mouseButton, click);
      if (click < count) $.NSThread.sleepForTimeInterval(0.08);
    }
  } else if (kind === "drag") {
    emit($.kCGEventLeftMouseDown, point, mouseButton);
    try {
      const steps = 12;
      for (let step = 1; step <= steps; step += 1) {
        const t = step / steps;
        emit($.kCGEventLeftMouseDragged, {
          x: point.x + (end.x - point.x) * t,
          y: point.y + (end.y - point.y) * t,
        }, mouseButton);
        $.NSThread.sleepForTimeInterval(0.015);
      }
    } finally {
      emit($.kCGEventLeftMouseUp, end, mouseButton);
    }
  } else if (kind === "scroll") {
    const event = $.CGEventCreateScrollWheelEvent2(null, Number($.kCGScrollEventUnitPixel), 2, dy, dx, 0);
    $.CGEventPost(Number($.kCGHIDEventTap), event);
  }
  JSON.stringify({ ok: true });
}
`;

export function createMacosBackend(options = {}) {
  const sessions = new Map();
  const serial = { value: 0 };
  let disposed = false;

  const sessionOf = (context) => {
    let session = sessions.get(context.sessionId);
    if (!session) {
      session = { observations: new Map() };
      sessions.set(context.sessionId, session);
    }
    return session;
  };

  async function resolveProcess(ref) {
    const observed = await jxa(OBSERVE, { ref, windowIndex: resolveWindowIndex(ref.window_id) });
    if (!observed) throw new CuaRuntimeError("internal", "Accessibility observation returned no data");
    return observed;
  }

  async function launchIfNeeded(ref) {
    const candidates = [];
    if (ref.bundle_id) candidates.push(["open", ["-b", ref.bundle_id]]);
    if (ref.name) candidates.push(["open", ["-a", ref.name]]);
    for (const [command, args] of candidates) {
      const result = await run(command, args, { timeoutMs: 15_000 });
      if (result.code === 0) return true;
    }
    return false;
  }

  async function observe(args) {
    const ref = parseAppRef(args.app_ref);
    let observed = await resolveProcess(ref);
    if (observed.notRunning) {
      const launched = await launchIfNeeded(ref);
      if (launched) {
        for (let attempt = 0; attempt < 20; attempt += 1) {
          await new Promise((resolve) => setTimeout(resolve, 250));
          observed = await resolveProcess(ref);
          if (!observed.notRunning) break;
        }
      }
      if (observed.notRunning) {
        throw new CuaRuntimeError(
          "launch_failed",
          `target app is not running, and no installed application matched ${JSON.stringify(
            ref.name ?? ref.bundle_id ?? ref.pid,
          )}.`,
        );
      }
    }
    // System Events can report zero windows for a process proxy that was used
    // before activation. Re-resolve the process a few times; each call is a fresh
    // osascript process, so the stale proxy does not survive.
    for (
      let attempt = 0;
      attempt < 6 && !observed.notRunning && (observed.noWindow || !observed.window);
      attempt += 1
    ) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      observed = await resolveProcess(ref);
    }
    if (observed.noWindow || !observed.window) {
      // A running app without a window has no actionable tree; opening a window
      // is an app-specific action, so report it instead of guessing.
      throw new CuaRuntimeError(
        "element_unavailable",
        `target app ${appRefLabel(ref)} has no open window. Ask the user to open one, then observe again.`,
      );
    }
    const windowIndex = observed.windowIndex;
    const stateId = makeStateId("mac", observed.app.pid, windowIndex, nextSerial(serial));
    const frameId = makeStateId("frame", observed.app.pid, windowIndex, nextSerial(serial));
    const observation = {
      app: observed.app,
      window: observed.window,
      windowIndex,
      elements: observed.elements,
      stateId,
      frameId,
      scale: 1,
      origin: Array.isArray(observed.window.position) ? observed.window.position : [0, 0],
      size: Array.isArray(observed.window.size) ? observed.window.size : [0, 0],
      truncated: observed.truncated === true,
    };
    return observation;
  }

  function elementOf(observation, index) {
    const element = observation?.elements?.[index];
    if (!element) {
      throw new CuaRuntimeError(
        "element_unavailable",
        `Element index ${index} is not in the latest observation. Call get_app_state again before acting.`,
      );
    }
    return element;
  }

  function observationFor(context, appRef) {
    return findObservation(sessionOf(context).observations.values(), parseAppRef(appRef));
  }

  async function actOnElement(observation, element, action, extra = {}) {
    const result = await jxa(ACT_ON_ELEMENT, {
      ref: { pid: observation.app.pid },
      windowIndex: observation.windowIndex,
      path: element.path,
      role: element.role,
      action,
      ...extra,
    });
    if (!result?.ok) {
      if (result?.notRunning) {
        throw new CuaRuntimeError("launch_failed", "target app is not running");
      }
      if (result?.reason === "not_settable") {
        throw new CuaRuntimeError("not_settable", "This element does not expose a settable value.");
      }
      if (result?.reason === "not_selectable") {
        throw new CuaRuntimeError("not_selectable", "This element does not expose a selectable text range.");
      }
      if (result?.reason === "action_unavailable") {
        throw new CuaRuntimeError("action_unavailable", "The element no longer exposes that action.");
      }
      throw new CuaRuntimeError(
        "element_unavailable",
        "The element changed or disappeared after the last observation. Observe the app again.",
      );
    }
    return result;
  }

  async function activate(observation) {
    await jxa(ACTIVATE, { ref: { pid: observation.app.pid } });
  }

  async function dispatchPointer(observation, input) {
    await activate(observation);
    const result = await jxa(POINTER_INPUT, input);
    if (result?.denied) {
      throw new CuaRuntimeError("permission_denied", "Accessibility permission is not granted for pointer input.");
    }
    if (!result?.ok) throw new CuaRuntimeError("internal", "macOS pointer dispatch failed");
  }

  async function captureScreenshot(observation) {
    const [x, y] = observation.origin;
    const [width, height] = observation.size;
    if (!width || !height) return { reason: "window has no drawable size" };
    const rect = [x, y, width, height].map(Math.round).join(",");
    return withScratchRaster(async (file) => {
      const result = await run("screencapture", ["-x", "-R", rect, "-t", "png", file], {
        timeoutMs: 15_000,
      });
      if (result.code !== 0) return { reason: classifyScreenCaptureFailure(result.stderr) };
      try {
        return { bytes: await readFile(file) };
      } catch {
        return { reason: "screen capture returned no image" };
      }
    });
  }

  async function permissionState(kind) {
    const api = kind === "accessibility" ? "AXIsProcessTrusted" : "CGPreflightScreenCaptureAccess";
    const bind = kind === "accessibility" ? "" : `ObjC.bindFunction("${api}", ["bool", []]);`;
    const granted = await jxa(`ObjC.import("ApplicationServices"); ${bind} JSON.stringify($.${api}());`);
    return granted === true ? "granted" : "denied";
  }

  function stateResult(observation, screenshot, args) {
    const text = formatAxTree(
      `${observation.app.name} (${observation.app.bundle_id ?? observation.app.pid})`,
      `${observation.window.title || "Untitled"} [${observation.window.window_id}]`,
      observation.elements,
    );
    const content = [{ type: "text", text }];
    const hasImage = Boolean(screenshot.bytes && attachPngFrame(content, observation, screenshot.bytes));
    const reason = screenshot.reason ?? "screen capture returned an invalid image";
    if (args.include_screenshot && !hasImage) content.push({ type: "text", text: `[screenshot unavailable: ${reason}]` });
    const structured = {
      state_id: observation.stateId,
      app: observation.app,
      window: observation.window,
      window_id: observation.window.window_id,
      elements: observation.elements.map((element) => ({
        index: element.index,
        kind: kindForRole(element.role),
        role: element.role,
        title: element.title,
        value: element.value,
        actions: element.actions,
      })),
      text,
      snapshot_mode: "full",
      ...(hasImage ? { frame_id: observation.frameId, scale: observation.scale } : {}),
      ...(args.include_screenshot && !hasImage ? { non_actionable_reason: reason } : {}),
      ...(observation.truncated ? { truncated: true } : {}),
    };
    return { content, structuredContent: structured };
  }

  return {
    platform: "darwin",

    async listApps() {
      const apps = await jxa(LIST_APPS);
      if (!Array.isArray(apps)) throw new CuaRuntimeError("internal", "list_apps returned no data");
      return { content: [{ type: "text", text: JSON.stringify(apps) }], structuredContent: { apps } };
    },

    async listWindows(_context, args) {
      const ref = parseAppRef(args.app_ref);
      let result = await jxa(LIST_WINDOWS, { ref });
      if (result?.notRunning) {
        const launched = await launchIfNeeded(ref);
        if (launched) {
          await new Promise((resolve) => setTimeout(resolve, 500));
          result = await jxa(LIST_WINDOWS, { ref });
        }
      }
      if (!result || result.notRunning) {
        throw new CuaRuntimeError(
          "launch_failed",
          `target app is not running, and no installed application matched ${JSON.stringify(
            ref.name ?? ref.bundle_id ?? ref.pid,
          )}.`,
        );
      }
      if ((result.windows ?? []).length === 0) {
        for (let attempt = 0; attempt < 5; attempt += 1) {
          await new Promise((resolve) => setTimeout(resolve, 200));
          result = await jxa(LIST_WINDOWS, { ref });
          if ((result?.windows ?? []).length > 0) break;
        }
      }
      return {
        content: [{ type: "text", text: JSON.stringify(result.windows ?? []) }],
        structuredContent: { app: result.app, windows: result.windows ?? [] },
      };
    },

    async getAppState(context, args) {
      const observation = await observe(args);
      const screenshot = args.include_screenshot
        ? await captureScreenshot(observation)
        : { reason: "screenshot was not requested" };
      const result = stateResult(observation, screenshot, args);
      rememberObservation(sessionOf(context).observations, observation, args.include_screenshot);
      return result;
    },

    async leftClick(context, args) {
      const observation = observationFor(context, args.app_ref);
      if (!observation) {
        throw new CuaRuntimeError(
          "element_unavailable",
          "No accessibility observation is available. Call get_app_state for the app first.",
        );
      }
      const target = parseTarget(args.target, "target");
      const button = args.mouse_button === "right" ? "right" : args.mouse_button === "middle" ? "middle" : "left";
      const count = Number.isInteger(args.click_count) ? Math.max(1, Math.min(3, args.click_count)) : 1;
      if (target.type === "element") {
        const element = elementOf(observation, target.index);
        try {
          await actOnElement(observation, element, "press");
          return {};
        } catch {
          // Fall through to a coordinate click at the element centre.
        }
        const centre = await actOnElement(observation, element, "center");
        const position = centre.position;
        const size = centre.size;
        if (!Array.isArray(position) || !Array.isArray(size)) {
          throw new CuaRuntimeError("element_unavailable", "The element has no clickable bounds.");
        }
        await dispatchPointer(observation, {
          kind: "click",
          point: { x: position[0] + size[0] / 2, y: position[1] + size[1] / 2 },
          button,
          count,
        });
        return {};
      }
      const point = coordinateFromFrame(observation, target);
      await dispatchPointer(observation, { kind: "click", point, button, count });
      return {};
    },

    async drag(context, args) {
      const observation = observationFor(context, args.app_ref);
      if (!observation) throw new CuaRuntimeError("element_unavailable", "Call get_app_state before dragging.");
      const from = parseTarget(args.from_target, "from_target");
      const to = parseTarget(args.to, "to");
      if (from.type !== "coordinate" || to.type !== "coordinate") {
        throw new CuaRuntimeError("unimplemented", "Use raster coordinates for dragging on macOS.");
      }
      const point = coordinateFromFrame(observation, from);
      const end = coordinateFromFrame(observation, to);
      await dispatchPointer(observation, { kind: "drag", point, end });
      return {};
    },

    async scroll(context, args) {
      const observation = observationFor(context, args.app_ref);
      if (!observation) throw new CuaRuntimeError("element_unavailable", "Call get_app_state before scrolling.");
      const target = parseTarget(args.target, "target");
      const direction = String(args.scroll_direction ?? "down").toLowerCase();
      const amount = Math.max(1, Math.min(100, Number(args.scroll_amount ?? 1) || 1));
      const pixels = Math.round(amount * 320);
      const delta = direction === "down" || direction === "right" ? -pixels : pixels;
      let point;
      if (target.type === "coordinate") point = coordinateFromFrame(observation, target);
      else {
        const element = elementOf(observation, target.index);
        const centre = await actOnElement(observation, element, "center");
        if (!Array.isArray(centre.position) || !Array.isArray(centre.size)) {
          throw new CuaRuntimeError("element_unavailable", "The element has no scrollable bounds.");
        }
        point = { x: centre.position[0] + centre.size[0] / 2, y: centre.position[1] + centre.size[1] / 2 };
      }
      const vertical = direction === "up" || direction === "down";
      await dispatchPointer(observation, { kind: "scroll", point, dy: vertical ? delta : 0, dx: vertical ? 0 : delta });
      return {};
    },

    async typeText(context, args) {
      const observation = observationFor(context, args.app_ref);
      if (!observation) throw new CuaRuntimeError("element_unavailable", "Call get_app_state before typing.");
      const text = String(args.text ?? "");
      if (/[^\x00-\x7F]/u.test(text)) {
        await activate(observation);
        await copyToClipboard(text);
        await jxa(PRESS_KEY, {
          ref: { pid: observation.app.pid },
          key: "v",
          modifiers: ["command"],
          codes: KEY_CODES,
        });
        return {};
      }
      const result = await jxa(TYPE_TEXT, { ref: { pid: observation.app.pid }, text });
      if (!result?.ok) throw new CuaRuntimeError("internal", "typing failed");
      return {};
    },

    async pressKey(context, args) {
      const observation = observationFor(context, args.app_ref);
      if (!observation) throw new CuaRuntimeError("element_unavailable", "Call get_app_state before pressing keys.");
      const chord = parseKeyChord(args.text);
      const modifiers = chord.modifiers.map((modifier) =>
        modifier === "cmd" ? "command" : modifier === "ctrl" ? "control" : modifier === "alt" ? "option" : modifier,
      );
      const result = await jxa(PRESS_KEY, {
        ref: { pid: observation.app.pid },
        key: chord.key,
        modifiers,
        codes: KEY_CODES,
      });
      if (!result?.ok) throw new CuaRuntimeError("internal", "key press failed");
      return {};
    },

    async setValue(context, args) {
      const observation = observationFor(context, args.app_ref);
      if (!observation) throw new CuaRuntimeError("element_unavailable", "Call get_app_state before setting a value.");
      const target = parseTarget(args.target, "target");
      if (target.type !== "element") {
        throw new CuaRuntimeError("invalid_request", "set_value needs an element index, not a coordinate.");
      }
      const element = elementOf(observation, target.index);
      const value = String(args.value ?? "");
      try {
        await actOnElement(observation, element, "set-value", { value });
        return {};
      } catch {
        // Fall back to focus + select-all + type.
        await actOnElement(observation, element, "focus");
        await jxa(PRESS_KEY, {
          ref: { pid: observation.app.pid },
          key: "a",
          modifiers: ["command"],
          codes: KEY_CODES,
        });
        const result = await jxa(TYPE_TEXT, { ref: { pid: observation.app.pid }, text: value });
        if (!result?.ok) throw new CuaRuntimeError("not_settable", "This element does not accept a value.");
        return {};
      }
    },

    async selectText(context, args) {
      const observation = observationFor(context, args.app_ref);
      if (!observation) throw new CuaRuntimeError("element_unavailable", "Call get_app_state before selecting text.");
      const target = parseTarget(args.target, "target");
      if (target.type !== "element") {
        throw new CuaRuntimeError("invalid_request", "select_text needs an element index.");
      }
      const element = elementOf(observation, target.index);
      const range = Array.isArray(args.text_range)
        ? args.text_range
        : args.text_range && typeof args.text_range === "object"
          ? [args.text_range.start ?? 0, args.text_range.length ?? 0]
          : [0, String(element.value ?? "").length];
      await actOnElement(observation, element, "select-text", { range });
      return {};
    },

    async performAction(context, args) {
      const observation = observationFor(context, args.app_ref);
      if (!observation) throw new CuaRuntimeError("element_unavailable", "Call get_app_state before acting.");
      const target = parseTarget(args.target, "target");
      if (target.type !== "element") {
        throw new CuaRuntimeError("invalid_request", "perform_action needs an element index.");
      }
      const action = String(args.action ?? "");
      if (!action) throw new CuaRuntimeError("action_unavailable", "perform_action needs an action name.");
      const element = elementOf(observation, target.index);
      await actOnElement(observation, element, "perform", { name: action });
      return {};
    },

    async paste(context, args) {
      const observation = observationFor(context, args.app_ref);
      if (!observation) throw new CuaRuntimeError("element_unavailable", "Call get_app_state before pasting.");
      await activate(observation);
      await copyToClipboard(String(args.text ?? ""));
      const result = await jxa(PRESS_KEY, {
        ref: { pid: observation.app.pid },
        key: "v",
        modifiers: ["command"],
        codes: KEY_CODES,
      });
      if (!result?.ok) throw new CuaRuntimeError("internal", "paste failed");
      return {};
    },

    async requestAccess() {
      const accessibility = await permissionState("accessibility");
      const screenRecording = await permissionState("screen_recording");
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              ready: accessibility === "granted",
              accessibility,
              screenRecording,
              message:
                accessibility === "granted"
                  ? "Accessibility is granted. Screen Recording is only needed for screenshots."
                  : "Grant Accessibility to ZCode in System Settings › Privacy & Security › Accessibility.",
            }),
          },
        ],
      };
    },

    async stopComputerControl(context) {
      const session = sessionOf(context);
      session.observations.clear();
      return {};
    },

    async closeSession(context) {
      sessions.delete(context.sessionId);
    },

    async dispose() {
      disposed = true;
      sessions.clear();
    },
  };
}
