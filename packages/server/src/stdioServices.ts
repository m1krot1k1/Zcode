import {
  createLocalServices,
  createRemoteBrowserControlExecutor,
  type ZCodeAgentCommandResolver,
} from "@zcode/services/node";
import type { IChannel } from "@zcode/rpc";
import { parseServiceAuthorityMode, resolveRemoteAgentNetworkFromEnv } from "@zcode/shared";

// The Agent network handoff resolver lives in @zcode/shared (`remoteAgentNetwork.ts`)
// and is re-exported here for this surface's existing callers: the Source Server
// core reads the same function, so the two entries can no longer drift apart.
export { resolveRemoteAgentNetworkFromEnv };

interface CreateStdioServicesOptions {
  topicResourceRelayChannel?: () => IChannel;
  browserControlRelayChannel?: () => IChannel;
  env?: Record<string, string | undefined>;
  zcodeBuiltinProviderConfigFilePath: string;
  zcodeAgentCommandResolver?: ZCodeAgentCommandResolver;
}

export function createStdioServices(options: CreateStdioServicesOptions) {
  const env = options.env ?? process.env;
  const authorityModeParseResult = parseServiceAuthorityMode(env);
  const remoteAgentNetwork = resolveRemoteAgentNetworkFromEnv(env);
  // 远程 Desktop 的呈现能力必须从 stdio 入口收到的 authority mode 进入 Services 推导链。
  // 测试注入 resolver 只用于在 spawn 前观察最终命令，不改变生产默认 resolver。
  // 这个入口的 env 在进程启动时就是最终的，所以把已解析值直接包装成 resolver 即可 ——
  // 两种入口因此共用同一条“每次 spawn 读取”的路径。
  const services = createLocalServices({
    zcodeBuiltinProviderConfigFilePath: options.zcodeBuiltinProviderConfigFilePath,
    topicResourceRelayChannel: options.topicResourceRelayChannel,
    browserControlExecutor:
      authorityModeParseResult.mode === "desktop-attached-remote" &&
      options.browserControlRelayChannel
        ? createRemoteBrowserControlExecutor(options.browserControlRelayChannel)
        : undefined,
    serviceAuthorityMode: authorityModeParseResult.mode,
    zcodeAgentCommandResolver: options.zcodeAgentCommandResolver,
    resolveRemoteAgentNetwork: async () => remoteAgentNetwork,
  });

  return {
    authorityModeParseResult,
    services,
  };
}
