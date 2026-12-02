/**
 * Linux backend for the open Computer Use runtime.
 *
 * AT-SPI discovers apps and exposes accessible actions on X11 and Wayland.
 * X11 uses xdotool/wmctrl for physical input and ImageMagick for capture.
 * Wayland can observe accessible apps and use grim with compatible compositors.
 */
import { readFile } from "node:fs/promises";
import { commandExists, copyToClipboard, run, withScratchRaster } from "./exec.js";
import { CuaRuntimeError } from "./result.js";
import {
  attachPngFrame,
  classifyScreenCaptureFailure,
  coordinateFromFrame,
  findObservation,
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
    if name and not pid:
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

if mode == "list_apps":
    result = []
    for app in apps:
        pid = safe(lambda: app.get_process_id(), 0)
        windows = windows_of(app)
        if pid > 0 and windows:
            active = any(safe(lambda: window.getState().contains(pyatspi.STATE_ACTIVE), False)
                         for window in windows)
            result.append({"pid": pid, "name": safe(lambda: app.name, ""), "active": active})
    print(json.dumps({"apps": result}))
    sys.exit(0)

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
        print(json.dumps({"noWindow": True}))
        sys.exit(0)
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
    index = payload.get("windowIndex") or 0
    window = windows[index] if index < len(windows) else None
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
  if (desktopSession() === "headless") {
    throw new CuaRuntimeError("cua_unavailable", "Linux Computer Use needs a graphical X11 or Wayland session.");
  }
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

function desktopSession() {
  const wayland = (process.env.XDG_SESSION_TYPE ?? "").toLowerCase() === "wayland" ||
    Boolean(process.env.WAYLAND_DISPLAY);
  if (wayland) return process.env.DISPLAY ? "wayland-with-xwayland" : "wayland";
  return process.env.DISPLAY ? "x11" : "headless";
}

async function listWmctrlWindows() {
  if (!(await commandExists("wmctrl"))) {
    throw new CuaRuntimeError("cua_unavailable", "Install wmctrl to address app windows on X11.");
  }
  const result = await run("wmctrl", ["-lp"], { timeoutMs: 10_000 });
  if (result.code !== 0) {
    throw new CuaRuntimeError("cua_unavailable", result.stderr.trim() || "wmctrl failed");
  }
  return result.stdout.split(/\r?\n/u).flatMap((line) => {
    const [windowId, , pid, , ...title] = line.trim().split(/\s+/u);
    return /^0x[0-9a-f]+$/iu.test(windowId) && Number(pid) > 0
      ? [{ id: windowId, pid: Number(pid), title: title.join(" ") }]
      : [];
  });
}

async function listApps() {
  const inventory = await pyAtSpi({ mode: "list_apps" });
  return inventory.apps ?? [];
}

async function resolveApp(ref) {
  if (ref.pid) return { pid: ref.pid, name: ref.name };
  const wanted = (ref.name ?? ref.bundle_id ?? "").toLowerCase();
  const match = (apps) => apps.find((app) => app.name.toLowerCase() === wanted);
  let app = match(await listApps());
  if (!app && wanted && await commandExists("gtk-launch")) {
    const launched = await run("gtk-launch", ["--", ref.name ?? ref.bundle_id], { timeoutMs: 10_000 });
    if (launched.code === 0) {
      // gtk-launch returns before the client registers on the AT-SPI bus.
      for (let attempt = 0; attempt < 8 && !app; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 150));
        app = match(await listApps());
      }
    }
  }
  if (app) return app;
  throw new CuaRuntimeError(
    "launch_failed",
    `target app is not running, and no registered application matched ${JSON.stringify(wanted)}.`,
  );
}

export function createLinuxBackend() {
  const sessions = new Map();
  const serial = { value: 0 };

  const sessionOf = (context) => {
    let session = sessions.get(context.sessionId);
    if (!session) {
      session = { observations: new Map() };
      sessions.set(context.sessionId, session);
    }
    return session;
  };

  async function observe(args) {
    const ref = parseAppRef(args.app_ref);
    const app = await resolveApp(ref);
    const windowIndex = resolveWindowIndex(ref.window_id);
    const payload = await pyAtSpi({
      mode: "observe",
      pid: app.pid,
      name: app.name,
      windowIndex,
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
      windowIndex,
      stateId: makeStateId("linux", app.pid, windowIndex, nextSerial(serial)),
      frameId: makeStateId("frame", app.pid, windowIndex, nextSerial(serial)),
      origin: bounds ? [bounds[0], bounds[1]] : [0, 0],
      size: bounds ? [bounds[2], bounds[3]] : [0, 0],
      scale: 1,
      truncated: payload.truncated === true,
    };
    return observation;
  }

  const observationFor = (context, appRef) =>
    findObservation(sessionOf(context).observations.values(), parseAppRef(appRef));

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
      windowIndex: observation.windowIndex,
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

  async function activateX11(observation) {
    if (desktopSession() !== "x11") {
      throw new CuaRuntimeError(
        "unimplemented",
        "This Wayland session supports accessible element actions. Physical pointer and keyboard input require an X11 session.",
      );
    }
    if (!(await commandExists("xdotool"))) {
      throw new CuaRuntimeError("cua_unavailable", "Install xdotool to send app input on X11.");
    }
    const windows = (await listWmctrlWindows()).filter(({ pid }) => pid === observation.app.pid);
    const matching = windows.filter(({ title }) => title === observation.window.title);
    const window = matching.length === 1 ? matching[0] : windows.length === 1 ? windows[0] : undefined;
    if (!window) {
      throw new CuaRuntimeError("element_unavailable", "The observed app window could not be matched to a unique X11 window.");
    }
    await xdotool(["windowactivate", "--sync", window.id]);
  }

  async function clickPoint(observation, point, button, count) {
    await activateX11(observation);
    await xdotool([
      "mousemove",
      "--sync",
      String(Math.round(point.x)),
      String(Math.round(point.y)),
      "click",
      "--repeat",
      String(count),
      button === "right" ? "3" : button === "middle" ? "2" : "1",
    ]);
  }

  async function screenshot(observation) {
    const [x, y] = observation.origin;
    const [width, height] = observation.size;
    if (width <= 0 || height <= 0) return { reason: "AT-SPI returned no drawable window bounds" };
    const x11 = desktopSession() === "x11";
    const command = x11 ? "import" : "grim";
    if (!(await commandExists(command))) {
      return { reason: x11 ? "install ImageMagick to capture windows on X11" : "grim is unavailable for this Wayland compositor" };
    }
    return withScratchRaster(async (file) => {
      const geometry = x11
        ? `${width}x${height}${x >= 0 ? "+" : ""}${x}${y >= 0 ? "+" : ""}${y}`
        : `${x},${y} ${width}x${height}`;
      const args = x11
        ? ["-window", "root", "-crop", geometry, file]
        : ["-g", geometry, file];
      if (x11) await activateX11(observation);
      const result = await run(command, args, { timeoutMs: 20_000 });
      if (result.code !== 0) return { reason: classifyScreenCaptureFailure(result.stderr) };
      try {
        return { bytes: await readFile(file), actionable: x11 };
      } catch {
        return { reason: "screen capture returned no image" };
      }
    }).catch((error) => ({ reason: error instanceof Error ? error.message : String(error) }));
  }

  return {
    platform: "linux",

    async listApps() {
      const apps = await listApps();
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
      const observation = await observe(args);
      let shot;
      if (args.include_screenshot) shot = await screenshot(observation);
      const text = formatAxTree(
        `${observation.app.name} (${observation.app.pid})`,
        observation.window?.title || "Untitled",
        observation.elements,
      );
      const content = [{ type: "text", text }];
      const hasImage = Boolean(shot?.bytes && attachPngFrame(content, observation, shot.bytes, shot.actionable));
      const reason = shot?.reason ?? "screen capture returned an invalid image";
      if (args.include_screenshot && !hasImage) content.push({ type: "text", text: `[screenshot unavailable: ${reason}]` });
      rememberObservation(sessionOf(context).observations, observation, args.include_screenshot);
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
          ...(hasImage ? { frame_id: observation.frameId, scale: observation.scale } : {}),
          ...(args.include_screenshot && !hasImage ? { non_actionable_reason: reason } : {}),
        },
      };
    },

    async leftClick(context, args) {
      const observation = observationFor(context, args.app_ref);
      if (!observation) throw new CuaRuntimeError("element_unavailable", "Call get_app_state first.");
      const target = parseTarget(args.target, "target");
      const button = args.mouse_button === "right" ? "right" : args.mouse_button === "middle" ? "middle" : "left";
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
            { x: bounds[0] + bounds[2] / 2, y: bounds[1] + bounds[3] / 2 },
            button,
            count,
          );
          return {};
        }
      }
      await clickPoint(observation, coordinateFromFrame(observation, target), button, count);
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
      const start = coordinateFromFrame(observation, from);
      const end = coordinateFromFrame(observation, to);
      await activateX11(observation);
      await xdotool(["mousemove", "--sync", String(start.x), String(start.y), "mousedown", "1"]);
      try {
        await xdotool(["mousemove", "--sync", String(end.x), String(end.y)]);
      } finally {
        await xdotool(["mouseup", "1"]);
      }
      return {};
    },

    async scroll(context, args) {
      const observation = observationFor(context, args.app_ref);
      if (!observation) throw new CuaRuntimeError("element_unavailable", "Call get_app_state before scrolling.");
      const target = parseTarget(args.target, "target");
      const direction = String(args.scroll_direction ?? "down").toLowerCase();
      const amount = Math.max(1, Math.min(100, Number(args.scroll_amount ?? 1) || 1));
      let point;
      if (target.type === "coordinate") point = coordinateFromFrame(observation, target);
      else {
        const centre = await act(observation, elementOf(observation, target.index), "center");
        if (!Array.isArray(centre.bounds)) throw new CuaRuntimeError("element_unavailable", "No element bounds.");
        point = {
          x: centre.bounds[0] + centre.bounds[2] / 2,
          y: centre.bounds[1] + centre.bounds[3] / 2,
        };
      }
      await activateX11(observation);
      const button =
        direction === "down" ? "5" : direction === "up" ? "4" : direction === "left" ? "6" : "7";
      await xdotool([
        "mousemove",
        "--sync",
        String(Math.round(point.x)),
        String(Math.round(point.y)),
      ]);
      await xdotool(["click", "--repeat", String(amount), button]);
      return {};
    },

    async typeText(context, args) {
      const observation = observationFor(context, args.app_ref);
      if (!observation) throw new CuaRuntimeError("element_unavailable", "Call get_app_state before typing.");
      await activateX11(observation);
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
      await activateX11(observation);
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
      await activateX11(observation);
      await copyToClipboard(String(args.text ?? ""));
      await xdotool(["key", "--clearmodifiers", "ctrl+v"]);
      return {};
    },

    async requestAccess() {
      const session = desktopSession();
      if (session === "headless") {
        throw new CuaRuntimeError("cua_unavailable", "Linux Computer Use needs a graphical X11 or Wayland session.");
      }
      await listApps();
      const x11 = session === "x11";
      const physicalInput = x11 && await commandExists("xdotool") && await commandExists("wmctrl");
      const screenshotProvider = await commandExists(x11 ? "import" : "grim");
      const message = x11
        ? "X11 input uses xdotool and wmctrl. Install ImageMagick for screenshots."
        : "Wayland supports AT-SPI actions and optional grim screenshots. Global pointer and keyboard input require X11.";
      return {
        content: [{ type: "text", text: JSON.stringify({
          ready: true,
          session,
          accessibility: "granted",
          physicalInput,
          screenshotProvider,
          message,
        }) }],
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
      sessions.clear();
    },
  };
}
