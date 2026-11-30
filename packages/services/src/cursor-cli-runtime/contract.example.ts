/**
 * cursor-cli-runtime canonical Host flow: discover the CLI, offer the official
 * install command once, then read the read-only model catalog.
 */
import type { ICursorCliRuntime } from "./contract.js";

export async function exampleCursorCliProviderSetup(runtime: ICursorCliRuntime): Promise<{
  status: "available" | "missing" | "unavailable" | "timed-out";
  installCommand?: string;
  models: string[];
}> {
  const status = await runtime.getCliStatus();
  if (status.status === "missing") {
    const installed = await runtime.installCli();
    if (installed.status === "failed") {
      // The failed result still carries the official command the UI should show.
      return { status: "missing", installCommand: installed.installCommand, models: [] };
    }
  }

  const catalog = await runtime.listModels();
  if (catalog.status !== "available") {
    return { status: status.status, models: [] };
  }
  // `authentication` intentionally stays `not-checked`; the catalog is not sign-in proof.
  return { status: status.status, models: catalog.models.map((model) => model.modelId) };
}
