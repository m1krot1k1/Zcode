# Computer Use: open cross-platform runtime

Status: implemented in `packages/zcode-cua/runtime/`. macOS verified for app/window
discovery and accessibility observations; pointer/keyboard actions and screenshots
were not injected on the development machine. Windows and Linux backends are
implemented but unverified here (no test machines).

## Goal

Computer Use must launch and operate desktop applications on macOS, Windows and
Linux without the closed `@zcode/zcode-cua` producer or a separately installed
Helper. The agent surface stays the published CUA SDK: `node_repl` →
`agent.computerUse` → `getApp/click/type/pressKey/...` → the capability vocabulary
below.

Non-goals: reproducing producer internals (PiP session, broker socket protocol,
signed Helper TCC identity), cloud computer use, or changing the plugin skill.

## Why the previous build could not work

The open checkout shipped an API-compatible placeholder. `createProductCuaHelperHost`
always reported `running: false`, `createCuaHelperInstaller.ensureInstalled` rejected,
`resolveCuaHelperInstallRoot` returned `null`, and `createComputerUseRuntime` returned
an error envelope. The real producer and its signed Helper are closed artifacts and
were not present anywhere on the machine or in public package registries.

## Architecture

```
node_repl host ── broker socket (in-process) ──> createComputerUseRuntime
                                                   │
                            ┌──────────────────────┼──────────────────────┐
                            │                      │                      │
                        macos.js                windows.js             linux.js
                  System Events + Swift     UIAutomation + P/Invoke   AT-SPI + xdotool
                            │                      │                      │
                  screencapture (pixels)   System.Drawing            grim/import
```

- The runtime owns session state: the latest accessibility observation per app,
  element index → traversal path, frame ids and the stop switch.
- The backend owns platform I/O. It returns the same MCP envelopes the SDK expects:
  observations carry `state_id`, `app`, `window`, `elements`, `text`, an optional
  image plus `image_ref.frame_id`; actions return an empty content list and a receipt.
- Errors use the broker vocabulary (`permission_denied`, `element_unavailable`,
  `not_settable`, `not_selectable`, `action_unavailable`, `launch_failed`,
  `invalid_request`, `internal`). A missing app message contains
  "target app is not running" so the SDK's alternate `app_ref` lookup still works.

## Tools

`list_apps`, `list_windows`, `get_app_state`, `left_click`, `left_click_drag`,
`scroll`, `type`, `set_value`, `select_text`, `key`, `perform_action`, `paste`,
`request_access`, `stop_computer_control`.

- `get_app_state` activates the target app once and returns a bounded tree
  (≤500 elements, depth ≤14). Element indices are valid for the latest observation
  of that app; actions resolve the stored traversal path and fail closed if the
  element disappeared.
- Coordinate targets are pixels of the latest raster. The runtime stores the window
  origin and, on Retina macOS, the raster scale, and converts to desktop points
  before injecting input.
- `stop_computer_control` stops the session; a later `request_access` starts a new
  one. `request_access` reports Accessibility and Screen Recording state.

## Platform matrix

| Capability              | macOS                           | Windows               | Linux (X11)             | Linux (Wayland)  |
| ----------------------- | ------------------------------- | --------------------- | ----------------------- | ---------------- |
| list apps/windows       | System Events                   | UIAutomation          | AT-SPI                  | AT-SPI           |
| AX tree                 | System Events                   | UIAutomation          | pyatspi                 | pyatspi          |
| element press/set/focus | System Events                   | UIAutomation patterns | AT-SPI actions          | AT-SPI actions   |
| pointer/keys            | Core Graphics and System Events | user32 + SendKeys     | xdotool + wmctrl        | AX actions only  |
| screenshots             | `screencapture`                 | `System.Drawing`      | ImageMagick             | grim if supported |
| permissions             | Accessibility, Screen Recording, Automation | foreground activation permitted by Windows | desktop session and distro packages | compositor-controlled |

Wayland sessions with an XWayland `DISPLAY` remain Wayland sessions. The open CUA
runtime can inspect AT-SPI apps and invoke accessible actions, including on native
Wayland windows. It does not use a privileged `ydotool` daemon or send X11 global
input to a Wayland compositor. A supported `grim` capture is informational and
never advertises actionable window coordinates on Wayland. A permission-granted
RemoteDesktop portal for raster input would require separate compositor and stream
integration. Headless sessions report `cua_unavailable`.

The macOS runtime brings the app forward for an observation because System Events
only exposes windows of the active application. This is visible to the user and is
the deliberate trade-off for working without a Helper.

## Failure behavior

- Missing Accessibility: `permission_denied` with the System Settings path.
- Missing Screen Recording: the AX tree is still returned; screenshots add
  `[screenshot unavailable: screen recording permission is not granted]` and
  `non_actionable_reason`. The model must not activate the app just to retry pixels.
- No window: `element_unavailable` asking the user to open a window.
- Missing Linux tools: `cua_unavailable` naming the package to install.
- A stopped session: actions fail until `request_access`.

## Acceptance scenarios

- Local desktop Host admits the bundled Computer Use SDK on macOS, Windows and
  Linux when the capability is enabled. The open runtime starts on Windows
  without a closed Helper recipe. Remote workspaces and standalone Hosts do not
  get local desktop authority. The bundled `node_repl` remains the only consumer
  of these launch credentials.
- The dedicated Computer Use Settings page and its optional composer shortcut
  are available in local Linux workspaces. macOS permission controls remain
  macOS-specific. Linux requests report the graphical session and tool or
  permission failures through the existing SDK errors.
- macOS pointer dispatch uses the system Core Graphics bridge and the normal
  Accessibility grant, so installed builds can click, drag and scroll on a
  machine without Xcode Command Line Tools.
- A Windows observation and its subsequent actions resolve the same top-level
  UI Automation window, including when a secondary window was selected. UTF-8
  PowerShell output and a one-app inventory retain their structured shape.
- Windows refocuses the selected app window before sending pointer or keyboard
  input. If Windows denies activation, the operation returns an actionable
  error before dispatch. Plain text input preserves Unicode and SendKeys
  metacharacters.
- Raster-backed input uses the exact last frame of the selected app and window.
  Missing, stale, and out-of-frame coordinate references are rejected before
  dispatch. Pixel capture uses temporary files cleaned up after each read.

- `list_apps` returns running foreground apps on every platform.
- `get_app_state` for an app with a window returns a non-empty tree, `state_id`,
  `app`, `window`, and element indices; the same observation can be re-rendered by
  the model.
- `left_click` on an element performs its accessible action; if the element has no
  action, it clicks its centre.
- Sending `stop_computer_control` blocks further actions; `request_access` resumes.
- The whole flow works with `ZCODE_CUA_PERMISSION_BROKER_SOCKET` set to any
  non-empty value, because the runtime never connects to that socket.

## Verification

- macOS `list_apps` returned Finder, Telegram, Firefox, Code, Hermes, ZCodePreview.
- macOS `list_windows` returned System Settings' «Обои» window with position/size.
- macOS `get_app_state` for an open TextEdit document returned `state_id`, app/window,
  an 18-element tree, and a PNG image with `image_ref.frame_id`. VS Code returned a
  smaller tree earlier; apps without an AX window (Finder background, TextEdit before
  a document) reported `element_unavailable`, as designed.
- `request_access` reported Accessibility granted on the development machine.
- A plain `screencapture` shell probe failed once with "could not create image from
  display", but the runtime's window-region capture returned a non-empty PNG for the
  TextEdit observation. Screen Recording must stay granted to the app running the
  agent.
- Pointer and keyboard actions were not injected during verification to avoid
  operating the user's apps; their command construction and envelopes are covered by
  unit tests.
- System Events can report zero windows for a process proxy created before the app
  was activated; the backend re-resolves the process up to six times after activation.
- Unit tests: `packages/zcode-cua/test/availability.test.ts` (routing, subagent guard,
  stop/resume, targets, key chords, tree formatting).
