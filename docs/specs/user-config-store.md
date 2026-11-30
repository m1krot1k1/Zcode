# 用户 CLI 配置 store（`~/.zcode/cli/config.json`）

- 状态：已实施（spec + code + regression tests）
- 日期：2026-11-30
- 适用范围：`packages/services/src/commands/service/userConfigStore.ts`（唯一所有者）、
  `packages/services/src/fs/atomicFileUtils.ts`（受管模块转发入口）、
  `packages/services/src/{mcp-sync,plugin-sync,commands,skills}/service/*`（消费者）
- 测试：`packages/services/test/userConfigStore.test.ts`，以及 mcp/plugin/commands/skills 既有套件

## 1. 问题

`~/.zcode/cli/config.json` 同时被四个模块读写，路径相同但各自实现 read-modify-write：

| 模块        | 修改前位置                                    | 写入内容                                   | 锁  | 读损坏 JSON |
| ----------- | --------------------------------------------- | ------------------------------------------ | --- | ----------- |
| mcp-sync    | `mcp-sync/service/serverMapConfig.ts:109-115` | `mcp.servers`、`mcp.<dir>` legacy override | 无  | 抛错        |
| plugin-sync | `plugin-sync/service/userConfig.ts:60-71`     | `plugins.dirs` / `plugins.enabledPlugins`  | 无  | 抛错        |
| commands    | `commands/service/userConfig.ts:21-35`        | `command`                                  | 无  | 返回 `{}`   |
| skills      | `skills/service/cliConfig.ts:25-31,66-69`     | `skills`                                   | 无  | 返回 `{}`   |

后果：

- 两个模块同时保存时，后写者用自己读到的旧快照覆盖对方刚写入的 section。
- commands/skills 把读取失败（包括 JSON 损坏）当成空对象，下一次写入会把 provider、MCP、
  secret 等不相关配置整体抹掉。
- 普通 `writeFile` 不是原子替换，进程崩溃时读者可能看到截断 JSON。

## 2. 决策

### 2.1 范围内的唯一所有者与唯一写路径

`packages/services/src/commands/service/userConfigStore.ts` 是 mcp-sync、plugin-sync、commands、
skills 四个写入口对 `~/.zcode/cli/config.json` 的唯一读写入口，负责路径解析、锁、原子写和损坏
处理。调用方不得再自行 `readFile`/`writeFile` 该路径，也不得在 store 外先读后写。

对外 API：

```ts
resolveUserHomeDir(): string
getUserCliConfigPath(): string
readUserConfig(): Promise<Record<string, unknown>>
updateUserConfig(
  mutator: (current) => Record<string, unknown> | null | undefined | Promise<...>,
): Promise<Record<string, unknown>>
class UserConfigCorruptionError // code: "USER_CONFIG_CORRUPT"，含 filePath/backupPath
```

- `mutator` 返回新的完整配置对象；返回 `null`/`undefined` 表示本次无需写入。
- `readUserConfig` 不加锁：写入是 rename 原子替换，读者只会看到完整快照。
- 文件不存在返回 `{}`；父目录由 `withFileLock` / 原子写自动创建。

模块位置说明：四个消费者都是 `architecture-policy.yaml` 里的 managed 模块，跨模块只能走
已登记的 publicEntrypoints；policy 不为新目录临时加条目，因此 store 放在已受管的
`commands/service` 内，并由未受管的 `fs/atomicFileUtils.ts` 只做 re-export 转发。store 本身
不依赖任何业务模块，避免环。

### 2.2 写入事件顺序

```text
getUserCliConfigPath()
  → withFileLock(config.json)
      → read config.json
          - ENOENT → {}
          - JSON 解析失败 / 顶层非对象 → backupCorruptFile + throw UserConfigCorruptionError
      → mutator(current)
          - null/undefined/同一对象 → 不写，返回 current
      → JSON.stringify(next, null, 2) + "\n"
      → 同目录临时文件（mode 0600）
      → rename(temp, config.json)（Windows EPERM/EBUSY/EACCES 有界重试）
  → release lock
```

`withFileLock` 来自 `@zcode/shared/node`：进程内按路径 FIFO，进程间用 OS 锁文件；锁覆盖整个
read-modify-write，因此并发更新看到的是前一次提交后的完整配置。

### 2.3 不变量

- 同一时刻只有一个 writer 在 read-modify-write；不同 section 的并发更新全部保留。
- 读者只会看到旧的完整 JSON 或新的完整 JSON，看不到半截文件。
- 新文件权限为 `0600`（临时文件创建时指定，rename 后随文件保留；Windows 上 mode 不生效）。
- JSON 格式与 key 名保持不变：两空格缩进、结尾换行、`mcp.servers` / `plugins.dirs` /
  `plugins.enabledPlugins` / `command` / `skills` 均未改名。
- 损坏文件绝不按 `{}` 继续写：先按内容哈希备份为 `config.json.corrupt-<sha256 前 24 位>.bak`
  （已存在则复用），再抛 `UserConfigCorruptionError`；备份失败仍抛错，不写目标文件。

### 2.4 消费者映射

| 消费者      | 读                                             | 写                                                                       |
| ----------- | ---------------------------------------------- | ------------------------------------------------------------------------ |
| mcp-sync    | `readUserConfig()` + `migrateLegacyEnableFlag` | `updateUserConfig` 内改 `mcp.servers` / 清理 legacy `mcp.<dir>` override |
| plugin-sync | `readUserConfig()` 取 `plugins.*`              | `updateUserConfig` 内合并 `plugins.dirs` / `plugins.enabledPlugins`      |
| commands    | `readUserConfig()` 取 `command`                | `updateUserConfig` 内增删 `command[filePath]`                            |
| skills      | `readUserConfig()` 取 `skills`                 | `updateUserConfig` 内增删 `skills[path]`                                 |

非用户级配置（`~/.agents/mcp.json`、workspace `.zcode/config.json` 等）不属于本 store，
继续使用原有 `readJsonObject` / `writeTextAtomic`。

## 3. 迁移

- 不需要数据迁移：文件路径、JSON 结构和 key 名完全不变。
- 已有 `mcp.servers[*].enable` legacy 字段仍由 mcp-sync 首次读取时折叠为 `enabled`；
  现在写入走 `updateUserConfig`，锁内基于最新文件重算，避免迁移覆盖其它 section。
- 已有损坏文件的用户：首次读取会得到 `UserConfigCorruptionError` 和 `.bak` 路径；修复或
  删除原文件后即可继续使用，store 不会自动清空配置。
- `writeZCodeServersToFile` 无调用方（knip 确认），本次删除；桌面端同名函数属于其自身模块，
  未改动。

## 4. 验证

- `packages/services/test/userConfigStore.test.ts`
  - 缺失文件 → `{}`；写入后 JSON 合法、结尾换行、POSIX mode `0600`。
  - 损坏 JSON：读/写都抛 `USER_CONFIG_CORRUPT`，mutator 未执行，原文件字节不变，`.bak` 内容一致。
  - plugin-sync、skills、commands 三个服务并发更新后，`plugins` / `skills` / `command`
    三个 section 同时存在且内容正确。
- 既有 `mcpSyncService` / `pluginSyncService` / `commandsService` / `skillsService` 单测保持通过。

## 5. 残余风险

- Windows：rename 替换目标文件可能被杀软/索引器短暂占用；共享原子写只对
  `EPERM`/`EBUSY`/`EACCES` 做有界重试，持续占用仍会抛错。文件 mode `0600` 在 Windows 上不生效。
- 网络文件系统 / 跨设备目录：rename 与锁文件语义依赖底层 FS；同目录写入可避免跨卷 rename，
  但 NFS/SMB 上的锁可靠性未验证。
- 进程在写临时文件后、rename 前被杀会留下 `config.json.<pid>.<ts>.<rand>.tmp`；不会污染
  目标文件，但没有自动清理。
- 读路径不加锁，读到的是某一完整快照；需要“读后立即基于同一快照写”的调用方必须使用
  `updateUserConfig`，不能先 `readUserConfig` 再 `updateUserConfig`。
- 损坏配置现在会让 commands/skills 的列表接口抛错（此前静默返回空）；这是 fail-closed 的
  预期行为，调用方需要把错误呈现给用户，而不是重试到覆盖原文件。
- 本次只迁移任务范围内的四个写入口。仓库里仍有其它同文件写入口，尚未共享此锁：
  `packages/services/src/hooks/hooksService.ts`（用户 hooks，`writeZCodeHooksConfig(undefined, …)`）、
  `packages/services/src/settings-sync/settings-sync-service-part3.ts`（
  `addMcpServerToZcodeConfig` / `addPluginDirToConfig`，global scope）、
  `packages/desktop/src/main/mcpUserDirectory/index.ts`（desktop main，本次明确不改）。
  在这些入口迁移前，它们与 store 并发写入仍可能互相覆盖；desktop 侧需要单独的迁移任务。
- `settings-sync` 的 `writeJsonFile` 仍是普通 `writeFile`（非临时文件 + rename）。极短窗口内
  store 读者可能读到半截 JSON 并按 corruption 处理（备份 + 抛错）；迁移该入口后消失。
