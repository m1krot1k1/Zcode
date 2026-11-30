import { realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  getUserCliConfigPath,
  readUserConfig,
  resolveUserHomeDir,
  updateUserConfig,
} from "../../fs/atomicFileUtils.js";
import { readPluginManifestInfo } from "./pluginManifest.js";
import type { UserPluginConfigState } from "./types.js";
import { isRecord, normalizePluginIdKey, readStringArray } from "./utils.js";

export function getUserZcodeConfigPath(): string {
  return getUserCliConfigPath();
}

export function getUserZcodePluginRoot(): string {
  return join(resolveUserHomeDir(), ".zcode", "plugins");
}

export async function readUserPluginConfigState(): Promise<UserPluginConfigState> {
  const parsed = await readUserConfig();
  const plugins = isRecord(parsed.plugins) ? parsed.plugins : {};
  const enabledPlugins = isRecord(plugins.enabledPlugins) ? plugins.enabledPlugins : {};
  const enabledOverrides = new Map<string, boolean>();
  for (const [pluginId, enabled] of Object.entries(enabledPlugins)) {
    if (typeof enabled === "boolean") {
      enabledOverrides.set(normalizePluginIdKey(pluginId), enabled);
    }
  }
  return {
    dirs: readStringArray(plugins.dirs),
    enabledOverrides,
  };
}

export async function collectConfiguredInlinePluginPathById(): Promise<Map<string, string>> {
  const config = await readUserPluginConfigState();
  const result = new Map<string, string>();
  for (const rawDir of config.dirs) {
    const pluginRoot = resolve(rawDir);
    const canonicalRoot = await realpath(pluginRoot).catch(() => pluginRoot);
    const manifest = await readPluginManifestInfo(canonicalRoot);
    if (!manifest) {
      continue;
    }
    const pluginIdKey = normalizePluginIdKey(manifest.pluginId);
    if (!result.has(pluginIdKey)) {
      result.set(pluginIdKey, canonicalRoot);
    }
  }
  return result;
}

export async function addPluginDirToUserConfig(
  pluginPath: string,
  pluginId: string,
  enabledOverride: boolean | undefined,
): Promise<void> {
  const resolvedPluginPath = resolve(pluginPath);
  // 整个 read-modify-write 在 config-store 的文件锁内完成，避免覆盖并发写入的 mcp/skills/command 段。
  await updateUserConfig((parsed) => {
    const plugins = isRecord(parsed.plugins) ? parsed.plugins : {};
    const dirs = readStringArray(plugins.dirs);
    const nextDirs = dirs.map((item) => resolve(item)).includes(resolvedPluginPath)
      ? dirs
      : [...dirs, resolvedPluginPath];
    const enabledPlugins = isRecord(plugins.enabledPlugins) ? plugins.enabledPlugins : {};
    return {
      ...parsed,
      plugins: {
        ...plugins,
        dirs: nextDirs,
        ...(enabledOverride !== undefined
          ? {
              enabledPlugins: {
                ...enabledPlugins,
                [pluginId]: enabledOverride,
              },
            }
          : Object.keys(enabledPlugins).length > 0
            ? { enabledPlugins }
            : {}),
      },
    };
  });
}
