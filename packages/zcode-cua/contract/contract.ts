/**
 * Public contract of the open Computer Use runtime.
 *
 * The published CUA SDK calls one capability vocabulary through `execute`; the
 * runtime owns session state (the stop switch and backend instances) and the wire
 * envelopes, while platform backends own accessibility/input I/O. Callers never
 * import a platform backend directly.
 */

export type ComputerUseRuntimeScope = "main" | "subagent";
export type ComputerUseDeliveryKind = "desktop-continuous" | "web-remote-replayable";

/** Session context supplied by the Agent host for every CUA call. */
export interface ComputerUseRuntimeContext {
  sessionId: string;
  runtimeScope: ComputerUseRuntimeScope;
  workspaceKey: string;
  workspacePath?: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  turnId?: string;
  clientMode?: ComputerUseDeliveryKind;
  deliveryKind?: ComputerUseDeliveryKind;
  trace?: Record<string, unknown>;
}

/**
 * Tool names known to the runtime. `execute` still validates unknown strings at
 * runtime and answers with an `invalid_request` envelope instead of throwing.
 */
export type ComputerUseToolName =
  | "list_apps"
  | "list_windows"
  | "get_app_state"
  | "left_click"
  | "left_click_drag"
  | "scroll"
  | "type"
  | "set_value"
  | "select_text"
  | "key"
  | "perform_action"
  | "paste"
  | "request_access"
  | "stop_computer_control";

export const COMPUTER_USE_TOOL_NAMES: readonly ComputerUseToolName[] = Object.freeze([
  "list_apps",
  "list_windows",
  "get_app_state",
  "left_click",
  "left_click_drag",
  "scroll",
  "type",
  "set_value",
  "select_text",
  "key",
  "perform_action",
  "paste",
  "request_access",
  "stop_computer_control",
]);

export interface ComputerUseRuntimeExecuteInput {
  /** Capability name; unknown names yield an `invalid_request` envelope. */
  toolName: string;
  arguments?: unknown;
  context: ComputerUseRuntimeContext;
  signal?: AbortSignal;
}

/**
 * One runtime per Host process. `execute` is serialized per session by the
 * caller; `closeSession` and `dispose` are idempotent.
 */
export interface ComputerUseRuntime {
  /** Runs one capability and always resolves an MCP `CallToolResult` envelope. */
  execute(input: ComputerUseRuntimeExecuteInput): Promise<unknown>;
  /** Drops the session's stop flag and lets the backend release its app state. */
  closeSession(context: ComputerUseRuntimeContext): Promise<void>;
  /** Releases every session and backend; later `execute` calls return `cua_unavailable`. */
  dispose(): Promise<void>;
}

export interface ComputerUseRuntimeLogger {
  warn?(message: string, details?: unknown): void;
}

export interface ComputerUseRuntimeOptions {
  /** Override the host platform (tests). Defaults to `process.platform`. */
  platform?: string;
  /** Optional diagnostic logger; tool payloads are never logged. */
  logger?: ComputerUseRuntimeLogger;
  env?: Record<string, string | undefined>;
  /** Retained for producer compatibility; the open runtime performs work locally. */
  brokerSocketPath?: string;
  refreshMarkerPath?: string;
  ensureBrokerAvailable?: () => Promise<void>;
  /** Test seam: inject a platform backend instead of loading one for `platform`. */
  backend?: unknown;
}
