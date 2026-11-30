import { describe, expect, it } from "vitest";

import { matchesStage4Search, mergeStage4Section, STAGE4_SETTINGS_GROUPS } from "./contract.js";
import { settingsStage4Module } from "./module.js";

describe("ui-settings-stage4 contract", () => {
  it("declares its module manifest", () => {
    expect(settingsStage4Module.id).toBe("ui-settings-stage4");
    expect(settingsStage4Module.requires).toEqual(["shared", "services", "ui"]);
  });

  it("keeps the increment order 4.1 → 4.6 plus the browser group", () => {
    expect(STAGE4_SETTINGS_GROUPS.map((group) => group.id)).toEqual([
      "agentReasoning",
      "promptEnhancer",
      "chatAutocomplete",
      "proactiveSuggestion",
      "parallelJobs",
      "codeIndex",
      "sandbox",
      "browser",
    ]);
    expect(
      STAGE4_SETTINGS_GROUPS.every(
        (group) =>
          group.titleId.startsWith("settings.stage4.") &&
          group.descriptionId.startsWith("settings.stage4."),
      ),
    ).toBe(true);
  });

  it("merges a nested section without dropping fields the UI does not show", () => {
    const current = {
      enabled: false,
      debounceMs: 250,
      modelOverride: { providerId: "cursor-cli", modelId: "composer-1" },
    };

    const next = mergeStage4Section(current, { enabled: true });

    expect(next).toEqual({
      enabled: true,
      debounceMs: 250,
      modelOverride: { providerId: "cursor-cli", modelId: "composer-1" },
    });
    // The helper returns a new object; the source stays untouched.
    expect(current.enabled).toBe(false);
    expect(next).not.toBe(current);
  });

  it("matches search over localized labels case-insensitively", () => {
    expect(matchesStage4Search("debounce", ["Chat autocomplete", "Debounce, ms"])).toBe(true);
    expect(matchesStage4Search("DEBOUNCE", ["Chat autocomplete", "Debounce, ms"])).toBe(true);
    expect(matchesStage4Search("sandbox", ["Chat autocomplete", "Debounce, ms"])).toBe(false);
    expect(matchesStage4Search("   ", [])).toBe(true);
    expect(matchesStage4Search("miss", [undefined, null])).toBe(false);
  });
});
