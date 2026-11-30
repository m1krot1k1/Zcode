/**
 * cua-runtime canonical call: observe an app, act on an element, then stop control.
 * The example talks only to the public `ComputerUseRuntime` contract, never to a
 * platform backend.
 */
import type { ComputerUseRuntime, ComputerUseRuntimeContext } from "./contract.js";

export async function exampleComputerUseSession(
  runtime: ComputerUseRuntime,
  context: ComputerUseRuntimeContext,
): Promise<void> {
  await runtime.execute({
    toolName: "get_app_state",
    arguments: { app: "TextEdit" },
    context,
  });
  await runtime.execute({
    toolName: "left_click",
    arguments: { target: { type: "element", index: 2 } },
    context,
  });
  // A stopped session rejects further actions until request_access starts a new one.
  await runtime.execute({ toolName: "stop_computer_control", arguments: {}, context });
  await runtime.closeSession(context);
  await runtime.dispose();
}
