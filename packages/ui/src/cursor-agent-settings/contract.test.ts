import { describe, expect, it } from "vitest";

import {
  getCursorInstallCommand,
  isCursorHostUnavailable,
  summarizeCursorModels,
  type CursorAgentModelCatalog,
} from "./contract.js";
import { cursorAgentSettingsModule } from "./module.js";

describe("cursor-agent-settings contract", () => {
  it("declares its module manifest", () => {
    expect(cursorAgentSettingsModule.id).toBe("cursor-agent-settings");
    expect(cursorAgentSettingsModule.requires).toEqual(["provider", "shared", "ui"]);
  });

  it("summarizes a Host catalog without inventing model entries", () => {
    const catalog: CursorAgentModelCatalog = {
      status: "available",
      authentication: "not-checked",
      models: [
        { modelId: "composer-1", name: "Composer 1", source: "cli" },
        { modelId: "gpt-5", name: "GPT-5", source: "baseline" },
      ],
    };

    expect(summarizeCursorModels(catalog)).toEqual({
      modelIds: ["composer-1", "gpt-5"],
      names: ["Composer 1", "GPT-5"],
      count: 2,
      includesBaseline: true,
    });
    expect(summarizeCursorModels({ status: "unavailable", diagnostic: "not-found" })).toBeNull();
    expect(summarizeCursorModels(undefined)).toBeNull();
  });

  it("shows the official install command only for non-available CLI statuses", () => {
    const missing = {
      status: "missing" as const,
      diagnostic: "cursor-agent not found",
      installCommand: "curl https://cursor.com/install -fsS | bash",
    };
    expect(getCursorInstallCommand(missing)).toContain("cursor.com/install");
    expect(
      getCursorInstallCommand({
        status: "available",
        version: "2026.11.1",
        executablePath: "/opt/cursor/bin/cursor-agent",
      }),
    ).toBeNull();
    expect(getCursorInstallCommand(undefined)).toBeNull();
  });

  it("distinguishes a missing Host channel from a broken CLI", () => {
    expect(
      isCursorHostUnavailable({
        status: "unavailable",
        diagnostic: "cursor.host-unavailable",
        installCommand: "",
      }),
    ).toBe(true);
    expect(
      isCursorHostUnavailable({
        status: "unavailable",
        diagnostic: "cursor.cli-check-failed",
        installCommand: "",
      }),
    ).toBe(false);
    expect(isCursorHostUnavailable(undefined)).toBe(false);
  });
});
