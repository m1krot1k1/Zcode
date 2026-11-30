import { mkdir, mkdtemp, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCommandsService } from "../src/commands/service/commandsService.js";
import {
  getUserCliConfigPath,
  readUserConfig,
  updateUserConfig,
  UserConfigCorruptionError,
} from "../src/commands/service/userConfigStore.js";
import { addPluginDirToUserConfig } from "../src/plugin-sync/service/userConfig.js";
import { writeSkillEnabledMap } from "../src/skills/service/cliConfig.js";

async function makeHome(): Promise<string> {
  return mkdtemp(join(tmpdir(), "zcode-user-config-"));
}

async function readConfigFile(home: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(join(home, ".zcode", "cli", "config.json"), "utf-8")) as Record<
    string,
    unknown
  >;
}

describe("user config store", () => {
  let originalHome: string | undefined;
  let home: string;

  beforeEach(async () => {
    originalHome = process.env.HOME;
    home = await makeHome();
    process.env.HOME = home;
  });

  afterEach(() => {
    process.env.HOME = originalHome;
  });

  it("treats a missing file as empty config and writes a valid 0600 file", async () => {
    await expect(readUserConfig()).resolves.toEqual({});
    await expect(updateUserConfig((current) => ({ ...current, hello: "world" }))).resolves.toEqual({
      hello: "world",
    });

    const filePath = getUserCliConfigPath();
    const parsed = JSON.parse(await readFile(filePath, "utf-8")) as Record<string, unknown>;
    expect(parsed).toEqual({ hello: "world" });
    expect(await readFile(filePath, "utf-8")).toMatch(/\n$/);

    if (process.platform !== "win32") {
      expect((await stat(filePath)).mode & 0o777).toBe(0o600);
    }
  });

  it("backs up corrupt JSON and refuses to overwrite it", async () => {
    const filePath = join(home, ".zcode", "cli", "config.json");
    const corrupt = '{"mcp": {"servers": {';
    await mkdir(join(home, ".zcode", "cli"), { recursive: true });
    await writeFile(filePath, corrupt, "utf-8");

    await expect(readUserConfig()).rejects.toBeInstanceOf(UserConfigCorruptionError);

    const mutation = vi.fn(() => ({ replaced: true }));
    await expect(updateUserConfig(mutation)).rejects.toMatchObject({
      code: "USER_CONFIG_CORRUPT",
    });
    expect(mutation).not.toHaveBeenCalled();
    expect(await readFile(filePath, "utf-8")).toBe(corrupt);

    const backups = (await readdir(join(home, ".zcode", "cli"))).filter((name) =>
      name.startsWith("config.json.corrupt-"),
    );
    expect(backups).toHaveLength(1);
    expect(await readFile(join(home, ".zcode", "cli", backups[0]!), "utf-8")).toBe(corrupt);
  });

  it("keeps sections written by concurrent plugin, skills and commands updates", async () => {
    const commands = createCommandsService();
    const pluginRoot = join(home, "plugins", "demo");
    const skillPath = join(home, "skills", "demo", "SKILL.md");
    const commandPath = join(home, "commands", "demo.md");

    await Promise.all([
      addPluginDirToUserConfig(pluginRoot, "demo@inline", false),
      writeSkillEnabledMap({ [skillPath]: false }),
      commands.setCommandEnabled({ commandId: "demo", filePath: commandPath, enabled: false }),
      addPluginDirToUserConfig(join(home, "plugins", "second"), "second@inline", undefined),
      writeSkillEnabledMap({ [join(home, "skills", "second", "SKILL.md")]: false }),
    ]);

    const config = await readConfigFile(home);
    expect(config.plugins).toEqual({
      dirs: [pluginRoot, join(home, "plugins", "second")],
      enabledPlugins: { "demo@inline": false },
    });
    expect(config.skills).toEqual({
      [skillPath.replaceAll("\\", "/")]: { enable: false },
      [join(home, "skills", "second", "SKILL.md").replaceAll("\\", "/")]: { enable: false },
    });
    expect(config.command).toEqual({ [commandPath]: { enable: false } });
  });
});
