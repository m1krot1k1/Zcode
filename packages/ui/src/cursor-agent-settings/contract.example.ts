/**
 * cursor-agent-settings canonical renderer projection: status → install hint,
 * catalog → normalized model summary. The panel never spawns the CLI itself.
 */
import {
  getCursorInstallCommand,
  summarizeCursorModels,
  type CursorAgentCliStatus,
  type CursorAgentModelCatalog,
  type CursorAgentModelSummary,
} from "./contract.js";

export function exampleCursorSettingsFacts(
  status: CursorAgentCliStatus,
  catalog: CursorAgentModelCatalog | undefined,
): { installCommand: string | null; models: CursorAgentModelSummary | null } {
  return {
    // Non-available statuses carry the official command the user can run manually.
    installCommand: getCursorInstallCommand(status),
    // Non-available catalogs stay `null` so the panel shows a fixed diagnostic.
    models: summarizeCursorModels(catalog),
  };
}
