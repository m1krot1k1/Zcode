/**
 * Linux backend for the open Computer Use runtime.
 *
 * X11 uses xdotool/wmctrl for input and window discovery, AT-SPI (pyatspi) for
 * the accessibility tree, and ImageMagick/gnome-screenshot for pixels. Wayland
 * sessions use grim for screenshots and ydotool when its daemon is available;
 * X11-only tools are reported as unavailable instead of silently failing.
 *
 * This backend depends on distribution packages rather than npm native modules:
 * xdotool, wmctrl, python3-pyatspi, imagemagick (or grim/gnome-screenshot).
 */
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commandExists, copyToClipboard, run } from "./exec.js";
import { CuaRuntimeError } from "./result.js";
import {
  classifyScreenCaptureFailure,
  formatAxTree,
  kindForRole,
  makeStateId,
  nextSerial,
  parseAppRef,
  parseKeyChord,
  parseTarget,
} from "./tools.js";

const PY_AT_SPI = String.raw`
import json, sys
try:
    import pyatspi
except Exception as error:
    print(json.dumps({"unavailable": True, "reason": str(error)}))
    sys.exit(0)

payload = json.loads(sys.argv[1])
mode = payload.get("mode", "observe")

desktop = pyatspi.Registry.getDesktop(0)
apps = [app for app in desktop if app is not None]

def safe(fn, fallback):
    try:
        value = fn()
        return fallback if value is None else value
    except Exception:
        return fallback

def app_for(pid, name):
    for app in apps:
        try:
            if pid and app.get_process_id() == pid:
                return app
        except Exception:
            pass
    if name:
        lowered = name.lower()
        for app in apps:
            try:
                if (app.name or "").lower() == lowered:
                    return app
            except Exception:
                pass
    return None

def windows_of(app):
    out = []
    for child in app:
        try:
            role = child.getRoleName()
        except Exception:
            continue
        if role in ("frame", "dialog", "window", "alert"):
            out.append(child)
    return out

if mode == "list_windows":
    app = app_for(payload.get("pid"), payload.get("name"))
    if app is None:
        print(json.dumps({"notRunning": True}))
        sys.exit(0)
    windows = []
    for index, window in enumerate(windows_of(app)):
        try:
            name = window.name or ""
        except Exception:
            name = ""
        windows.append({"window_id": "win-%d" % index, "index": index, "title": name})
    print(json.dumps({"windows": windows}))
    sys.exit(0)

if mode == "observe":
    app = app_for(payload.get("pid"), payload.get("name"))
    if app is None:
        print(json.dumps({"notRunning": True}))
        sys.exit(0)
    windows = windows_of(app)
    if not windows:
        print(json.dumps({"app": {"pid": payload.get("pid"), "name": payload.get("name")}, "windows": [], "noWindow": True}))
        sys.exit(0)
    requested = payload.get("windowIndex") or 0
    if requested >= len(windows):
        requested = 0
    window = windows[requested]
    elements = []
    truncated = False

    def walk(node, depth, path):
        global truncated
        if len(elements) >= 450 or depth > 14:
            truncated = True
            return
        children = safe(lambda: list(node), [])
        for index, child in enumerate(children):
            if len(elements) >= 450:
                truncated = True
                return
            child_path = path + [index]
            role = safe(lambda: child.getRoleName(), "unknown")
            name = safe(lambda: child.name, "")
            value = ""
            try:
                text = child.queryText()
                value = text.getText(0, -1)
            except Exception:
                try:
                    value = str(child.queryValue().currentValue)
                except Exception:
                    value = ""
            actions = []
            try:
                action = child.queryAction()
                actions = [action.getName(i) for i in range(action.nActions)]
            except Exception:
                pass
            bounds = None
            try:
                extents = child.queryComponent().getExtents(pyatspi.DESKTOP_COORDS)
                bounds = [extents.x, extents.y, extents.width, extents.height]
            except Exception:
                pass
            elements.append({
                "index": len(elements),
                "role": role,
                "title": name,
                "value": value if isinstance(value, str) else str(value),
                "actions": actions,
                "bounds": bounds,
                "depth": depth,
                "path": child_path,
            })
            walk(child, depth + 1, child_path)

    walk(window, 1, [])
    bounds = None
    try:
        extents = window.queryComponent().getExtents(pyatspi.DESKTOP_COORDS)
        bounds = [extents.x, extents.y, extents.width, extents.height]
    except Exception:
        pass
    print(json.dumps({
        "app": {"pid": payload.get("pid"), "name": payload.get("name") or app.name},
        "window": {"window_id": "win-%d" % requested, "index": requested, "title": window.name or "", "bounds": bounds},
        "elements": elements,
        "truncated": truncated,
    }))
    sys.exit(0)

if mode == "act":
    app = app_for(payload.get("pid"), payload.get("name"))
    if app is None:
        print(json.dumps({"notFound": True, "notRunning": True}))
        sys.exit(0)
    windows = windows_of(app)
    window = windows[payload.get("windowIndex") or 0] if windows else None
    if window is None:
        print(json.dumps({"notFound": True, "noWindow": True}))
        sys.exit(0)
    node = window
    for step in payload.get("path", []):
        children = safe(lambda: list(node), [])
        if step >= len(children):
            print(json.dumps({"notFound": True}))
            sys.exit(0)
        node = children[step]
    action = payload.get("action")
    if action == "center":
        try:
            extents = node.queryComponent().getExtents(pyatspi.DESKTOP_COORDS)
            print(json.dumps({"bounds": [extents.x, extents.y, extents.width, extents.height]}))
        except Exception:
            print(json.dumps({"notFound": True}))
        sys.exit(0)
    if action == "focus":
        try:
            node.queryComponent().grabFocus()
            print(json.dumps({"ok": True}))
        except Exception:
            print(json.dumps({"ok": False, "reason": "not_settable"}))
        sys.exit(0)
    if action == "press":
        try:
            component = node.queryAction()
            index = 0
            for i in range(component.nActions):
                if component.getName(i).lower() in ("click", "press", "activate"):
                    index = i
                    break
            component.doAction(index)
            print(json.dumps({"ok": True}))
        except Exception:
            print(json.dumps({"ok": False, "reason": "action_unavailable"}))
        sys.exit(0)
    if action == "perform":
        try:
            component = node.queryAction()
            wanted = payload.get("name")
            for i in range(component.nActions):
                if component.getName(i) == wanted:
                    component.doAction(i)
                    print(json.dumps({"ok": True}))
                    sys.exit(0)
        except Exception:
            pass
        print(json.dumps({"ok": False, "reason": "action_unavailable"}))
        sys.exit(0)
    if action == "set-value":
        try:
            node.queryEditableText().setTextContents(payload.get("value", ""))
            print(json.dumps({"ok": True}))
        except Exception:
            print(json.dumps({"ok": False, "reason": "not_settable"}))
        sys.exit(0)
    if action == "select-text":
        try:
            start, length = payload.get("range", [0, 0])
            node.queryText().setSelection(int(start), int(start) + int(length))
            print(json.dumps({"ok": True}))
        except Exception:
            print(json.dumps({"ok": False, "reason": "not_selectable"}))
        sys.exit(0)
    print(json.dumps({"ok": False, "reason": "invalid_request"}))
    sys.exit(0)

print(json.dumps({"ok": False, "reason": "invalid_mode"}))
`;

async function pyAtSpi(payload) {
  const encoded = JSON.stringify(payload);
  const result = await run("python3", ["-c", PY_AT_SPI, encoded], { timeoutMs: 25_000 });
  if (result.code !== 0) {
    throw new CuaRuntimeError("cua_unavailable", result.stderr.trim() || "AT-SPI query failed");
  }
  const text = result.stdout.trim();
  if (!text) throw new CuaRuntimeError("cua_unavailable", "AT-SPI returned no data");
  let parsed;
  try {
    parsed = JSON.parse(text.split(/\r?\n/u).at(-1));
  } catch {
    throw new CuaRuntimeError("cua_unavailable", "AT-SPI returned invalid JSON");
  }
  if (parsed.unavailable) {
    throw new CuaRuntimeError(
      "cua_unavailable",
      `The Linux accessibility tree needs python3-pyatspi: ${parsed.reason}`,
    );
  }
  return parsed;
}

function sessionType() {
  return (process.env.XDG_SESSION_TYPE ?? "").toLowerCase();
}

function isWayland() {
  return sessionType() === "wayland" || Boolean(process.env.WAYLAND_DISPLAY);
}

async function listWmctrlWindows() {
  if (!(await commandExists("wmctrl"))) {
    throw new CuaRuntimeError(
      "cua_unavailable",
      "Linux Computer Use needs wmctrl for window discovery (install the wmctrl package).",
    );
  }
  const result = await run("wmctrl", ["-lp"], { timeoutMs: 10_000 });
  if (result.code !== 0) {
    throw new CuaRuntimeError("cua_unavailable", result.stderr.trim() || "wmctrl failed");
  }
  return result.stdout
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [windowId, desktop, pid, host, ...title] = line.split(/\s+/u);
      return {
        window_id: windowId,
        desktop,
        pid: Number(pid),
        host,
        title: title.join(" "),
      };
    })
    .filter((entry) => Number.isInteger(entry.pid) && entry.pid > 0);
}

async function processName(pid) {
  const result = await run("ps", ["-p", String(pid), "-o", "comm="], { timeoutMs: 5_000 });
  return result.code === 0 ? result.stdout.trim() : "";
}

async function resolveApp(ref) {
  if (Number.isInteger(ref.pid) && ref.pid > 0) {
    return { pid: ref.pid, name: ref.name ?? (await processName(ref.pid)) };
  }
  const windows = await listWmctrlWindows();
  const wanted = (ref.name ?? ref.bundle_id ?? "").toLowerCase();
  for (const window of windows) {
    const name = await processName(window.pid);
    if (name.toLowerCase() === wanted || window.title.toLowerCase().includes(wanted)) {
      return { pid: window.pid, name };
    }
  }
  if (wanted) {
    for (const candidate of ["gtk-launch", "gio"]) {
      if (!(await commandExists(candidate))) continue;
      const args = candidate === "gtk-launch" ? [wanted] : ["open", wanted];
      const launched = await run(candidate, args, { timeoutMs: 10_000 });
      if (launched.code === 0) {
        await new Promise((resolve) => setTimeout(resolve, 1200));
        const retry = await listWmctrlWindows();
        for (const window of retry) {
          const name = await processName(window.pid);
          if (name.toLowerCase() === wanted || window.title.toLowerCase().includes(wanted)) {
            return { pid: window.pid, name };
          }
        }
      }
    }
  }
  throw new CuaRuntimeError(
    "launch_failed",
    `target app is not running, and no installed application matched ${JSON.stringify(wanted)}.`,
  );
}

async function requireXdotool() {
  if (isWayland()) {
    if (await commandExists("ydotool")) return "ydotool";
    throw new CuaRuntimeError(
      "cua_unavailable",
      "Wayland Computer Use needs ydotool with its daemon running; install it or switch to an X11 session.",
    );
  }
  if (await commandExists("xdotool")) return "xdotool";
  throw new CuaRuntimeError(
    "cua_unavailable",
    "Linux Computer Use needs xdotool for input (install the xdotool package).",
  );
}

async function requireXdotoolX11(label) {
  if ((await requireXdotool()) === "ydotool") {
    throw new CuaRuntimeError(
      "unimplemented",
      `Wayland ${label} is not implemented yet; switch to an X11 session.`,
    );
  }
}

export function createLinuxBackend() {
  const sessions = new Map();
  const serial = { value: 0 };

  const sessionOf = (context) => {
    let session = sessions.get(context.sessionId);
    if (!session) {
      session = { observations: new Map(), last: undefined, stopped: false };
      sessions.set(context.sessionId, session);
    }
    return session;
  };

  async function observe(context, args) {
    const session = sessionOf(context);
    const ref = parseAppRef(args.app_ref);
    const app = await resolveApp(ref);
    const payload = await pyAtSpi({
      mode: "observe",
      pid: app.pid,
      name: app.name,
      windowIndex: 0,
    });
    if (payload.notRunning) throw new CuaRuntimeError("launch_failed", "target app is not running");
    if (payload.noWindow) {
      throw new CuaRuntimeError(
        "element_unavailable",
        `target app ${app.name} has no open window. Ask the user to open one.`,
      );
    }
    const bounds = payload.window?.bounds ?? null;
    const observation = {
      app: payload.app,
      window: payload.window,
      elements: payload.elements ?? [],
      stateId: makeStateId("linux", app.pid, 0, nextSerial(serial)),
      frameId: makeStateId("frame", app.pid, 0, nextSerial(serial)),
      origin: bounds ? [bounds[0], bounds[1]] : [0, 0],
      size: bounds ? [bounds[2], bounds[3]] : [0, 0],
      scale: 1,
      truncated: payload.truncated === true,
    };
    session.observations.set(`pid:${app.pid}`, observation);
    session.last = observation;
    return observation;
  }

  const observationFor = (context, appRef) => {
    const session = sessionOf(context);
    const ref = parseAppRef(appRef);
    if (ref.pid) return session.observations.get(`pid:${ref.pid}`) ?? session.last;
    return session.last;
  };

  const elementOf = (observation, index) => {
    const element = observation?.elements?.[index];
    if (!element) {
      throw new CuaRuntimeError(
        "element_unavailable",
        `Element index ${index} is not in the latest observation. Call get_app_state again.`,
      );
    }
    return element;
  };

  async function act(observation, element, action, extra = {}) {
    const payload = await pyAtSpi({
      mode: "act",
      pid: observation.app.pid,
      name: observation.app.name,
      windowIndex: 0,
      path: element.path,
      action,
      ...extra,
    });
    if (payload.notFound) throw new CuaRuntimeError("element_unavailable", "The element changed or disappeared.");
    if (!payload.ok) {
      const reason = payload.reason ?? "action_unavailable";
      throw new CuaRuntimeError(
        reason === "not_settable"
          ? "not_settable"
          : reason === "not_selectable"
            ? "not_selectable"
            : "action_unavailable",
        "The element does not support that action.",
      );
    }
    return payload;
  }

  async function xdotool(args) {
    const result = await run("xdotool", args, { timeoutMs: 15_000 });
    if (result.code !== 0) {
      throw new CuaRuntimeError("internal", result.stderr.trim() || "xdotool failed");
    }
    return result.stdout;
  }

  async function clickPoint(observation, x, y, button, count) {
    const tool = await requireXdotool();
    if (tool === "ydotool") {
      throw new CuaRuntimeError(
        "unimplemented",
        "Wayland pointer input is not implemented yet; switch to an X11 session for clicks.",
      );
    }
    const absoluteX = Math.round(observation.origin[0] + x);
    const absoluteY = Math.round(observation.origin[1] + y);
    await xdotool([
      "mousemove",
      "--sync",
      String(absoluteX),
      String(absoluteY),
      "click",
      "--repeat",
      String(count),
      button === "right" ? "3" : button === "middle" ? "2" : "1",
    ]);
  }

  async function screenshot(observation) {
    const directory = join(tmpdir(), "zcode-cua-frames");
    const file = join(directory, `${observation.frameId}.png`);
    await run("mkdir", ["-p", directory], { timeoutMs: 5_000 });
    const bounds = observation.size;
    const geometry = `${observation.origin[0]},${observation.origin[1]} ${bounds[0]}x${bounds[1]}`;
    if (isWayland() && (await commandExists("grim"))) {
      const result = await run("grim", ["-g", geometry, file], { timeoutMs: 20_000 });
      if (result.code !== 0) return { reason: classifyScreenCaptureFailure(result.stderr) };
    } else if (await commandExists("import")) {
      const result = await run("import", ["-window", "root", "-crop", `${bounds[0]}x${bounds[1]}+${observation.origin[0]}+${observation.origin[1]}`, file], {
        timeoutMs: 20_000,
      });
      if (result.code !== 0) return { reason: classifyScreenCaptureFailure(result.stderr) };
    } else if (await commandExists("gnome-screenshot")) {
      const result = await run("gnome-screenshot", ["-f", file], { timeoutMs: 20_000 });
      if (result.code !== 0) return { reason: classifyScreenCaptureFailure(result.stderr) };
      observation.origin = [0, 0];
    } else {
      return { reason: "no screenshot tool found (install imagemagick, grim or gnome-screenshot)" };
    }
    try {
      return { bytes: readFileSync(file), mimeType: "image/png" };
    } catch (error) {
      return { reason: error instanceof Error ? error.message : String(error) };
    }
  }

  return {
    platform: "linux",

    async listApps() {
      const windows = await listWmctrlWindows();
      const byPid = new Map();
      for (const window of windows) {
        if (byPid.has(window.pid)) continue;
        byPid.set(window.pid, {
          pid: window.pid,
          name: await processName(window.pid),
          bundle_id: null,
          active: false,
        });
      }
      const apps = [...byPid.values()];
      return { content: [{ type: "text", text: JSON.stringify(apps) }], structuredContent: { apps } };
    },

    async listWindows(_context, args) {
      const ref = parseAppRef(args.app_ref);
      const app = await resolveApp(ref);
      const payload = await pyAtSpi({ mode: "list_windows", pid: app.pid, name: app.name });
      if (payload.notRunning) throw new CuaRuntimeError("launch_failed", "target app is not running");
      return {
        content: [{ type: "text", text: JSON.stringify(payload.windows ?? []) }],
        structuredContent: { app, windows: payload.windows ?? [] },
      };
    },

    async getAppState(context, args) {
      const observation = await observe(context, args);
      let shot;
      if (args.include_screenshot) shot = await screenshot(observation);
      const text = formatAxTree(
        `${observation.app.name} (${observation.app.pid})`,
        observation.window?.title || "Untitled",
        observation.elements,
      );
      const content = [{ type: "text", text }];
      if (shot?.bytes) {
        content.push({ type: "image", data: shot.bytes.toString("base64"), mimeType: "image/png" });
        content.push({ type: "text", text: JSON.stringify({ image_ref: { frame_id: observation.frameId } }) });
      } else if (args.include_screenshot) {
        content.push({ type: "text", text: `[screenshot unavailable: ${shot?.reason ?? "unknown"}]` });
      }
      return {
        content,
        structuredContent: {
          state_id: observation.stateId,
          app: observation.app,
          window: observation.window,
          window_id: observation.window?.window_id ?? "win-0",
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
          ...(shot?.bytes ? { frame_id: observation.frameId, scale: 1 } : {}),
          ...(args.include_screenshot && !shot?.bytes ? { non_actionable_reason: shot?.reason } : {}),
        },
      };
    },

    async leftClick(context, args) {
      const observation = observationFor(context, args.app_ref);
      if (!observation) throw new CuaRuntimeError("element_unavailable", "Call get_app_state first.");
      const target = parseTarget(args.target, "target");
      const button = args.mouse_button === "right" ? "right" : "left";
      const count = Number.isInteger(args.click_count) ? Math.max(1, Math.min(3, args.click_count)) : 1;
      if (target.type === "element") {
        const element = elementOf(observation, target.index);
        try {
          await act(observation, element, "press");
          return {};
        } catch {
          const centre = await act(observation, element, "center");
          const bounds = centre.bounds;
          if (!Array.isArray(bounds)) throw new CuaRuntimeError("element_unavailable", "No element bounds.");
          await clickPoint(
            observation,
            bounds[0] - observation.origin[0] + bounds[2] / 2,
            bounds[1] - observation.origin[1] + bounds[3] / 2,
            button,
            count,
          );
          return {};
        }
      }
      await clickPoint(observation, target.x, target.y, button, count);
      return {};
    },

    async drag(context, args) {
      const observation = observationFor(context, args.app_ref);
      if (!observation) throw new CuaRuntimeError("element_unavailable", "Call get_app_state before dragging.");
      const from = parseTarget(args.from_target, "from_target");
      const to = parseTarget(args.to, "to");
      if (from.type !== "coordinate" || to.type !== "coordinate") {
        throw new CuaRuntimeError("unimplemented", "Use raster coordinates for dragging on Linux.");
      }
      await requireXdotoolX11("dragging");
      const x1 = Math.round(observation.origin[0] + from.x);
      const y1 = Math.round(observation.origin[1] + from.y);
      const x2 = Math.round(observation.origin[0] + to.x);
      const y2 = Math.round(observation.origin[1] + to.y);
      await xdotool(["mousemove", "--sync", String(x1), String(y1), "mousedown", "1"]);
      await xdotool(["mousemove", "--sync", String(x2), String(y2), "mouseup", "1"]);
      return {};
    },

    async scroll(context, args) {
      const observation = observationFor(context, args.app_ref);
      if (!observation) throw new CuaRuntimeError("element_unavailable", "Call get_app_state before scrolling.");
      const target = parseTarget(args.target, "target");
      const direction = String(args.scroll_direction ?? "down").toLowerCase();
      const amount = Math.max(1, Math.min(100, Number(args.scroll_amount ?? 1) || 1));
      let point;
      if (target.type === "coordinate") point = { x: target.x, y: target.y };
      else {
        const centre = await act(observation, elementOf(observation, target.index), "center");
        if (!Array.isArray(centre.bounds)) throw new CuaRuntimeError("element_unavailable", "No element bounds.");
        point = {
          x: centre.bounds[0] - observation.origin[0] + centre.bounds[2] / 2,
          y: centre.bounds[1] - observation.origin[1] + centre.bounds[3] / 2,
        };
      }
      if ((await requireXdotool()) === "ydotool") {
        throw new CuaRuntimeError(
          "unimplemented",
          "Wayland scrolling is not implemented yet; switch to an X11 session.",
        );
      }
      const button =
        direction === "down" ? "5" : direction === "up" ? "4" : direction === "left" ? "6" : "7";
      await xdotool([
        "mousemove",
        "--sync",
        String(Math.round(observation.origin[0] + point.x)),
        String(Math.round(observation.origin[1] + point.y)),
      ]);
      await xdotool(["click", "--repeat", String(amount), button]);
      return {};
    },

    async typeText(context, args) {
      const observation = observationFor(context, args.app_ref);
      if (!observation) throw new CuaRuntimeError("element_unavailable", "Call get_app_state before typing.");
      await requireXdotoolX11("typing");
      await xdotool(["type", "--clearmodifiers", "--delay", "10", "--", String(args.text ?? "")]);
      return {};
    },

    async pressKey(context, args) {
      const observation = observationFor(context, args.app_ref);
      if (!observation) throw new CuaRuntimeError("element_unavailable", "Call get_app_state before pressing keys.");
      const chord = parseKeyChord(args.text);
      const keyMap = {
        enter: "Return",
        esc: "Escape",
        tab: "Tab",
        space: "space",
        backspace: "BackSpace",
        delete: "Delete",
        up: "Up",
        down: "Down",
        left: "Left",
        right: "Right",
        home: "Home",
        end: "End",
        pageup: "Page_Up",
        pagedown: "Page_Down",
      };
      const key = keyMap[chord.key] ?? chord.key;
      const combo = [...chord.modifiers.map((modifier) => (modifier === "cmd" ? "super" : modifier === "alt" ? "alt" : modifier)), key].join("+");
      await requireXdotoolX11("key presses");
      await xdotool(["key", "--clearmodifiers", combo]);
      return {};
    },

    async setValue(context, args) {
      const observation = observationFor(context, args.app_ref);
      if (!observation) throw new CuaRuntimeError("element_unavailable", "Call get_app_state first.");
      const target = parseTarget(args.target, "target");
      if (target.type !== "element") throw new CuaRuntimeError("invalid_request", "set_value needs an element index.");
      await act(observation, elementOf(observation, target.index), "set-value", {
        value: String(args.value ?? ""),
      });
      return {};
    },

    async selectText(context, args) {
      const observation = observationFor(context, args.app_ref);
      if (!observation) throw new CuaRuntimeError("element_unavailable", "Call get_app_state first.");
      const target = parseTarget(args.target, "target");
      if (target.type !== "element") throw new CuaRuntimeError("invalid_request", "select_text needs an element.");
      const range = Array.isArray(args.text_range)
        ? args.text_range
        : args.text_range && typeof args.text_range === "object"
          ? [args.text_range.start ?? 0, args.text_range.length ?? 0]
          : [
              0,
              String(elementOf(observation, target.index).value ?? "").length,
            ];
      await act(observation, elementOf(observation, target.index), "select-text", { range });
      return {};
    },

    async performAction(context, args) {
      const observation = observationFor(context, args.app_ref);
      if (!observation) throw new CuaRuntimeError("element_unavailable", "Call get_app_state first.");
      const target = parseTarget(args.target, "target");
      if (target.type !== "element") throw new CuaRuntimeError("invalid_request", "perform_action needs an element.");
      await act(observation, elementOf(observation, target.index), "perform", {
        name: String(args.action ?? ""),
      });
      return {};
    },

    async paste(context, args) {
      const observation = observationFor(context, args.app_ref);
      if (!observation) throw new CuaRuntimeError("element_unavailable", "Call get_app_state before pasting.");
      await copyToClipboard(String(args.text ?? ""));
      await requireXdotoolX11("paste");
      await xdotool(["key", "--clearmodifiers", "ctrl+v"]);
      return {};
    },

    async requestAccess() {
      let accessibility = "unknown";
      try {
        await pyAtSpi({ mode: "list_windows", pid: process.pid });
        accessibility = "granted";
      } catch {
        accessibility = "denied";
      }
      let screenRecording = "unknown";
      try {
        const shot = await run("sh", ["-c", "command -v grim >/dev/null || command -v import >/dev/null || command -v gnome-screenshot >/dev/null"], { timeoutMs: 5_000 });
        screenRecording = shot.code === 0 ? "granted" : "denied";
      } catch {
        screenRecording = "denied";
      }
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              ready: accessibility === "granted",
              accessibility,
              screenRecording,
              message:
                "Linux Computer Use needs pyatspi for the accessibility tree and xdotool (X11) or ydotool (Wayland) for input.",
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
      sessions.clear();
    },
  };
}
