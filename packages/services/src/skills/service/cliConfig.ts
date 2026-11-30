/**
 * CLI config（`~/.zcode/cli/config.json`）读取与技能开关持久化。
 * 技能开关只按 SKILL.md 路径写入 config.skills，不引入额外状态文件。
 */
import { readUserConfig, updateUserConfig } from "../../fs/atomicFileUtils.js";
import { isObjectRecord } from "./valueGuards.js";

export function normalizeSkillConfigPath(path: string): string {
  return path.replaceAll("\\", "/");
}

export async function readCliConfigFile(): Promise<Record<string, unknown>> {
  // 统一走 config-store：JSON 损坏时抛错并保留备份，不再静默当成空对象后覆盖写回。
  return readUserConfig();
}

function readSkillEnabledMapFromConfig(config: Record<string, unknown>): Record<string, boolean> {
  const skillsConfig = isObjectRecord(config.skills) ? config.skills : {};
  const result: Record<string, boolean> = {};
  for (const [path, value] of Object.entries(skillsConfig)) {
    if (isObjectRecord(value) && typeof value.enable === "boolean") {
      result[normalizeSkillConfigPath(path)] = value.enable;
    }
  }
  return result;
}

export async function readSkillEnabledMap(): Promise<Record<string, boolean>> {
  return readSkillEnabledMapFromConfig(await readCliConfigFile());
}

export async function writeSkillEnabledMap(next: Record<string, boolean>): Promise<void> {
  // 读、改、写必须在同一把锁内，否则会覆盖并发写入的 mcp/plugins/command 段。
  await updateUserConfig((current) => {
    const skillsConfig = isObjectRecord(current.skills) ? { ...current.skills } : {};
    for (const [path, enable] of Object.entries(next).sort(([left], [right]) =>
      left.localeCompare(right),
    )) {
      // 技能开关之前分散在 workspace/provider/context 状态文件，导致同一技能在不同入口表现不一致。
      // 现在只按 SKILL.md 路径写入 CLI config 的 skills 字段，避免额外迁移或旧文件副作用。
      const normalizedPath = normalizeSkillConfigPath(path);
      if (enable) {
        // 开启态是默认值，不应落盘成 `{ enable: true }`；删除 override 才能跟随插件/默认配置变化。
        delete skillsConfig[normalizedPath];
      } else {
        skillsConfig[normalizedPath] = { enable };
      }
    }
    // 复制顶层对象后再增删 skills，避免原地修改 current 导致 store 误判“无变化”。
    const nextConfig: Record<string, unknown> = { ...current };
    if (Object.keys(skillsConfig).length > 0) {
      nextConfig.skills = skillsConfig;
    } else {
      delete nextConfig.skills;
    }
    return nextConfig;
  });
}
