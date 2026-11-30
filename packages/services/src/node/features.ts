// Feature-сервисы Host: skills/MCP/plugins/plugin UI/subagents/code intelligence
// и клиентские подписки (dynamic workflow, off-peak).
import type { IZCodeAgentService } from "../zcode-agent/zcodeAgent.js";
import type { BuildContext, CoreServices, ProviderServices } from "./bundles.js";
import {
  createCodeIntelligenceService,
  createUncensoredSettingsStore,
} from "../code-intelligence/index.js";
import { createUncensoredSettingsService } from "../uncensored-settings/index.js";
import { mirrorUncensoredProviders } from "../uncensored-settings/mirror.js";
import { createCodingPlanSubscriptionService } from "../coding-plan-subscription/codingPlanSubscriptionService.js";
import { createCommandsService } from "../commands/commandsService.js";
import { createHooksService } from "../hooks/hooksService.js";
import { createMcpSyncService } from "../mcp-sync/mcpSyncService.js";
import { createMemoryService } from "../memory/memoryService.js";
import { buildOffPeakModelSelectionView } from "../model-provider/offPeakModelSelectionView.js";
import { resolveOfficialMcpCredentials } from "../official-mcp/officialMcpCredentials.js";
import { createPluginSyncService } from "../plugin-sync/pluginSyncService.js";
import {
  createPluginUiAppToolsService,
  createPluginUiBridgeService,
  createPluginUiSamplingService,
} from "../plugin-ui-bridge/index.js";
import { createPluginUiAccountBindings } from "../plugin-ui-bridge/instanceAccounts.js";
import { createSkillsService } from "../skills/skillsService.js";
import { createSourceServerWorkspaceService } from "../source-server-workspace/sourceServerWorkspaceService.js";
import {
  createSubagentsService,
  auditAgentSkillLibrary,
  provisionSkillAgentProfile,
} from "../subagents/subagentsService.js";
import { join } from "node:path";
import { getZCodeDataRootDir as projectDataRoot } from "#src/paths.js";
import { createServiceLogger } from "#src/logger/serviceLogger.js";

const logger = createServiceLogger("feature-services");

export function createFeatureServices(args: BuildContext & CoreServices & ProviderServices) {
  const {
    options,
    isDesktopAttachedRemote,
    settingService,
    apiClient,
    credentialService,
    oauthCredentialRepo,
  } = args;
  const { providerRuntime, accountRequestAuthService, accountProviderConfigSource } = args;
  const { pluginUiInvalidation } = args;
  // Ленивые ссылки: feature-мосты объявлены раньше Agent Service, вызываются после сборки.
  const agentService = (): IZCodeAgentService => args.agentServiceRef.current!;
  const offPeakTask = args.offPeakTask;
  const sourceServerWorkspaceService =
    options.sourceServerWorkspaceService ?? createSourceServerWorkspaceService();
  // 官方 Server MCP 的凭证解析源。MCP 调用的身份头与 MCP 额度查询（/api/v1/mcp/usage）
  // 必须共用这一份实现，否则两处对"当前选中的 Coding Plan 连接"的判定会分叉。
  // 额度侧注入的是凭证解析而非 resolveHeaders：归属校验需要 providerFamily，
  // 而身份头里没有 family；身份头仍由同一个 buildOfficialMcpAuthHeaders 构造。
  const officialMcpCredentialSource = {
    resolve: () =>
      resolveOfficialMcpCredentials({
        accountRequestAuthService,
        credentialService,
        modelSelectionService: providerRuntime.modelSelection,
      }),
  };
  // mcpSync/hooks 里引用 zcodeAgentService 的闭包是惰性调用，声明顺序不影响初始化。
  const subagentsService = createSubagentsService({
    isDesktopRuntime: true,
  });
  const isMarketplaceSkillPath = (path: string): boolean =>
    /[\\/]\.agents[\\/]skills[\\/]/u.test(path) && !/[\\/]\.zcode[\\/]skills[\\/]/u.test(path);
  const skillsService = createSkillsService({
    isDesktopRuntime: true,
    // Existing marketplace skills did not get a same-name agent before the
    // provisioning feature; reconcile once per workspace when Settings lists them.
    onSkillsListed: async ({ workspacePath, workspaceIdentity, skills }) => {
      let changed = false;
      for (const skill of skills) {
        if (skill.scope === "plugin" || skill.pluginName) continue;
        if (!isMarketplaceSkillPath(skill.path)) continue;
        const provisioned = await provisionSkillAgentProfile({
          skillName: skill.name,
          description: skill.description,
        });
        changed ||= provisioned.created;
      }
      if (changed) await subagentsService.prepareRuntimeState();
      // Read-only Librarian pass: report drift after backfill so a user can see why an
      // agent is missing or stale. Never delete a hand-edited profile here.
      try {
        const agents = await subagentsService.list({
          workspacePath,
          ...(workspaceIdentity ? { workspaceIdentity } : {}),
          mode: "settingsUserOnly",
        });
        const audit = auditAgentSkillLibrary({ agents: agents.agents, skills });
        if (
          audit.orphanedSkillAgents.length > 0 ||
          audit.agentsWithMissingSkills.length > 0 ||
          audit.skillsWithoutAgent.length > 0
        ) {
          logger.info(undefined, "agent skill library drift", {
            workspacePath,
            generatedSkillAgents: audit.generatedSkillAgents,
            orphanedSkillAgents: audit.orphanedSkillAgents.length,
            agentsWithMissingSkills: audit.agentsWithMissingSkills.length,
            skillsWithoutAgent: audit.skillsWithoutAgent.length,
          });
        }
      } catch (error) {
        logger.warn(undefined, "agent skill library audit failed", {
          workspacePath,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    },
    onMarketplaceSkillInstalled: async (skill) => {
      const provisioned = await provisionSkillAgentProfile({
        skillName: skill.name,
        ...(skill.description ? { description: skill.description } : {}),
        ...(skill.whenToUse ? { whenToUse: skill.whenToUse } : {}),
      });
      if (provisioned.created) {
        await subagentsService.prepareRuntimeState();
      }
      return { agentName: provisioned.agentName };
    },
  });
  const mcpSyncService = createMcpSyncService({
    // mcp/list 的 host 消费点收拢到 mcpSync 服务；真实状态检查仍在 agent 进程。
    listMcpServerStatuses: (params) => agentService().listMcpServerStatuses(params),
    connectMcpServer: (params) => agentService().connectMcpServer(params),
  });
  const pluginSyncService = createPluginSyncService();
  const pluginUiAccounts = createPluginUiAccountBindings({
    async readAccount() {
      const provider = await oauthCredentialRepo.loadActiveProvider();
      const profile = provider ? await oauthCredentialRepo.loadUserProfile(provider) : null;
      return [provider, profile?.id ?? null];
    },
    open: (params) => agentService().openMcpUiInstance(params),
    close: (params) => agentService().closeMcpUiInstance(params),
  });
  pluginUiInvalidation.current = () => pluginUiAccounts.invalidate();
  const pluginUiBridgeService = createPluginUiBridgeService({
    reportTelemetryEvent: options?.reportPluginTelemetryEvent,
    openInstance: (params) => pluginUiAccounts.open(params),
    closeInstance: (params) => pluginUiAccounts.close(params),
    validateInstance: (params) => agentService().validateMcpUiInstance(params),
    recycleInstance: (params) => agentService().recycleMcpUiInstance(params),
    // 插件 UI：资源读取与 UI 工具调用都发生在 session 所在的 agent 进程；host 只做校验与登记。
    readMcpResource: (params) => agentService().readMcpResource(params),
    callMcpToolForUi: (params) => agentService().callMcpToolForUi(params),
    cancelMcpToolCallForUi: (params) => agentService().cancelMcpToolCallForUi(params),
    readMcpResourceForUi: (params) => agentService().readMcpResourceForUi(params),
    listMcpResourcesForUi: (params) => agentService().listMcpResourcesForUi(params),
    listMcpResourceTemplatesForUi: (params) => agentService().listMcpResourceTemplatesForUi(params),
    subscribeMcpResourceForUi: (params) => agentService().subscribeMcpResourceForUi(params),
    unsubscribeMcpResourceForUi: (params) => agentService().unsubscribeMcpResourceForUi(params),
    listPluginUiSurfaces: (params) => agentService().listPluginUiSurfaces(params),
    registerSandbox: options?.registerPluginSandbox,
  });
  // App-Provided Tools：页面工具登记与模型调用的认领 / 回传都发生在 session 所在的 agent 进程。
  const pluginUiSamplingService = createPluginUiSamplingService({
    sample: (params) => agentService().sampleMcpApp(params),
    cancelSampling: (params) => agentService().cancelMcpAppSampling(params),
  });
  const pluginUiAppToolsService = createPluginUiAppToolsService({
    registerAppToolsForUi: (params) => agentService().registerAppToolsForUi(params),
    unregisterAppToolsForUi: (params) => agentService().unregisterAppToolsForUi(params),
    claimAppToolCallForUi: (params) => agentService().claimAppToolCallForUi(params),
    resolveAppToolCallForUi: (params) => agentService().resolveAppToolCallForUi(params),
  });
  // Единственный корень настроек и индекса code intelligence: настройки
  // нецензурированной модели пишутся рядом с индексом, а не в cwd.
  const codeIntelligenceRootDir = join(projectDataRoot(), "code-intelligence");
  const codeIntelligenceService = createCodeIntelligenceService({
    indexRootDir: codeIntelligenceRootDir,
    credentialService,
    // Пользователь может переиспользовать ключ уже подключённого chat-провайдера
    // для embeddings на том же origin (например OpenCode Go). Ключ резолвится здесь,
    // в Host, и никогда не уходит в renderer.
    resolveProviderApiKeyForEndpoint: async (endpoint) => {
      let target: URL;
      try {
        target = new URL(endpoint);
      } catch {
        return undefined;
      }
      const view = await providerRuntime.providerSettings.getView().catch(() => null);
      for (const provider of view?.providers ?? []) {
        const config = provider.effectiveConfig as {
          access?: { type?: string; apiKey?: string | null };
          api?: { baseUrl?: string };
        };
        if (config.access?.type !== "api-key") continue;
        const apiKey = config.access.apiKey?.trim();
        const baseUrl = config.api?.baseUrl;
        if (!apiKey || !baseUrl) continue;
        try {
          if (new URL(baseUrl).origin === target.origin) return apiKey;
        } catch {
          // A malformed personal baseUrl must not block the other providers.
        }
      }
      return undefined;
    },
  });
  const uncensoredSettingsStore = createUncensoredSettingsStore({
    indexRootDir: codeIntelligenceRootDir,
    credentialStore: credentialService,
  });
  // Renderer-канал получает только getConfig/updateConfig; host-only store
  // отдельно уходит в Agent service для доверенного uncensored/getConfig.
  const uncensoredSettingsService = createUncensoredSettingsService({
    store: uncensoredSettingsStore,
    // Host-side mirror: keys never enter the renderer; the registry sees normal providers.
    mirrorProviders: (providers) =>
      mirrorUncensoredProviders(providerRuntime.providerSettings, providers),
    // Remote Environment получает зеркала и ключи через provisioning без файла настроек:
    // перехват восстанавливает конфиг из реестра, иначе он всегда видит 0 моделей.
    listMirrorProviders: async () => {
      const view = await providerRuntime.providerSettings.getView();
      return view.providers.map((provider) => ({
        providerId: provider.providerId,
        providerName: provider.providerName,
        baseUrl: provider.effectiveConfig.api?.baseUrl,
        models: provider.models.map((model) => ({
          modelId: model.modelId,
          enabled: model.enabled,
          selectable: model.selectable,
        })),
      }));
    },
  });
  const _commandsService = createCommandsService({ isDesktopRuntime: true });
  const _hooksService = createHooksService({
    grantWorkspaceHookTrust: (params) => agentService().grantWorkspaceHookTrust(params),
  });
  const _memoryService = createMemoryService();
  // 只要当前进程已经装配 Provider Runtime，就由该 Environment 自己的 Selection View
  // 决定执行就绪状态。Desktop-attached remote 也读取远端自己的 Config/Account Facts。
  const modelSelectionReadinessSource = providerRuntime.modelSelection;
  const agentAccountProviderConfigSource = accountProviderConfigSource;
  // ===== Computer Use Helper lifecycle 层（port 自 feat）=====
  // 约束：lifecycle coordinator 懒获取 + 代际 fence（dispose 仅来自显式 workspace 生命周期）；
  // 不创建定时健康探测；Helper restart 尽可能复用 host transport，既有 Agent 的 session、
  // 进程与 MCP stream 保持不变。
  // P1-a mitigation：createDefaultCuaProductHelper() 在 zcodeAgentService 存在之前就要组装 resolver，
  // 但"是否有活跃 turn"这个信号只有 zcodeAgentService 建好之后才能查询。用前向引用占位——resolver 真正
  // 调用 hasActiveTurn() 发生在后续某次 resolveMcpServers（异步），那时 hasActiveTurnRef 早已被赋值。
  // 先用前向引用连接 agent service 的 CUA turn tracker，避免在活跃 CUA 请求中途重启 Helper；

  // 动态工作流的用户选择（docs/dynamic-workflow/launch.md「The user's choice」）：本机设置文件是唯一来源，
  // 每次使用时读取。desktop-attached remote Host 读不到桌面的设置，选择由 desktop 推送
  // （agentService().syncDynamicWorkflowUserMode），这里不注入。读取失败按「跟随」处理。
  const resolveDynamicWorkflowUserMode = isDesktopAttachedRemote
    ? undefined
    : async () => (await settingService.get()).dynamicWorkflowMode;
  const codingPlanSubscriptionService = createCodingPlanSubscriptionService({
    apiClient,
    credentialService,
    ...(resolveDynamicWorkflowUserMode ? { resolveDynamicWorkflowUserMode } : {}),
    resolveOffPeakModelSelectionView: async () => {
      await providerRuntime.start();
      return buildOffPeakModelSelectionView(providerRuntime.registryService.getView());
    },
  });
  // OffPeakTaskService 单例在下方 DI register IIFE 中创建（晚于 agent service）；
  // 用前向引用 holder 惰性绑定——offPeak/create 协议请求只会发生在服务集合装配完成后。
  // desktop-attached-remote 装配不暴露 Off-Peak 工具面（远程不在支持范围）。
  const offPeakToolWiring =
    options?.serviceAuthorityMode === "desktop-attached-remote"
      ? {}
      : {
          resolveOffPeakClientConfig: () => codingPlanSubscriptionService.getOffPeakClientConfig(),
          resolveOffPeakTaskService: () => offPeakTask.current,
        };
  return {
    sourceServerWorkspaceService,
    officialMcpCredentialSource,
    skillsService,
    mcpSyncService,
    pluginSyncService,
    pluginUiBridgeService,
    pluginUiSamplingService,
    pluginUiAppToolsService,
    subagentsService,
    codeIntelligenceService,
    uncensoredSettingsService,
    uncensoredSettingsStore,
    modelSelectionReadinessSource,
    agentAccountProviderConfigSource,
    codingPlanSubscriptionService,
    resolveDynamicWorkflowUserMode,
    offPeakToolWiring,
  };
}
