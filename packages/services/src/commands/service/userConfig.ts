import { getUserCliConfigPath, readUserConfig, resolveUserHomeDir } from "./userConfigStore.js";

export { getUserCliConfigPath, resolveUserHomeDir };

export const ENABLE_OVERRIDE_KEY = "enable";
export const HOME_PREFIX = "~/";

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function readUserCliConfig(): Promise<Record<string, unknown>> {
  // 统一走 config-store：JSON 损坏时抛错并保留备份，不再静默当成空对象。
  return readUserConfig();
}

function readCommandEnabledOverrides(config: Record<string, unknown>): Map<string, boolean> {
  const commandConfig = config.command;
  const overrides = new Map<string, boolean>();
  if (!isRecord(commandConfig)) {
    return overrides;
  }

  for (const [filePath, entry] of Object.entries(commandConfig)) {
    if (isRecord(entry) && typeof entry[ENABLE_OVERRIDE_KEY] === "boolean") {
      overrides.set(filePath, entry[ENABLE_OVERRIDE_KEY]);
    }
  }
  return overrides;
}

export async function readCommandEnabledOverridesFromUserConfig(): Promise<Map<string, boolean>> {
  return readCommandEnabledOverrides(await readUserCliConfig());
}

export function getCommandEnabled(
  filePath: string,
  overrides: ReadonlyMap<string, boolean>,
): boolean {
  return overrides.get(filePath) ?? true;
}

export function setCommandEnabledOverride(
  config: Record<string, unknown>,
  filePath: string,
  enabled: boolean,
): Record<string, unknown> {
  const commandConfig = isRecord(config.command) ? { ...config.command } : {};

  if (enabled) {
    delete commandConfig[filePath];
  } else {
    commandConfig[filePath] = { [ENABLE_OVERRIDE_KEY]: false };
  }

  const nextConfig: Record<string, unknown> = { ...config };
  if (Object.keys(commandConfig).length > 0) {
    nextConfig.command = commandConfig;
  } else {
    delete nextConfig.command;
  }
  return nextConfig;
}
