import { describe, expect, it } from "vitest";

import {
  marketplaceAutoAcceptSettingsSchema,
  resolveStage4Settings,
  stage4SettingsObjectSchema,
  stage4SettingsPatchSchema,
} from "./settings.js";

/**
 * Marketplace auto-accept policy (skills / plugins / MCP).
 *
 * Contract under test: opt-in defaults, per-kind independence, strict rejection of
 * malformed input, and persistence round-trip through the shared resolver. Service
 * enforcement and UI are out of scope for this slice.
 */
describe("marketplace auto-accept settings", () => {
  it("defaults every kind to disabled for a legacy setting.json", () => {
    const resolved = resolveStage4Settings({});
    expect(resolved.marketplaceAutoAcceptSettings).toEqual({
      skills: false,
      plugins: false,
      mcp: false,
    });
  });

  it("enables skills without enabling plugins or mcp", () => {
    const resolved = resolveStage4Settings({
      marketplaceAutoAcceptSettings: { skills: true, plugins: false, mcp: false },
    });
    expect(resolved.marketplaceAutoAcceptSettings).toEqual({
      skills: true,
      plugins: false,
      mcp: false,
    });
  });

  it("enables plugins without enabling skills or mcp", () => {
    const resolved = resolveStage4Settings({
      marketplaceAutoAcceptSettings: { skills: false, plugins: true, mcp: false },
    });
    expect(resolved.marketplaceAutoAcceptSettings).toEqual({
      skills: false,
      plugins: true,
      mcp: false,
    });
  });

  it("enables mcp without enabling skills or plugins", () => {
    const resolved = resolveStage4Settings({
      marketplaceAutoAcceptSettings: { skills: false, plugins: false, mcp: true },
    });
    expect(resolved.marketplaceAutoAcceptSettings).toEqual({
      skills: false,
      plugins: false,
      mcp: true,
    });
  });

  it("keeps an explicit false instead of falling back to a default", () => {
    const resolved = resolveStage4Settings({
      marketplaceAutoAcceptSettings: { skills: false, plugins: false, mcp: false },
    });
    expect(resolved.marketplaceAutoAcceptSettings).toEqual({
      skills: false,
      plugins: false,
      mcp: false,
    });
  });

  it("fills missing kinds from the per-field default", () => {
    const parsed = marketplaceAutoAcceptSettingsSchema.parse({ skills: true });
    expect(parsed).toEqual({ skills: true, plugins: false, mcp: false });
  });

  it("accepts a partial patch for a single kind without touching the others", () => {
    const patch = stage4SettingsPatchSchema.parse({
      marketplaceAutoAcceptSettings: { mcp: true },
    });
    expect(patch.marketplaceAutoAcceptSettings).toEqual({
      skills: false,
      plugins: false,
      mcp: true,
    });
  });

  it("rejects non-boolean values instead of coercing them", () => {
    for (const bad of ["true", 1, null, {}, []]) {
      expect(
        marketplaceAutoAcceptSettingsSchema.safeParse({ skills: bad }).success,
        `skills=${JSON.stringify(bad)}`,
      ).toBe(false);
    }
  });

  it("rejects unknown keys inside the section", () => {
    expect(
      marketplaceAutoAcceptSettingsSchema.safeParse({ skills: true, unknown: true }).success,
    ).toBe(false);
  });

  it("rejects malformed input through the resolved object schema", () => {
    expect(
      stage4SettingsObjectSchema.safeParse({
        marketplaceAutoAcceptSettings: { plugins: "yes" },
      }).success,
    ).toBe(false);
  });

  it("survives a persistence round-trip with the same values", () => {
    const source = {
      marketplaceAutoAcceptSettings: { skills: true, plugins: false, mcp: true },
    };
    const persisted = JSON.stringify(resolveStage4Settings(source));
    const reloaded = resolveStage4Settings(JSON.parse(persisted));
    expect(reloaded.marketplaceAutoAcceptSettings).toEqual({
      skills: true,
      plugins: false,
      mcp: true,
    });
  });
});
