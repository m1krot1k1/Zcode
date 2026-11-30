/** Pure helpers shared by every platform backend (unit-testable, no I/O). */

const ROLE_KIND = new Map([
  ["AXButton", "button"],
  ["AXTextField", "text_field"],
  ["AXTextArea", "text_area"],
  ["AXStaticText", "text"],
  ["AXCheckBox", "checkbox"],
  ["AXRadioButton", "radio"],
  ["AXPopUpButton", "popup_button"],
  ["AXMenuButton", "menu_button"],
  ["AXMenuItem", "menu_item"],
  ["AXMenu", "menu"],
  ["AXMenuBar", "menu_bar"],
  ["AXWindow", "window"],
  ["AXSheet", "sheet"],
  ["AXDialog", "dialog"],
  ["AXRow", "row"],
  ["AXColumn", "column"],
  ["AXCell", "cell"],
  ["AXTable", "table"],
  ["AXOutline", "outline"],
  ["AXList", "list"],
  ["AXScrollArea", "scroll_area"],
  ["AXScrollBar", "scroll_bar"],
  ["AXSlider", "slider"],
  ["AXProgressIndicator", "progress"],
  ["AXImage", "image"],
  ["AXLink", "link"],
  ["AXTabGroup", "tab_group"],
  ["AXRadioGroup", "radio_group"],
  ["AXToolbar", "toolbar"],
  ["AXGroup", "group"],
]);

export function kindForRole(role) {
  if (typeof role !== "string") return "element";
  return ROLE_KIND.get(role) ?? role.replace(/^AX/u, "").replace(/([a-z])([A-Z])/gu, "$1_$2").toLowerCase();
}

export function truncate(value, max) {
  const text = value == null ? "" : String(value);
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/** Element or raster target, matching the SDK's wire shapes. */
export function parseTarget(value, label = "target") {
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) {
    return { type: "element", index: value };
  }
  if (Array.isArray(value) && value.length === 2) {
    const [x, y] = value;
    if (Number.isInteger(x) && Number.isInteger(y) && x >= 0 && y >= 0) {
      return { type: "coordinate", x, y };
    }
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    if (value.type === "element" && Number.isInteger(value.index) && value.index >= 0) {
      return { type: "element", index: value.index };
    }
    if (
      value.type === "coordinate" &&
      Number.isInteger(value.x) &&
      Number.isInteger(value.y) &&
      value.x >= 0 &&
      value.y >= 0
    ) {
      return {
        type: "coordinate",
        x: value.x,
        y: value.y,
        ...(typeof value.frame_id === "string" ? { frame_id: value.frame_id } : {}),
      };
    }
  }
  throw new Error(`${label} must be an element index or an [x, y] raster pixel`);
}

export function parseAppRef(value) {
  if (value == null) return {};
  if (typeof value === "string") return { name: value };
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error("app_ref must be an object with name, bundle_id, pid or window_id");
  }
  const ref = {};
  for (const key of ["name", "bundle_id", "window_id"]) {
    if (typeof value[key] === "string" && value[key].trim()) ref[key] = value[key].trim();
  }
  if (Number.isInteger(value.pid) && value.pid > 0) ref.pid = value.pid;
  return ref;
}

export function appRefLabel(ref) {
  if (!ref || typeof ref !== "object") return "the app";
  return ref.name ?? ref.bundle_id ?? (ref.pid ? `pid ${ref.pid}` : "the app");
}

/**
 * Normalizes a key chord like `cmd+shift+s`, `ctrl+alt+delete` or `Enter`.
 * The backend turns this into its own native representation.
 */
export function parseKeyChord(raw) {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new Error("key expects a non-empty key or chord");
  }
  const parts = raw
    .split("+")
    .map((part) => part.trim())
    .filter(Boolean);
  const modifiers = [];
  let key;
  for (const part of parts) {
    const lower = part.toLowerCase();
    if (lower === "cmd" || lower === "command" || lower === "meta" || lower === "super") {
      if (!modifiers.includes("cmd")) modifiers.push("cmd");
    } else if (lower === "ctrl" || lower === "control") {
      if (!modifiers.includes("ctrl")) modifiers.push("ctrl");
    } else if (lower === "alt" || lower === "option" || lower === "opt") {
      if (!modifiers.includes("alt")) modifiers.push("alt");
    } else if (lower === "shift") {
      if (!modifiers.includes("shift")) modifiers.push("shift");
    } else if (key === undefined) {
      key = normalizeKeyName(part);
    } else {
      throw new Error(`key chord has more than one key: ${raw}`);
    }
  }
  if (!key) throw new Error(`key chord ${raw} has no key`);
  return { modifiers, key };
}

const KEY_ALIASES = new Map([
  ["return", "enter"],
  ["escape", "esc"],
  ["del", "delete"],
  ["backspace", "backspace"],
  ["page_up", "pageup"],
  ["page_down", "pagedown"],
  ["pgup", "pageup"],
  ["pgdn", "pagedown"],
  ["spacebar", "space"],
]);

function normalizeKeyName(key) {
  const lower = key.toLowerCase();
  if (KEY_ALIASES.has(lower)) return KEY_ALIASES.get(lower);
  if (/^f([1-9]|1[0-2])$/u.test(lower)) return lower;
  if (lower.length === 1) return lower;
  const known = new Set([
    "enter",
    "esc",
    "tab",
    "space",
    "backspace",
    "delete",
    "up",
    "down",
    "left",
    "right",
    "home",
    "end",
    "pageup",
    "pagedown",
  ]);
  return known.has(lower) ? lower : key;
}

/**
 * Compact accessibility text the model reads. Element indices are global in the
 * traversal order of one observation, so an action can address them later.
 */
export function formatAxTree(appLabel, windowLabel, elements) {
  const lines = [`Application: ${appLabel}`, `Window: ${windowLabel}`];
  for (const element of elements) {
    const indent = "  ".repeat(Math.min(element.depth ?? 0, 20));
    const title = element.title ? ` ${JSON.stringify(truncate(element.title, 160))}` : "";
    const value =
      element.value !== undefined && element.value !== null && element.value !== ""
        ? ` value=${JSON.stringify(truncate(element.value, 160))}`
        : "";
    const actions =
      Array.isArray(element.actions) && element.actions.length > 0
        ? ` actions=[${element.actions.join(", ")}]`
        : "";
    lines.push(`${indent}[${element.index}] ${element.role}${title}${value}${actions}`);
  }
  return lines.join("\n");
}

export function makeStateId(prefix, pid, windowIndex, serial) {
  return `${prefix}-${pid}-${windowIndex}-${serial.toString(36)}`;
}

export function classifyScreenCaptureFailure(stderr) {
  const text = typeof stderr === "string" ? stderr.trim() : "";
  if (/could not create image|not authorized|permission|denied/iu.test(text)) {
    return "screen recording permission is not granted";
  }
  return text || "screen capture failed";
}

export function nextSerial(counter) {
  counter.value += 1;
  return counter.value;
}
