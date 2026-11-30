import {
  projectStage4SettingsToCliConfig,
  projectStage4SettingsToSessionPreferences,
  type CliConfigRuntimePatch,
  type SessionRuntimePreferencesPatch,
} from "./host-runtime.js";
import { resolveStage4Settings, type Stage4Settings } from "./settings.js";

/**
 * Host-runtime port for Stage 4 settings.
 *
 * `settingService` remains the single owner of the persisted `AppSettings`; this
 * module owns schema defaults and the pure UI → runtime projection. The Host
 * performs the same three steps before creating a session or writing the CLI
 * config, so Desktop Local Host, Source Server and Web Remote cannot drift.
 */
export interface Stage4SettingsHostRuntime {
  /**
   * Validates a raw `setting.json` slice and fills schema defaults. Pure and
   * idempotent: unknown keys are rejected, the legacy sandbox `auto` becomes `off`.
   */
  resolveSettings(source: Partial<Stage4Settings> | null | undefined): Stage4Settings;
  /** Projects resolved settings into the session preference patch read by the agent runtime. */
  projectSessionPreferences(settings: Stage4Settings): SessionRuntimePreferencesPatch;
  /** Projects resolved settings into the CLI config patch; persisting it stays with the caller. */
  projectCliConfig(settings: Stage4Settings): CliConfigRuntimePatch;
}

/** Production binding over the pure functions owned by this module. */
export const stage4SettingsHostRuntime: Stage4SettingsHostRuntime = {
  resolveSettings: resolveStage4Settings,
  projectSessionPreferences: projectStage4SettingsToSessionPreferences,
  projectCliConfig: projectStage4SettingsToCliConfig,
};
