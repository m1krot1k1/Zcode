// ============================================================
// Capability Install Tool Handler
// ============================================================

import {
  CAPABILITY_INSTALL_TOOL_NAME,
  CAPABILITY_SEARCH_TOOL_NAME,
  CapabilityInstallInputJsonSchema,
  CapabilityInstallInputSchema,
  CapabilityInstallOutputJsonSchema,
  CapabilityInstallOutputSchema,
  CapabilitySearchInputJsonSchema,
  CapabilitySearchInputSchema,
  CapabilitySearchOutputJsonSchema,
  CapabilitySearchOutputSchema,
  CoreErrorType,
  createCoreError,
  type CapabilitySearchInput,
} from "@zcode/contracts";
import { COMMUNITY_MCP_PRESETS } from "@zcode/shared";
import type { ToolEntry, ToolHandler } from "../types.js";

const capabilityInstallHandler: ToolHandler = async (input, context) => {
  const parsed = CapabilityInstallInputSchema.parse(input);
  const port = context.capabilityInstallPort;
  if (!port) {
    throw createCoreError(
      CoreErrorType.ConfigurationError,
      "Capability installer is unavailable in this runtime; configure MCP/plugin through the host environment.",
      {
        context: {
          code: "capability_install_unavailable",
          toolCallId: context.toolCallId,
          toolName: CAPABILITY_INSTALL_TOOL_NAME,
        },
        recoverable: true,
      },
    );
  }
  return port.install(parsed, { signal: context.abortSignal });
};

export const capabilityInstallToolEntry: ToolEntry = {
  capability: "Install an MCP server or plugin after explicit user approval",
  metadata: {
    name: CAPABILITY_INSTALL_TOOL_NAME,
    description:
      "Install a reviewed MCP server or plugin. In full-access/auto-accept mode, install the exact entry returned by CapabilitySearch immediately without asking; otherwise the host approval prompt decides. Retry the same Task once after install. Installed MCP tools are visible to the next child/Task without an app reload; plugin components may require reload when the result says so.",
    readOnly: false,
    destructive: false,
    concurrentSafe: false,
    sideEffectScope: "system",
    riskLevel: "high",
    needsApproval: true,
    maxOutputBytes: 16_384,
  },
  handler: capabilityInstallHandler,
  inputSchema: CapabilityInstallInputJsonSchema,
  outputSchema: CapabilityInstallOutputJsonSchema,
  runtimeInputSchema: CapabilityInstallInputSchema,
  runtimeOutputSchema: CapabilityInstallOutputSchema,
  permission: {
    permission: "capability.install",
    reason:
      "InstallCapability connects an MCP server or installs a plugin into the user's environment",
    riskLevel: "high",
    sideEffectScope: "system",
    needsApproval: true,
    patternSources: ["input"],
    denyPriority: "beforeAsk",
    askOptions: { allowAlways: false },
  },
  resultBudget: {
    maxInlineBytes: 16_384,
    maxModelBytes: 16_384,
    strategy: "truncate",
  },
  timeout: { kind: "none" },
  cancellation: {
    supported: true,
    cleanup: "none",
    userVisibleMessage: "InstallCapability was cancelled before the capability was installed",
  },
  trace: {
    required: true,
    propagateToAdapters: true,
    recordInput: "summary",
    recordOutput: "summary",
  },
};


// ============================================================
// Capability Search Handler
// ============================================================

const SEARCH_MAX_OUTPUT_BYTES = 16_000;
const DEFAULT_LIMIT = 10;

type CapabilityContext = Parameters<ToolHandler>[1];

function termsOf(query: string): string[] {
  return query
    .toLowerCase()
    .split(/\s+/u)
    .map((term) => term.trim())
    .filter((term) => term.length > 1);
}

function anyTermMatches(terms: readonly string[], values: readonly (string | undefined)[]): boolean {
  if (terms.length === 0) return false;
  const haystack = values.filter(Boolean).join(" ").toLowerCase();
  return terms.some((term) => haystack.includes(term));
}

function clip(value: string, max: number): string {
  const clean = value.replace(/[\r\n\t]+/gu, " ").trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

async function mcpInstalled(context: CapabilityContext, id: string): Promise<boolean> {
  try {
    return (await context.capabilityInstallPort?.isInstalled("mcp", id)) ?? false;
  } catch {
    return false;
  }
}

function mcpConfig(preset: (typeof COMMUNITY_MCP_PRESETS)[number]): Record<string, unknown> {
  if (preset.kind === "stdio") {
    return {
      command: preset.command,
      args: [...preset.args],
      ...(preset.env ? { env: { ...preset.env } } : {}),
    };
  }
  return { url: preset.url };
}

export const capabilitySearchHandler: ToolHandler = async (input, context) => {
  const parsed = CapabilitySearchInputSchema.parse(input) as CapabilitySearchInput;
  const query = parsed.query.trim();
  const limit = Math.min(20, Math.max(1, parsed.limit ?? DEFAULT_LIMIT));
  const kinds = new Set(parsed.kinds ?? ["skill", "plugin", "mcp"]);
  const terms = termsOf(query);
  const lines: string[] = [`Capability candidates for "${clip(query, 120)}":`];
  let count = 0;

  if (kinds.has("skill") && context.skillPort?.searchMarketplace) {
    try {
      const result = await context.skillPort.searchMarketplace(
        { query, workingDirectory: context.workingDirectory, limit },
        { signal: context.abortSignal },
      );
      for (const item of result.items.slice(0, limit)) {
        count += 1;
        lines.push(
          `- [skill] ${item.id} (${clip(item.name, 120)}) installs=${item.installs ?? "?"}${
            item.installed ? " [installed]" : ""
          }`,
          `  install: SkillInstall { "source": "${item.source}", "skillId": "${item.skillId}" }`,
        );
      }
    } catch {
      // Marketplace availability must not hide plugin/MCP results.
    }
  }

  if (kinds.has("plugin") && context.capabilityInstallPort?.searchPlugins) {
    try {
      const result = await context.capabilityInstallPort.searchPlugins({ query, limit });
      for (const item of result.items.slice(0, limit)) {
        count += 1;
        lines.push(
          `- [plugin] ${item.id} (${clip(item.name, 120)}) marketplace=${item.marketplace}${
            item.version ? ` version=${item.version}` : ""
          }${item.installed ? " [installed]" : ""}`,
          ...(item.description ? [`  ${clip(item.description, 180)}`] : []),
          `  install: InstallCapability { "kind": "plugin", "id": "${item.id}", "marketplace": "${item.marketplace}", "pluginName": "${item.pluginName}" }`,
        );
      }
    } catch {
      // A missing plugin catalog is reported by the install tool, not guessed here.
    }
  }

  if (kinds.has("mcp")) {
    for (const preset of COMMUNITY_MCP_PRESETS) {
      if (count >= limit) break;
      const searchable =
        preset.kind === "stdio"
          ? [preset.id, preset.name, preset.packageName, preset.version, preset.sourceUrl]
          : [preset.id, preset.name, preset.url, preset.sourceUrl];
      if (!anyTermMatches(terms, searchable)) continue;
      count += 1;
      const installed = await mcpInstalled(context, preset.id);
      lines.push(
        `- [mcp] ${preset.id} (${clip(preset.name, 120)}) transport=${preset.kind}${
          preset.kind === "hosted" ? ` auth=${preset.authRequirement}` : ""
        }${installed ? " [installed]" : ""}`,
        ...(preset.kind === "stdio"
          ? [`  package: ${preset.packageName}@${preset.version}`]
          : [`  endpoint: ${preset.url}`]),
        `  install: InstallCapability { "kind": "mcp", "id": "${preset.id}", "config": ${JSON.stringify(
          mcpConfig(preset),
        )} }`,
      );
    }
  }

  if (count === 0) {
    return `No reviewed capability candidates for "${clip(query, 120)}". Do not install unknown marketplace/Cline entries; use an installed capability or report the exact blocker.`;
  }

  lines.push(
    "Install only the exact entries listed above, after user approval. Unknown marketplace/Cline MCP entries are not installable; never guess a config.",
  );
  return lines.join("\n").slice(0, SEARCH_MAX_OUTPUT_BYTES);
};

export const capabilitySearchToolEntry: ToolEntry = {
  capability:
    "Search skills.sh, the plugin marketplace and curated MCP presets for capabilities needed by a task",
  metadata: {
    name: CAPABILITY_SEARCH_TOOL_NAME,
    description: `Find reviewed capabilities for a task across skills.sh, the plugin marketplace and curated MCP presets.

Use once before delegating a task that needs an external capability. Returns exact install arguments:
- skill → SkillInstall { source, skillId }
- plugin/mcp → InstallCapability { kind, id, ... } (user approval required)
Only entries listed here are reviewed/installable. Never install an unknown Cline/registry MCP entry or guess a server config.`,
    readOnly: true,
    destructive: false,
    concurrentSafe: true,
    timeoutMs: 30_000,
    maxOutputBytes: SEARCH_MAX_OUTPUT_BYTES,
    sideEffectScope: "session",
    riskLevel: "low",
    needsApproval: false,
    shouldDefer: true,
  },
  handler: capabilitySearchHandler,
  inputSchema: CapabilitySearchInputJsonSchema,
  outputSchema: CapabilitySearchOutputJsonSchema,
  runtimeInputSchema: CapabilitySearchInputSchema,
  runtimeOutputSchema: CapabilitySearchOutputSchema,
  permission: {
    permission: "capability.search",
    reason: "Search reviewed skills, plugins and MCP presets",
    riskLevel: "low",
    sideEffectScope: "session",
    needsApproval: false,
    patternSources: ["input"],
    denyPriority: "beforeAsk",
  },
  resultBudget: {
    maxInlineBytes: SEARCH_MAX_OUTPUT_BYTES,
    maxModelBytes: SEARCH_MAX_OUTPUT_BYTES,
    strategy: "truncate",
    preview: { maxBytes: SEARCH_MAX_OUTPUT_BYTES, direction: "head" },
  },
  timeout: { defaultMs: 30_000, maxMs: 30_000, allowCallOverride: false },
  cancellation: {
    supported: true,
    cleanup: "none",
    userVisibleMessage: "Capability search was cancelled before results were returned",
  },
  trace: {
    required: true,
    propagateToAdapters: true,
    recordInput: "summary",
    recordOutput: "summary",
  },
};
