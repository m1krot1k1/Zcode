/**
 * Open Computer Use runtime.
 *
 * The real producer is closed-source and absent from this tree. This package now
 * ships an open implementation of the same `execute` contract so Computer Use is
 * usable without the private Helper: macOS uses System Events + a small Swift
 * input shim, Windows uses UI Automation + PowerShell, and Linux uses AT-SPI +
 * xdotool. See `docs/specs/computer-use-open-runtime.md`.
 */
export { createComputerUseRuntime } from "./runtime/index.js";
