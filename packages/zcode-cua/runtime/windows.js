/**
 * Windows backend for the open Computer Use runtime.
 *
 * Uses only built-in Windows components: UI Automation from .NET for the
 * accessibility tree and patterns, `System.Drawing` for screenshots, and
 * `user32` through P/Invoke for pointer input. No npm native dependency and no
 * separate helper process are required.
 */

const POWERSHELL = String.raw`
$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$raw = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:ZCODE_CUA_ARGS_B64))
$payload = $raw | ConvertFrom-Json
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class ZCodeInput {
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint dx, uint dy, int data, UIntPtr extra);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr handle);
}
"@
$AE = [System.Windows.Automation.AutomationElement]
$Scope = [System.Windows.Automation.TreeScope]
$Walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker

function Emit($value) { $value | ConvertTo-Json -Depth 10 -Compress; exit 0 }
function Fail($code, $message) { Emit @{ error = @{ code = $code; message = $message } } }

function FindWindowElement {
  $root = $AE::RootElement
  $pidCondition = New-Object System.Windows.Automation.PropertyCondition($AE::ProcessIdProperty, [int]$payload.pid)
  $element = $root.FindFirst($Scope::Children, $pidCondition)
  if ($null -eq $element) { return $null }
  if ($null -ne $payload.windowIndex) {
    $children = $element.FindAll($Scope::Children, [System.Windows.Automation.Condition]::TrueCondition)
    if ($children.Count -gt [int]$payload.windowIndex) { return $children[[int]$payload.windowIndex] }
  }
  return $element
}

function DescribeElement($element, $index, $depth, $path) {
  $type = "unknown"
  try { $type = $element.Current.ControlType.ProgrammaticName -replace "^ControlType\.", "" } catch {}
  $name = ""
  try { $name = $element.Current.Name } catch {}
  $value = ""
  try {
    $pattern = $element.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
    $value = $pattern.Current.Value
  } catch {}
  $actions = @()
  try { $null = $element.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern); $actions += "AXPress" } catch {}
  try { $null = $element.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern); $actions += "AXSelect" } catch {}
  try { $null = $element.GetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern); $actions += "AXToggle" } catch {}
  try { $null = $element.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern); $actions += "AXSetValue" } catch {}
  $rect = $null
  try { $r = $element.Current.BoundingRectangle; $rect = @([int]$r.X, [int]$r.Y, [int]$r.Width, [int]$r.Height) } catch {}
  return @{
    index = $index
    role = $type
    title = $name
    value = [string]$value
    actions = $actions
    bounds = $rect
    depth = $depth
    path = $path
  }
}

function ObserveWindow($element) {
  $elements = New-Object System.Collections.ArrayList
  $queue = New-Object System.Collections.Queue
  $queue.Enqueue(@{ element = $element; depth = 1; path = @() })
  while ($queue.Count -gt 0 -and $elements.Count -lt 450) {
    $item = $queue.Dequeue()
    $children = $item.element.FindAll($Scope::Children, [System.Windows.Automation.Condition]::TrueCondition)
    for ($i = 0; $i -lt $children.Count; $i++) {
      $child = $children[$i]
      $path = @($item.path) + $i
      [void]$elements.Add((DescribeElement $child $elements.Count $item.depth $path))
      if ($elements.Count -ge 450) { break }
      $queue.Enqueue(@{ element = $child; depth = $item.depth + 1; path = $path })
    }
  }
  return $elements
}

function WalkPath($root, $path) {
  $current = $root
  foreach ($step in $path) {
    $children = $current.FindAll($Scope::Children, [System.Windows.Automation.Condition]::TrueCondition)
    if ($children.Count -le [int]$step) { return $null }
    $current = $children[[int]$step]
  }
  return $current
}

function InvokeElement($element, $action) {
  if ($action -eq "press") {
    try { $pattern = $element.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern); $pattern.Invoke(); return $true } catch { return $false }
  }
  if ($action -eq "select") {
    try { $pattern = $element.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern); $pattern.Select(); return $true } catch { return $false }
  }
  if ($action -eq "toggle") {
    try { $pattern = $element.GetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern); $pattern.Toggle(); return $true } catch { return $false }
  }
  if ($action -eq "set-value") {
    try { $pattern = $element.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern); $pattern.SetValue([string]$payload.value); return $true } catch { return $false }
  }
  if ($action -eq "focus") {
    try { $element.SetFocus(); return $true } catch { return $false }
  }
  return $false
}

function MouseClick([int]$x, [int]$y, [string]$button, [int]$count) {
  [ZCodeInput]::SetCursorPos($x, $y) | Out-Null
  $down = 0x0002; $up = 0x0004
  if ($button -eq "right") { $down = 0x0008; $up = 0x0010 }
  for ($i = 0; $i -lt $count; $i++) {
    [ZCodeInput]::mouse_event($down, 0, 0, 0, [UIntPtr]::Zero)
    [ZCodeInput]::mouse_event($up, 0, 0, 0, [UIntPtr]::Zero)
    Start-Sleep -Milliseconds 80
  }
}

function SendKeysText([string]$text) {
  [System.Windows.Forms.SendKeys]::SendWait($text)
}

try {
  $action = [string]$payload.action
  if ($action -eq "list_apps") {
    $apps = Get-Process | Where-Object { $_.MainWindowHandle -ne 0 } | ForEach-Object {
      @{ pid = $_.Id; name = $_.ProcessName; bundle_id = $null; active = ($_.MainWindowHandle -eq ([ZCodeInput]::GetForegroundWindow())) }
    }
    Emit $apps
  }
  if ($action -eq "list_windows") {
    $windows = @()
    $root = $AE::RootElement
    $pidCondition = New-Object System.Windows.Automation.PropertyCondition($AE::ProcessIdProperty, [int]$payload.pid)
    $elements = $root.FindAll($Scope::Children, $pidCondition)
    for ($i = 0; $i -lt $elements.Count; $i++) {
      $element = $elements[$i]
      $title = ""
      try { $title = $element.Current.Name } catch {}
      $rect = $null
      try { $r = $element.Current.BoundingRectangle; $rect = @([int]$r.X, [int]$r.Y, [int]$r.Width, [int]$r.Height) } catch {}
      $windows += @{ window_id = "win-$i"; index = $i; title = $title; bounds = $rect }
    }
    Emit @{ windows = $windows }
  }
  if ($action -eq "observe") {
    $window = FindWindowElement
    if ($null -eq $window) { Emit @{ notRunning = $true }; }
    $elements = ObserveWindow $window
    $rect = $null
    try { $r = $window.Current.BoundingRectangle; $rect = @([int]$r.X, [int]$r.Y, [int]$r.Width, [int]$r.Height) } catch {}
    Emit @{
      app = @{ pid = [int]$payload.pid; name = [string]$payload.name; bundle_id = $null }
      window = @{ window_id = "win-0"; index = 0; title = ""; bounds = $rect }
      elements = $elements
    }
  }
  if ($action -eq "center") {
    $window = FindWindowElement
    if ($null -eq $window) { Emit @{ notFound = $true } }
    $element = WalkPath $window $payload.path
    if ($null -eq $element) { Emit @{ notFound = $true } }
    $r = $element.Current.BoundingRectangle
    Emit @{ bounds = @([int]$r.X, [int]$r.Y, [int]$r.Width, [int]$r.Height) }
  }
  if ($action -eq "element") {
    $window = FindWindowElement
    if ($null -eq $window) { Emit @{ notFound = $true; notRunning = $true } }
    $element = WalkPath $window $payload.path
    if ($null -eq $element) { Emit @{ notFound = $true } }
    $ok = InvokeElement $element ([string]$payload.kind)
    Emit @{ ok = $ok }
  }
  if ($action -eq "click") {
    MouseClick ([int]$payload.x) ([int]$payload.y) ([string]$payload.button) ([int]$payload.count)
    Emit @{ ok = $true }
  }
  if ($action -eq "drag") {
    [ZCodeInput]::SetCursorPos([int]$payload.fromX, [int]$payload.fromY) | Out-Null
    [ZCodeInput]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
    Start-Sleep -Milliseconds 80
    [ZCodeInput]::SetCursorPos([int]$payload.toX, [int]$payload.toY) | Out-Null
    [ZCodeInput]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
    Emit @{ ok = $true }
  }
  if ($action -eq "scroll") {
    [ZCodeInput]::SetCursorPos([int]$payload.x, [int]$payload.y) | Out-Null
    $amount = [int]$payload.amount
    [ZCodeInput]::mouse_event(0x0800, 0, 0, $amount, [UIntPtr]::Zero)
    Emit @{ ok = $true }
  }
  if ($action -eq "type") {
    SendKeysText ([string]$payload.text)
    Emit @{ ok = $true }
  }
  if ($action -eq "key") {
    SendKeysText ([string]$payload.chord)
    Emit @{ ok = $true }
  }
  if ($action -eq "screenshot") {
    $window = FindWindowElement
    if ($null -eq $window) { Emit @{ error = @{ code = "element_unavailable"; message = "target window is unavailable" } } }
    $r = $window.Current.BoundingRectangle
    $bitmap = New-Object System.Drawing.Bitmap([int]$r.Width, [int]$r.Height)
    $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
    $graphics.CopyFromScreen([int]$r.X, [int]$r.Y, 0, 0, $bitmap.Size)
    $path = Join-Path $env:TEMP ("zcode-cua-" + [Guid]::NewGuid().ToString("N") + ".png")
    $bitmap.Save($path, [System.Drawing.Imaging.ImageFormat]::Png)
    $graphics.Dispose(); $bitmap.Dispose()
    Emit @{ path = $path }
  }
  if ($action -eq "launch") {
    $name = [string]$payload.name
    if (-not $name) { Fail "invalid_request" "launch needs an application name" }
    Start-Process -FilePath $name -ErrorAction Stop
    Start-Sleep -Milliseconds 800
    $processName = [IO.Path]::GetFileNameWithoutExtension($name)
    $process = Get-Process -Name $processName -ErrorAction SilentlyContinue | Select-Object -First 1
    Emit @{ pid = $(if ($null -ne $process) { $process.Id } else { $null }) }
  }
  if ($action -eq "paste") {
    [System.Windows.Forms.Clipboard]::SetText([string]$payload.text)
    Start-Sleep -Milliseconds 100
    [System.Windows.Forms.SendKeys]::SendWait("^v")
    Emit @{ ok = $true }
  }
  if ($action -eq "permission_status") {
    $accessible = $true
    try { [void]$AE::RootElement } catch { $accessible = $false }
    Emit @{ accessibility = $(if ($accessible) { "granted" } else { "denied" }); screenRecording = "granted" }
  }
  Fail "invalid_request" "Unknown action: $action"
} catch {
  Fail "internal" $_.Exception.Message
}
`;

import { readFileSync } from "node:fs";
import { runPowerShell } from "./exec.js";
import { CuaRuntimeError } from "./result.js";
import {
  appRefLabel,
  formatAxTree,
  kindForRole,
  makeStateId,
  nextSerial,
  parseAppRef,
  parseKeyChord,
  parseTarget,
  truncate,
} from "./tools.js";

async function ps(payload) {
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64");
  const result = await runPowerShell(POWERSHELL, {
    timeoutMs: 30_000,
    env: { ZCODE_CUA_ARGS_B64: encoded },
  });
  if (result.code !== 0) {
    throw new CuaRuntimeError("internal", result.stderr.trim() || "PowerShell Computer Use call failed");
  }
  const text = result.stdout.trim();
  if (!text) throw new CuaRuntimeError("internal", "PowerShell returned no JSON");
  let parsed;
  try {
    parsed = JSON.parse(text.split(/\r?\n/u).at(-1));
  } catch {
    throw new CuaRuntimeError("internal", `PowerShell returned invalid JSON: ${truncate(text, 300)}`);
  }
  if (parsed?.error) {
    throw new CuaRuntimeError(parsed.error.code ?? "internal", parsed.error.message ?? "Computer Use failed");
  }
  return parsed;
}

function observationKey(app) {
  return app?.pid ? `pid:${app.pid}` : "last";
}

export function createWindowsBackend() {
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

  async function resolveApp(ref) {
    if (Number.isInteger(ref.pid) && ref.pid > 0) return { pid: ref.pid, name: ref.name ?? String(ref.pid) };
    const apps = await ps({ action: "list_apps" });
    const list = Array.isArray(apps) ? apps : [];
    const wanted = (ref.name ?? ref.bundle_id ?? "").toLowerCase();
    const match = list.find((app) => String(app.name ?? "").toLowerCase() === wanted);
    if (!match) {
      const launched = await ps({ action: "launch", name: ref.name ?? ref.bundle_id });
      if (launched?.pid) return { pid: launched.pid, name: ref.name ?? "" };
      throw new CuaRuntimeError(
        "launch_failed",
        `target app is not running, and no installed application matched ${JSON.stringify(ref.name ?? ref.bundle_id ?? ref.pid)}.`,
      );
    }
    return { pid: match.pid, name: match.name };
  }

  async function observe(context, args) {
    const session = sessionOf(context);
    const ref = parseAppRef(args.app_ref);
    const app = await resolveApp(ref);
    const payload = await ps({ action: "observe", pid: app.pid, name: app.name, windowIndex: 0 });
    if (payload.notRunning) {
      throw new CuaRuntimeError("launch_failed", "target app is not running");
    }
    const windowBounds = payload.window?.bounds ?? null;
    const observation = {
      app: payload.app,
      window: payload.window,
      elements: payload.elements ?? [],
      stateId: makeStateId("win", app.pid, 0, nextSerial(serial)),
      frameId: makeStateId("frame", app.pid, 0, nextSerial(serial)),
      origin: windowBounds ? [windowBounds[0], windowBounds[1]] : [0, 0],
      size: windowBounds ? [windowBounds[2], windowBounds[3]] : [0, 0],
      scale: 1,
    };
    session.observations.set(observationKey(observation.app), observation);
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

  async function elementAction(observation, element, kind, extra = {}) {
    const payload = await ps({
      action: "element",
      pid: observation.app.pid,
      path: element.path,
      kind,
      ...extra,
    });
    if (payload.notFound) {
      throw new CuaRuntimeError("element_unavailable", "The element changed or disappeared.");
    }
    if (!payload.ok) throw new CuaRuntimeError("action_unavailable", "The element does not support that action.");
  }

  async function centerOf(observation, element) {
    const payload = await ps({ action: "center", pid: observation.app.pid, path: element.path });
    if (payload.notFound || !Array.isArray(payload.bounds)) {
      throw new CuaRuntimeError("element_unavailable", "The element has no clickable bounds.");
    }
    const [x, y, width, height] = payload.bounds;
    return { x: x + width / 2, y: y + height / 2 };
  }

  return {
    platform: "win32",

    async listApps() {
      const apps = await ps({ action: "list_apps" });
      return { content: [{ type: "text", text: JSON.stringify(apps) }], structuredContent: { apps } };
    },

    async listWindows(_context, args) {
      const ref = parseAppRef(args.app_ref);
      const app = await resolveApp(ref);
      const payload = await ps({ action: "list_windows", pid: app.pid });
      return {
        content: [{ type: "text", text: JSON.stringify(payload.windows ?? []) }],
        structuredContent: { app, windows: payload.windows ?? [] },
      };
    },

    async getAppState(context, args) {
      const observation = await observe(context, args);
      let screenshot;
      if (args.include_screenshot) screenshot = await this.screenshot(observation);
      const text = formatAxTree(
        `${observation.app.name} (${observation.app.pid})`,
        observation.window?.title || "Untitled",
        observation.elements,
      );
      const content = [{ type: "text", text }];
      if (screenshot?.bytes) {
        content.push({ type: "image", data: screenshot.bytes.toString("base64"), mimeType: "image/png" });
        content.push({ type: "text", text: JSON.stringify({ image_ref: { frame_id: observation.frameId } }) });
      } else if (args.include_screenshot) {
        content.push({ type: "text", text: `[screenshot unavailable: ${screenshot?.reason ?? "unknown"}]` });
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
          ...(screenshot?.bytes ? { frame_id: observation.frameId, scale: 1 } : {}),
          ...(args.include_screenshot && !screenshot?.bytes ? { non_actionable_reason: screenshot?.reason } : {}),
        },
      };
    },

    async screenshot(observation) {
      const payload = await ps({ action: "screenshot", pid: observation.app.pid });
      if (!payload.path) return { reason: "screen capture failed" };
      try {
        return { bytes: readFileSync(payload.path), mimeType: "image/png" };
      } catch (error) {
        return { reason: error instanceof Error ? error.message : String(error) };
      }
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
          await elementAction(observation, element, "press");
          return {};
        } catch {
          const point = await centerOf(observation, element);
          await ps({ action: "click", x: Math.round(point.x), y: Math.round(point.y), button, count });
          return {};
        }
      }
      await ps({ action: "click", x: target.x, y: target.y, button, count });
      return {};
    },

    async drag(context, args) {
      const observation = observationFor(context, args.app_ref);
      if (!observation) throw new CuaRuntimeError("element_unavailable", "Call get_app_state before dragging.");
      const from = parseTarget(args.from_target, "from_target");
      const to = parseTarget(args.to, "to");
      if (from.type !== "coordinate" || to.type !== "coordinate") {
        throw new CuaRuntimeError("unimplemented", "Use raster coordinates for dragging on Windows.");
      }
      await ps({ action: "drag", fromX: from.x, fromY: from.y, toX: to.x, toY: to.y });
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
      else point = await centerOf(observation, elementOf(observation, target.index));
      const wheel =
        direction === "down" || direction === "right" ? -Math.round(amount * 120) : Math.round(amount * 120);
      await ps({ action: "scroll", x: Math.round(point.x), y: Math.round(point.y), amount: wheel });
      return {};
    },

    async typeText(context, args) {
      const observation = observationFor(context, args.app_ref);
      if (!observation) throw new CuaRuntimeError("element_unavailable", "Call get_app_state before typing.");
      await ps({ action: "type", text: String(args.text ?? "") });
      return {};
    },

    async pressKey(context, args) {
      const observation = observationFor(context, args.app_ref);
      if (!observation) throw new CuaRuntimeError("element_unavailable", "Call get_app_state before pressing keys.");
      const chord = parseKeyChord(args.text);
      const modifiers = chord.modifiers
        .map((modifier) => (modifier === "cmd" || modifier === "ctrl" ? "^" : modifier === "alt" ? "%" : "+"))
        .join("");
      const special = {
        enter: "{ENTER}",
        tab: "{TAB}",
        esc: "{ESC}",
        backspace: "{BACKSPACE}",
        delete: "{DELETE}",
        up: "{UP}",
        down: "{DOWN}",
        left: "{LEFT}",
        right: "{RIGHT}",
        home: "{HOME}",
        end: "{END}",
        pageup: "{PGUP}",
        pagedown: "{PGDN}",
        space: " ",
      };
      const key = /^f([1-9]|1[0-2])$/u.test(chord.key)
        ? `{F${chord.key.slice(1)}}`
        : (special[chord.key] ?? chord.key.toUpperCase());
      await ps({ action: "key", chord: `${modifiers}${key}` });
      return {};
    },

    async setValue(context, args) {
      const observation = observationFor(context, args.app_ref);
      if (!observation) throw new CuaRuntimeError("element_unavailable", "Call get_app_state before setting a value.");
      const target = parseTarget(args.target, "target");
      if (target.type !== "element") throw new CuaRuntimeError("invalid_request", "set_value needs an element index.");
      const element = elementOf(observation, target.index);
      await elementAction(observation, element, "set-value", { value: String(args.value ?? "") });
      return {};
    },

    async selectText() {
      throw new CuaRuntimeError(
        "not_selectable",
        "Selecting a text range is not implemented by the Windows backend yet.",
      );
    },

    async performAction(context, args) {
      const observation = observationFor(context, args.app_ref);
      if (!observation) throw new CuaRuntimeError("element_unavailable", "Call get_app_state before acting.");
      const target = parseTarget(args.target, "target");
      if (target.type !== "element") throw new CuaRuntimeError("invalid_request", "perform_action needs an element.");
      const action = String(args.action ?? "");
      const kind =
        action === "AXPress" ? "press" : action === "AXSelect" ? "select" : action === "AXToggle" ? "toggle" : "";
      if (!kind) throw new CuaRuntimeError("action_unavailable", "The element does not expose that action.");
      await elementAction(observation, elementOf(observation, target.index), kind);
      return {};
    },

    async paste(context, args) {
      const observation = observationFor(context, args.app_ref);
      if (!observation) throw new CuaRuntimeError("element_unavailable", "Call get_app_state before pasting.");
      await ps({ action: "paste", text: String(args.text ?? "") });
      return {};
    },

    async requestAccess() {
      const status = await ps({ action: "permission_status" });
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              ready: status.accessibility === "granted",
              accessibility: status.accessibility,
              screenRecording: status.screenRecording,
              message: "Windows Computer Use does not require a permission dialog.",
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
