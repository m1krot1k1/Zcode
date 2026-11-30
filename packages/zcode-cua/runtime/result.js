/**
 * MCP result envelopes for the open Computer Use runtime.
 *
 * The node_repl bridge and the published CUA SDK exchange `CallToolResult`
 * objects. Success is an empty content list plus an optional receipt; a failure
 * is `isError: true` with one JSON text block carrying a broker error code, so
 * the SDK can map it to a typed `ComputerUseError` instead of parsing prose.
 */

export function textResult(text) {
  return { content: [{ type: "text", text }] };
}

export function jsonResult(value) {
  return { content: [{ type: "text", text: JSON.stringify(value) } ] };
}

export function actionResult(receipt = {}) {
  return {
    content: [],
    structuredContent: {
      action_sent: receipt.actionSent !== false,
      dispatch_status: receipt.dispatchStatus ?? "sent",
      state_sync_status: receipt.stateSyncStatus ?? "unknown",
      ...rest(receipt),
    },
  };
}

function rest(value) {
  const {
    actionSent: _actionSent,
    dispatchStatus: _dispatchStatus,
    stateSyncStatus: _stateSyncStatus,
    ...others
  } = value;
  return others;
}

/**
 * `code` values follow the producer's broker vocabulary; the SDK maps them to
 * USER-facing error codes (permission_denied → PERMISSION_DENIED and so on).
 */
export function errorResult(code, message, extra = {}) {
  return {
    content: [{ type: "text", text: JSON.stringify({ code, message, ...extra }) }],
    isError: true,
  };
}

export class CuaRuntimeError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "CuaRuntimeError";
    this.code = code;
    this.details = details;
  }
}

export function unsupportedPlatform(platform) {
  return new CuaRuntimeError(
    "cua_unavailable",
    `Computer Use is not implemented for ${platform} in this build.`,
    { platform },
  );
}

/** Normalizes anything thrown by a backend into the wire error envelope. */
export function toErrorResult(error) {
  if (error instanceof CuaRuntimeError) {
    return errorResult(error.code, error.message, error.details);
  }
  const message = error instanceof Error ? error.message : String(error);
  return errorResult("internal", message);
}
