import { describe, expect, it } from "vitest";

import { stage4SettingsHostRuntime } from "./contract.js";
import { sharedStage4SettingsModule } from "./module.js";

describe("shared-stage4-settings contract", () => {
  it("declares its module manifest", () => {
    expect(sharedStage4SettingsModule.id).toBe("shared-stage4-settings");
    expect(sharedStage4SettingsModule.requires).toEqual([
      "shared",
      "shared-chat-autocomplete",
      "shared-proactive-suggestion",
    ]);
  });

  it("resolves defaults for an old setting.json without the new sections", () => {
    const settings = stage4SettingsHostRuntime.resolveSettings({});
    expect(settings.chatAutocompleteSettings.enabled).toBe(true);
    expect(settings.proactiveSuggestionSettings.enabled).toBe(true);
    expect(settings.sandboxSettings.mode).toBe("off");
    expect(settings.browserAssistantSettings.ariaSnapshotMaxNodes).toBe(4_000);
  });

  it("keeps the legacy sandbox auto value out of the resolved contract", () => {
    const settings = stage4SettingsHostRuntime.resolveSettings({
      sandboxSettings: {
        ...stage4SettingsHostRuntime.resolveSettings({}).sandboxSettings,
        mode: "auto",
      },
    });
    expect(settings.sandboxSettings.mode).toBe("off");
  });

  it("projects a resolved change into session preferences and CLI config", () => {
    const settings = stage4SettingsHostRuntime.resolveSettings({
      agentCoreAdvanced: {
        enableAutoRepairLoop: true,
        autoRepairLoopMaxIterations: 6,
        autoRepairLoopMaxElapsedMs: 300_000,
      },
      sandboxSettings: {
        mode: "bwrap",
        allowBashNetwork: false,
        commandTimeoutMs: 60_000,
        cuaPermissions: {
          screenshot: false,
          pointer: true,
          keyboard: false,
          clipboard: true,
        },
      },
    });

    const session = stage4SettingsHostRuntime.projectSessionPreferences(settings);
    expect(session.enableAutoRepairLoop).toBe(true);
    expect(session.autoRepairLoopLimits).toEqual({ maxIterations: 6, maxElapsedMs: 300_000 });
    // A sandbox other than `off` does not widen the workspace boundary.
    expect(session.workspaceBoundary).toBe("ask");

    const cli = stage4SettingsHostRuntime.projectCliConfig(settings);
    expect(cli.sandbox).toMatchObject({
      mode: "bwrap",
      networkAccess: "deny",
      commandTimeoutMs: 60_000,
    });
    expect(cli.autoRepair).toMatchObject({ enabled: true, maxIterations: 6 });
  });
});
