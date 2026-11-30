import type { McpSyncExportedServer, McpSyncImportResult } from "@zcode/shared";
import { updateUserConfig } from "../../fs/atomicFileUtils.js";
import { ZCODE_MCP_DESCRIPTOR } from "./descriptors.js";
import { rewriteFilesystemMcpConfig } from "./filesystemRewrite.js";
import { getUserZcodeMcpConfigPath, resolveUserHomeDir } from "./paths.js";
import {
  readServerMapFromJson,
  setServerEnabled,
  writeServerMapToJson,
} from "./serverMapConfig.js";
import { collectEffectiveUserMcpRecordByName, normalizeMcpNameKey } from "./userRecords.js";
import { cloneMcpConfig } from "./utils.js";

export async function importMcpServers(params: {
  servers: McpSyncExportedServer[];
  localHomeDir: string;
  localWorkspacePath?: string;
  remoteWorkspacePath?: string;
}): Promise<McpSyncImportResult> {
  const targetPath = getUserZcodeMcpConfigPath();
  const existingByName = await collectEffectiveUserMcpRecordByName();
  const results: McpSyncImportResult["results"] = [];

  // 导入是 read-modify-write：整段放进 config-store 的锁内，避免用导入开始时的旧快照
  // 覆盖并发写入的 plugins/skills/command 段。
  await updateUserConfig((current) => {
    const targetServers = readServerMapFromJson(current, ZCODE_MCP_DESCRIPTOR.configKeyName);
    let changed = false;

    for (const server of params.servers) {
      const nameKey = normalizeMcpNameKey(server.name);
      const existingTarget = targetServers[server.name];
      if (existingTarget) {
        results.push({ name: server.name, status: "skipped", path: targetPath });
        continue;
      }

      const existing = existingByName.get(nameKey);
      if (existing) {
        results.push({
          name: server.name,
          status: "skipped",
          path: existing.path,
        });
        continue;
      }

      try {
        const rewrittenConfig = rewriteFilesystemMcpConfig(
          server.name,
          setServerEnabled(cloneMcpConfig(server.config), server.enabled),
          {
            localHomeDir: params.localHomeDir,
            localWorkspacePath: params.localWorkspacePath,
            remoteHomeDir: resolveUserHomeDir(),
            remoteWorkspacePath: params.remoteWorkspacePath,
          },
        );
        targetServers[server.name] = rewrittenConfig as Record<string, unknown>;
        existingByName.set(nameKey, {
          name: server.name,
          config: rewrittenConfig,
          enabled: server.enabled,
          source: "zcode",
          path: targetPath,
        });
        results.push({ name: server.name, status: "synced", path: targetPath });
        changed = true;
      } catch (error) {
        results.push({
          name: server.name,
          status: "failed",
          path: targetPath,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    return changed
      ? writeServerMapToJson(current, ZCODE_MCP_DESCRIPTOR.configKeyName, targetServers)
      : null;
  });

  return { results };
}
