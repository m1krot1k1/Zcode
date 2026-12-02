/**
 * Open Computer Use runtime.
 *
 * The published CUA SDK speaks one capability vocabulary to `execute`:
 * `list_apps`, `list_windows`, `get_app_state`, `left_click`, `left_click_drag`,
 * `scroll`, `type`, `set_value`, `select_text`, `key`, `perform_action`,
 * `paste`, `request_access`, `stop_computer_control`.
 *
 * This module owns session state and the wire envelopes; platform backends own
 * the actual accessibility and input work. It deliberately ignores the closed
 * producer's broker socket: when a socket is present (the agent spawn env always
 * provides one), the runtime performs the work locally instead of failing.
 */
import { CuaRuntimeError, actionResult, errorResult, toErrorResult } from "./result.js";

const ACTION_TOOLS = new Set([
  "left_click",
  "left_click_drag",
  "scroll",
  "type",
  "set_value",
  "select_text",
  "key",
  "perform_action",
  "paste",
  "stop_computer_control",
]);

const PASS_THROUGH_TOOLS = new Set(["list_apps", "list_windows", "get_app_state", "request_access"]);

const BACKEND_METHODS = {
  list_apps: "listApps",
  list_windows: "listWindows",
  get_app_state: "getAppState",
  left_click: "leftClick",
  left_click_drag: "drag",
  scroll: "scroll",
  type: "typeText",
  set_value: "setValue",
  select_text: "selectText",
  key: "pressKey",
  perform_action: "performAction",
  paste: "paste",
  request_access: "requestAccess",
  stop_computer_control: "stopComputerControl",
};

async function loadBackend(platform, options) {
  if (options.backend) return options.backend;
  if (platform === "darwin") {
    const { createMacosBackend } = await import("./macos.js");
    return createMacosBackend(options);
  }
  if (platform === "win32") {
    const { createWindowsBackend } = await import("./windows.js");
    return createWindowsBackend(options);
  }
  if (platform === "linux") {
    const { createLinuxBackend } = await import("./linux.js");
    return createLinuxBackend(options);
  }
  return undefined;
}

function validationError(error) {
  const message = error instanceof Error ? error.message : String(error);
  if (/must be|needs|expects|requires|has no key|non-negative/iu.test(message)) {
    return errorResult("invalid_request", message);
  }
  return toErrorResult(error);
}

export function createComputerUseRuntime(options = {}) {
  const platform = options.platform ?? process.platform;
  const logger = options.logger;
  const sessions = new Map();
  let backendPromise;
  let disposed = false;

  const backend = () => {
    if (!backendPromise) {
      backendPromise = loadBackend(platform, options).catch((error) => {
        logger?.warn?.("Computer Use backend failed to load", {
          error: error instanceof Error ? error.message : String(error),
        });
        return undefined;
      });
    }
    return backendPromise;
  };

  const sessionOf = (context) => {
    let session = sessions.get(context.sessionId);
    if (!session) {
      session = { stopped: false };
      sessions.set(context.sessionId, session);
    }
    return session;
  };

  async function execute(input) {
    if (disposed) {
      return errorResult("cua_unavailable", "Computer Use runtime has been disposed.");
    }
    const toolName = typeof input?.toolName === "string" ? input.toolName : "";
    const context = input?.context;
    if (!context || typeof context.sessionId !== "string" || !context.sessionId.trim()) {
      return errorResult("invalid_request", "Computer Use request is missing session context.");
    }
    if (context.runtimeScope === "subagent") {
      return errorResult("not_authorized", "Computer Use is not available in subagent");
    }
    if (context.remoteSessionId || context.clientMode === "web-remote-replayable" ||
        context.deliveryKind === "web-remote-replayable") {
      return errorResult("not_authorized", "Computer Use requires a local desktop session.");
    }
    const session = sessionOf(context);
    if (session.stopped && toolName !== "request_access") {
      return errorResult(
        "not_authorized",
        "Computer Use was stopped by the user. Call request_access to resume in a new session.",
      );
    }
    if (!Object.hasOwn(BACKEND_METHODS, toolName)) {
      return errorResult("invalid_request", `Unknown Computer Use tool: ${toolName || "<empty>"}`);
    }
    const activeBackend = await backend();
    if (!activeBackend) {
      return errorResult(
        "cua_unavailable",
        `Computer Use is not implemented for ${platform} in this build.`,
      );
    }
    const method = BACKEND_METHODS[toolName];
    const fn = activeBackend[method];
    if (typeof fn !== "function") {
      return errorResult("unimplemented", `${toolName} is not implemented on ${platform}.`);
    }
    try {
      const args = input.arguments && typeof input.arguments === "object" ? input.arguments : {};
      const result = await fn.call(activeBackend, context, args, input.signal);
      if (toolName === "request_access" && result?.isError !== true) session.stopped = false;
      if (toolName === "stop_computer_control") session.stopped = true;
      if (PASS_THROUGH_TOOLS.has(toolName)) return result;
      if (ACTION_TOOLS.has(toolName)) return actionResult(result ?? {});
      return result;
    } catch (error) {
      if (error instanceof CuaRuntimeError) {
        return errorResult(error.code, error.message, error.details);
      }
      return validationError(error);
    }
  }

  return {
    async execute(input) {
      return await execute(input);
    },
    async closeSession(context) {
      const session = context?.sessionId ? sessions.get(context.sessionId) : undefined;
      if (!session) return;
      sessions.delete(context.sessionId);
      const activeBackend = await backend();
      await activeBackend?.closeSession?.(context);
    },
    async dispose() {
      if (disposed) return;
      disposed = true;
      sessions.clear();
      const activeBackend = await backend();
      await activeBackend?.dispose?.();
    },
  };
}
