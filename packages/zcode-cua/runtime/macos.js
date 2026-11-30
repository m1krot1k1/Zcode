/**
 * macOS backend for the open Computer Use runtime.
 *
 * Accessibility work goes through `osascript -l JavaScript` (System Events), so
 * it works without an installed Helper and attributes TCC to the process that
 * spawned the agent. Mouse injection uses a tiny compiled Swift program because
 * AppleScript cannot drag or scroll reliably. Screenshots use `screencapture`
 * and need the Screen Recording permission; without it the accessibility tree
 * still works, and the screenshot failure is reported with a reason the model
 * can act on.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commandExists, copyToClipboard, run, runOsascript } from "./exec.js";
import { CuaRuntimeError } from "./result.js";
import {
  appRefLabel,
  classifyScreenCaptureFailure,
  formatAxTree,
  kindForRole,
  makeStateId,
  nextSerial,
  parseAppRef,
  parseKeyChord,
  parseTarget,
  truncate,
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
const windowIndex = windowFacts[requested] ? requested : 0;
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

const SWIFT_INPUT = `
import Foundation
import ApplicationServices
import CoreGraphics

let args = CommandLine.arguments
func num(_ index: Int) -> Double { Double(args[index]) ?? 0 }
if !AXIsProcessTrusted() {
  FileHandle.standardError.write(Data("accessibility permission is not granted\\n".utf8))
  exit(3)
}
func mouse(_ type: CGEventType, _ point: CGPoint, _ button: CGMouseButton) {
  CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: point, mouseButton: button)?.post(tap: .cghidEventTap)
}
let command = args.count > 1 ? args[1] : ""
switch command {
case "click":
  let point = CGPoint(x: num(2), y: num(3))
  let count = max(1, Int(args.count > 4 ? args[4] : "1") ?? 1)
  let buttonName = args.count > 5 ? args[5] : "left"
  let button: CGMouseButton = buttonName == "right" ? .right : (buttonName == "middle" ? .center : .left)
  let down: CGEventType = button == .right ? .rightMouseDown : (button == .center ? .otherMouseDown : .leftMouseDown)
  let up: CGEventType = button == .right ? .rightMouseUp : (button == .center ? .otherMouseUp : .leftMouseUp)
  for index in 1...count {
    mouse(.mouseMoved, point, button)
    mouse(down, point, button)
    mouse(up, point, button)
    if index < count { usleep(80_000) }
  }
case "drag":
  let from = CGPoint(x: num(2), y: num(3))
  let to = CGPoint(x: num(4), y: num(5))
  mouse(.mouseMoved, from, .left)
  mouse(.leftMouseDown, from, .left)
  let steps = 12
  for index in 1...steps {
    let t = Double(index) / Double(steps)
    let point = CGPoint(x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t)
    mouse(.leftMouseDragged, point, .left)
    usleep(15_000)
  }
  mouse(.leftMouseUp, to, .left)
case "scroll":
  let point = CGPoint(x: num(2), y: num(3))
  mouse(.mouseMoved, point, .left)
  let event = CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 2,
                      wheel1: Int32(num(4)), wheel2: Int32(num(5)), wheel3: 0)
  event?.post(tap: .cghidEventTap)
default:
  exit(2)
}
`;

function createInputHelper() {
  let compiling = null;
  const sourceHash = createHash("sha256").update(SWIFT_INPUT).digest("hex").slice(0, 16);
  const directory = join(tmpdir(), "zcode-cua-input");
  const binary = join(directory, `input-${process.arch}-${sourceHash}`);
  const source = join(directory, `input-${sourceHash}.swift`);
  return async function ensure() {
    if (existsSync(binary)) return binary;
    if (compiling) return compiling;
    compiling = (async () => {
      if (!(await commandExists("swiftc"))) {
        throw new CuaRuntimeError(
          "cua_unavailable",
          "swiftc is required for mouse input on macOS. Install the Xcode Command Line Tools.",
        );
      }
      mkdirSync(directory, { recursive: true });
      writeFileSync(source, SWIFT_INPUT, "utf8");
      const result = await run("swiftc", ["-O", "-o", binary, source], { timeoutMs: 120_000 });
      if (result.code !== 0) {
        throw new CuaRuntimeError(
          "cua_unavailable",
          `Could not compile the macOS input helper: ${truncate(result.stderr, 400)}`,
        );
      }
      return binary;
    })().finally(() => {
      compiling = null;
    });
    return compiling;
  };
}

function parseWindowIndex(windowId) {
  if (typeof windowId !== "string") return undefined;
  const match = /^win-(\d+)$/u.exec(windowId);
  return match ? Number(match[1]) : undefined;
}

function observationKey(app) {
  return app?.pid ? `pid:${app.pid}` : app?.bundle_id ? `bundle:${app.bundle_id}` : app?.name ? `name:${app.name}` : "last";
}

export function createMacosBackend(options = {}) {
  const ensureInput = createInputHelper();
  const sessions = new Map();
  const serial = { value: 0 };
  let disposed = false;

  const sessionOf = (context) => {
    let session = sessions.get(context.sessionId);
    if (!session) {
      session = { observations: new Map(), last: undefined, stopped: false };
      sessions.set(context.sessionId, session);
    }
    return session;
  };

  async function resolveProcess(ref) {
    const observed = await jxa(OBSERVE, { ref, windowIndex: 0 });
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

  async function observe(context, args) {
    const session = sessionOf(context);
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
    const windowIndex = parseWindowIndex(ref.window_id) ?? observed.windowIndex ?? 0;
    const stateId = makeStateId("mac", observed.app.pid, windowIndex, nextSerial(serial));
    const frameId = makeStateId("frame", observed.app.pid, windowIndex, nextSerial(serial));
    const key = observationKey(observed.app);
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
    session.observations.set(key, observation);
    session.last = observation;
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
    const session = sessionOf(context);
    const ref = parseAppRef(appRef);
    if (ref.pid) return session.observations.get(`pid:${ref.pid}`) ?? session.last;
    if (ref.bundle_id) return session.observations.get(`bundle:${ref.bundle_id}`) ?? session.last;
    if (ref.name) return session.observations.get(`name:${ref.name}`) ?? session.last;
    return session.last;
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

  async function clickPoint(observation, x, y, button, count, space = "pixels") {
    await activate(observation);
    const [ox, oy] = observation.origin;
    const scale = observation.scale || 1;
    const divisor = space === "points" ? 1 : scale;
    const absoluteX = Math.round(ox + x / divisor);
    const absoluteY = Math.round(oy + y / divisor);
    const binary = await ensureInput();
    const result = await run(binary, ["click", String(absoluteX), String(absoluteY), String(count), button], {
      timeoutMs: 10_000,
    });
    if (result.code === 3) {
      throw new CuaRuntimeError(
        "permission_denied",
        "Accessibility permission is not granted for synthetic mouse input.",
      );
    }
    if (result.code !== 0) {
      throw new CuaRuntimeError("internal", result.stderr || "mouse click failed");
    }
  }

  async function captureScreenshot(observation) {
    const [x, y] = observation.origin;
    const [width, height] = observation.size;
    if (!width || !height) return { reason: "window has no drawable size" };
    const directory = join(tmpdir(), "zcode-cua-frames");
    mkdirSync(directory, { recursive: true });
    const file = join(directory, `${observation.frameId}.png`);
    const rect = `${Math.round(x)},${Math.round(y)},${Math.round(width)},${Math.round(height)}`;
    const result = await run("screencapture", ["-x", "-R", rect, "-t", "png", file], {
      timeoutMs: 15_000,
    });
    if (result.code !== 0) {
      return { reason: classifyScreenCaptureFailure(result.stderr) };
    }
    try {
      const bytes = readFileSync(file);
      if (bytes.length < 1024) return { reason: "the captured raster was blank" };
      const scale = width > 0 ? Math.round((bytes.readUInt32BE(16) / width) * 100) / 100 : 1;
      if (scale > 0 && Number.isFinite(scale)) observation.scale = scale;
      return { bytes, mimeType: "image/png" };
    } catch (error) {
      return { reason: error instanceof Error ? error.message : String(error) };
    }
  }

  async function permissionState(kind) {
    if (kind === "accessibility") {
      const probe = await jxa(
        `JSON.stringify(Boolean(Application("System Events").processes().length > 0));`,
      );
      return probe === true ? "granted" : "denied";
    }
    const directory = join(tmpdir(), "zcode-cua-frames");
    mkdirSync(directory, { recursive: true });
    const result = await run(
      "screencapture",
      ["-x", "-R", "0,0,1,1", "-t", "png", join(directory, "probe.png")],
      { timeoutMs: 10_000 },
    );
    return result.code === 0 ? "granted" : "denied";
  }

  function stateResult(observation, screenshot, args) {
    const text = formatAxTree(
      `${observation.app.name} (${observation.app.bundle_id ?? observation.app.pid})`,
      `${observation.window.title || "Untitled"} [${observation.window.window_id}]`,
      observation.elements,
    );
    const content = [{ type: "text", text }];
    if (screenshot.bytes) {
      content.push({
        type: "image",
        data: screenshot.bytes.toString("base64"),
        mimeType: screenshot.mimeType,
      });
      content.push({ type: "text", text: JSON.stringify({ image_ref: { frame_id: observation.frameId } }) });
    } else if (args.include_screenshot) {
      content.push({
        type: "text",
        text: `[screenshot unavailable: ${screenshot.reason}]`,
      });
    }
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
      snapshot_mode: args.disable_diffing ? "full" : "full",
      ...(screenshot.bytes ? { frame_id: observation.frameId, scale: observation.scale } : {}),
      ...(args.include_screenshot && !screenshot.bytes
        ? { non_actionable_reason: screenshot.reason }
        : {}),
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
      const observation = await observe(context, args);
      const screenshot = args.include_screenshot
        ? await captureScreenshot(observation)
        : { reason: "screenshot was not requested" };
      return stateResult(observation, screenshot, args);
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
        await clickPoint(
          observation,
          position[0] - observation.origin[0] + size[0] / 2,
          position[1] - observation.origin[1] + size[1] / 2,
          button,
          count,
          "points",
        );
        return {};
      }
      await clickPoint(observation, target.x, target.y, button, count);
      return {};
    },

    async drag(context, args) {
      const observation = observationFor(context, args.app_ref);
      if (!observation) {
        throw new CuaRuntimeError("element_unavailable", "Call get_app_state before dragging.");
      }
      const from = parseTarget(args.from_target, "from_target");
      const to = parseTarget(args.to, "to");
      if (from.type !== "coordinate" || to.type !== "coordinate") {
        throw new CuaRuntimeError(
          "unimplemented",
          "Dragging by element index is not supported by the macOS backend yet; use [x, y] raster pixels.",
        );
      }
      await activate(observation);
      const [ox, oy] = observation.origin;
      const binary = await ensureInput();
      const result = await run(
        binary,
        [
          "drag",
          String(Math.round(ox + from.x / (observation.scale || 1))),
          String(Math.round(oy + from.y / (observation.scale || 1))),
          String(Math.round(ox + to.x / (observation.scale || 1))),
          String(Math.round(oy + to.y / (observation.scale || 1))),
        ],
        { timeoutMs: 15_000 },
      );
      if (result.code === 3) {
        throw new CuaRuntimeError("permission_denied", "Accessibility permission is not granted.");
      }
      if (result.code !== 0) throw new CuaRuntimeError("internal", result.stderr || "drag failed");
      return {};
    },

    async scroll(context, args) {
      const observation = observationFor(context, args.app_ref);
      if (!observation) {
        throw new CuaRuntimeError("element_unavailable", "Call get_app_state before scrolling.");
      }
      const target = parseTarget(args.target, "target");
      const direction = String(args.scroll_direction ?? "down").toLowerCase();
      const amount = Math.max(1, Math.min(100, Number(args.scroll_amount ?? 1) || 1));
      const pixels = Math.round(amount * 320);
      const delta =
        direction === "down" ? -pixels : direction === "up" ? pixels : direction === "right" ? -pixels : pixels;
      let x;
      let y;
      if (target.type === "coordinate") {
        x = target.x;
        y = target.y;
      } else {
        const element = elementOf(observation, target.index);
        const centre = await actOnElement(observation, element, "center");
        if (!Array.isArray(centre.position) || !Array.isArray(centre.size)) {
          throw new CuaRuntimeError("element_unavailable", "The element has no scrollable bounds.");
        }
        x = centre.position[0] - observation.origin[0] + centre.size[0] / 2;
        y = centre.position[1] - observation.origin[1] + centre.size[1] / 2;
      }
      await activate(observation);
      const [ox, oy] = observation.origin;
      const scale = observation.scale || 1;
      const divisor = target.type === "coordinate" ? scale : 1;
      const binary = await ensureInput();
      const vertical = direction === "up" || direction === "down";
      const result = await run(
        binary,
        [
          "scroll",
          String(Math.round(ox + x / divisor)),
          String(Math.round(oy + y / divisor)),
          String(vertical ? delta : 0),
          String(vertical ? 0 : delta),
        ],
        { timeoutMs: 10_000 },
      );
      if (result.code === 3) {
        throw new CuaRuntimeError("permission_denied", "Accessibility permission is not granted.");
      }
      if (result.code !== 0) throw new CuaRuntimeError("internal", result.stderr || "scroll failed");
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

    async requestAccess(context) {
      const session = sessionOf(context);
      session.stopped = false;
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
      session.stopped = true;
      session.observations.clear();
      session.last = undefined;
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
