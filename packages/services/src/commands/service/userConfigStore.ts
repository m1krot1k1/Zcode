/**
 * `~/.zcode/cli/config.json` 的唯一读写入口。
 *
 * 背景：mcp-sync、plugin-sync、commands、skills 四个模块原先各自 read-modify-write 同一文件，
 * 没有共享锁；后写者会用旧快照覆盖别人刚写入的 section。commands/skills 还把读取失败当成空对象，
 * JSON 损坏时继续写会把 provider、MCP、secret 等配置整体抹掉。
 *
 * 不变量：
 * - 读取：文件不存在返回 `{}`；JSON 损坏或顶层不是对象时先按内容备份，再抛
 *   `UserConfigCorruptionError`，绝不返回 `{}`。
 * - 写入：`withFileLock` 覆盖完整 read-modify-write；同目录临时文件 + rename 原子替换；mode 0600。
 * - 路径与解析只在 `getUserCliConfigPath()` / `resolveUserHomeDir()` 收口，调用方不得自行拼接。
 */
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { atomicWritePrivateTextFile, backupCorruptFile, withFileLock } from "@zcode/shared/node";

const USER_CONFIG_DIR_SEGMENTS = [".zcode", "cli"] as const;
const USER_CONFIG_FILE_NAME = "config.json";

class UserConfigUnreadableError extends Error {
  constructor(filePath: string, cause: unknown) {
    super(`无法读取用户配置 ${filePath}`, { cause });
    this.name = "UserConfigUnreadableError";
  }
}

export class UserConfigCorruptionError extends Error {
  readonly code = "USER_CONFIG_CORRUPT" as const;

  constructor(
    readonly filePath: string,
    readonly backupPath: string | null,
    cause: unknown,
  ) {
    // 错误信息直接给出备份位置和下一步动作，避免 UI 只看到 JSON.parse 的原始报错。
    super(
      `用户配置 ${filePath} 已损坏，未执行任何写入${
        backupPath ? `；原文件已备份到 ${backupPath}` : "；原文件备份失败，请先手工复制该文件"
      }`,
      { cause },
    );
    this.name = "UserConfigCorruptionError";
  }
}

type UserConfigMutator = (
  current: Record<string, unknown>,
) =>
  | Record<string, unknown>
  | null
  | undefined
  | Promise<Record<string, unknown> | null | undefined>;

export function resolveUserHomeDir(): string {
  return process.env.HOME?.trim() || process.env.USERPROFILE?.trim() || homedir();
}

export function getUserCliConfigPath(): string {
  return join(resolveUserHomeDir(), ...USER_CONFIG_DIR_SEGMENTS, USER_CONFIG_FILE_NAME);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isErrnoCode(error: unknown, code: string): boolean {
  return (
    typeof error === "object" && error !== null && (error as NodeJS.ErrnoException).code === code
  );
}

async function corruptionError(
  filePath: string,
  cause: unknown,
): Promise<UserConfigCorruptionError> {
  // 备份按内容哈希命名且排他创建；重复读取同一份损坏文件不会产生多份 .bak。
  const backupPath = await backupCorruptFile(filePath).catch(() => null);
  return new UserConfigCorruptionError(filePath, backupPath, cause);
}

async function readUserConfigFile(): Promise<Record<string, unknown>> {
  const filePath = getUserCliConfigPath();
  let raw: string;
  try {
    raw = await readFile(filePath, "utf-8");
  } catch (error) {
    if (isErrnoCode(error, "ENOENT")) {
      return {};
    }
    throw new UserConfigUnreadableError(filePath, error);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch (error) {
    throw await corruptionError(filePath, error);
  }
  if (!isRecord(parsed)) {
    throw await corruptionError(filePath, new Error("用户配置顶层必须是 JSON 对象"));
  }
  return parsed;
}

async function writeUserConfigUnlocked(
  filePath: string,
  config: Record<string, unknown>,
): Promise<void> {
  // 保持既有磁盘格式：两空格缩进 + 结尾换行；临时文件以 0600 创建后 rename，权限随文件一起替换。
  await atomicWritePrivateTextFile(filePath, `${JSON.stringify(config, null, 2)}\n`);
}

/**
 * 读取用户配置。不存在视为空配置；损坏时抛 `UserConfigCorruptionError` 并保留备份。
 * 读取不加锁：写入是 rename 原子替换，读者只会看到完整快照。
 */
export async function readUserConfig(): Promise<Record<string, unknown>> {
  return readUserConfigFile();
}

/**
 * 在文件锁内完成一次 read-modify-write。
 *
 * `mutator` 必须返回新的完整配置对象；返回 `null`/`undefined` 表示无需写入。
 * 禁止在 mutator 外先读再写，否则并发更新仍会互相覆盖。
 */
export async function updateUserConfig(
  mutator: UserConfigMutator,
): Promise<Record<string, unknown>> {
  const filePath = getUserCliConfigPath();
  return withFileLock(filePath, async () => {
    const current = await readUserConfigFile();
    const next = await mutator(current);
    if (next === null || next === undefined || next === current) {
      return current;
    }
    if (!isRecord(next)) {
      throw new TypeError(`updateUserConfig mutator 必须返回普通对象或 null: ${filePath}`);
    }
    await writeUserConfigUnlocked(filePath, next);
    return next;
  });
}
