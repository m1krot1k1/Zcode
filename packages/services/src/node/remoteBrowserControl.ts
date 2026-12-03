import type { IChannel } from "@zcode/rpc";
import type { BrowserBackendDescriptor, BrowserClientMode, BrowserCommand } from "@zcode/shared";
import type { BrowserAmbientContextExecutor } from "#src/zcode-agent/zcodeAgentBrowserAmbientContext.js";

/**
 * Remote Host proxy: browser commands travel over the private reverse channel to the
 * Desktop Window Host, which owns the embedded WebContentsView/СDP. A standalone
 * Source Server has no channel and keeps `browserControlExecutor` undefined.
 */
export function createRemoteBrowserControlExecutor(
  getChannel: () => IChannel,
): BrowserAmbientContextExecutor {
  return {
    async list(input): Promise<BrowserBackendDescriptor[]> {
      return await getChannel().call<BrowserBackendDescriptor[]>("list", input);
    },
    async execute(input): Promise<{ ok: boolean; [key: string]: unknown }> {
      return await getChannel().call<{ ok: boolean; [key: string]: unknown }>("execute", input);
    },
  };
}
