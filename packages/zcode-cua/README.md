# @zcode/zcode-cua

Open Computer Use runtime for ZCode.

This package implements the same `createComputerUseRuntime` contract the closed
producer exposes, without the private Helper:

- **macOS** — System Events accessibility through `osascript -l JavaScript`,
  a small Swift shim for pointer input (compiled on first use with
  `swiftc`), and `screencapture` for pixels.
- **Windows** — built-in UI Automation (`UIAutomationClient`), `System.Drawing`
  screenshots, and `user32` P/Invoke through Windows PowerShell.
- **Linux** — AT-SPI through `python3-pyatspi`, `xdotool` / `wmctrl` for input
  and windows, and `grim` / ImageMagick / `gnome-screenshot` for pixels.

The package still sets `zcodeCuaPlaceholder: true` in `package.json` so packaging
scripts do not look for the closed Helper, native addon or Windows CUA recipe.
The runtime itself is functional.

The other subpaths (`broker`, `broker/server`, PiP session, frame contracts) remain
placeholders: the open runtime does not need a Helper socket, broker protocol or
PiP window. Permission settings still show the Helper-specific status; the agent
side reports its own state through `request_access`.

See `docs/specs/computer-use-open-runtime.md` for the contract, permissions and
platform matrix.
