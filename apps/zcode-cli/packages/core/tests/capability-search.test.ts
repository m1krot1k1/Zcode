import { describe, expect, it, vi } from "vitest";
import { COMMUNITY_MCP_PRESETS } from "@zcode/shared";
import { capabilitySearchHandler } from "../src/tool/handlers/capability-install.js";

function context(overrides: {
  skillSearch?: (request: { query: string; limit?: number }) => Promise<unknown>;
  pluginSearch?: (request: { query: string; limit?: number }) => Promise<unknown>;
  installedMcp?: string[];
}) {
  return {
    workingDirectory: "/tmp/workspace",
    abortSignal: new AbortController().signal,
    skillPort: overrides.skillSearch
      ? { searchMarketplace: overrides.skillSearch }
      : undefined,
    capabilityInstallPort: {
      searchPlugins: overrides.pluginSearch,
      isInstalled: async (_kind: string, id: string) =>
        (overrides.installedMcp ?? []).includes(id),
    },
  } as never;
}

describe("CapabilitySearch", () => {
  it("returns exact install instructions for skills, plugins and curated MCP", async () => {
    const preset = COMMUNITY_MCP_PRESETS[0]!;
    const result = await capabilitySearchHandler(
      { query: `security ${preset.name}`, limit: 10 },
      context({
        skillSearch: async () => ({
          query: "security",
          items: [
            {
              id: "owner/repo/security-skill",
              source: "owner/repo",
              skillId: "security-skill",
              name: "Security Skill",
              installs: 1200,
              installed: false,
            },
          ],
        }),
        pluginSearch: async () => ({
          items: [
            {
              id: "security-plugin@zcode-plugins-official",
              name: "Security Plugin",
              marketplace: "zcode-plugins-official",
              pluginName: "Security Plugin",
              installed: false,
            },
          ],
        }),
        installedMcp: [preset.id],
      }),
    );

    expect(result).toContain("[skill] owner/repo/security-skill");
    expect(result).toContain('SkillInstall { "source": "owner/repo", "skillId": "security-skill" }');
    expect(result).toContain("[plugin] security-plugin@zcode-plugins-official");
    expect(result).toContain('InstallCapability { "kind": "plugin"');
    expect(result).toContain(`[mcp] ${preset.id}`);
    expect(result).toContain(`"kind": "mcp", "id": "${preset.id}"`);
    expect(result).toContain("[installed]");
    expect(result).toContain("Install only the exact entries listed above");
  });

  it("fails closed when nothing reviewed matches", async () => {
    const result = await capabilitySearchHandler(
      { query: "definitely-no-such-capability-xyz", kinds: ["plugin"] },
      context({
        pluginSearch: async () => ({ items: [] }),
      }),
    );

    expect(result).toContain("No reviewed capability candidates");
    expect(result).toContain("Do not install unknown");
    expect(result).not.toContain("InstallCapability {");
  });
});
