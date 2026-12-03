import {
  BROWSER_CONTROL_RELAY_CHANNEL,
  zcodeBrowserExecuteParamsSchema,
  zcodeBrowserListParamsSchema,
} from "@zcode/shared";
import type { IServerChannel } from "@zcode/rpc";
import type { IZCodeAgentService, ServiceCollection } from "@zcode/services";
import { IZCodeAgentService as ZCodeAgentServiceDescriptor } from "@zcode/services";
import type { WindowHostAttachmentScope } from "@zcode/shared";
import { browserControlMainBridge } from "./hostProcessBridges.js";

/**
 * Desktop Window Host owns the embedded browser (WebContentsView + CDP). Remote Hosts
 * receive browser commands over the private reverse channel; every request must belong
 * to the physical connection and current logical session, not just a workspace path.
 */
export function createWindowBrowserControlRelay(deps: {
  getPeerAgentService(): IZCodeAgentService | undefined;
  resolveServices(scope: WindowHostAttachmentScope): ServiceCollection;
}) {
  const resolve = (request: {
    remoteSessionId?: string;
    workspaceIdentity?: string;
    workspacePath?: string;
  }) => {
    if (!request.remoteSessionId || !request.workspaceIdentity) {
      throw new Error("Browser control scope missing");
    }
    const peer = deps.getPeerAgentService();
    if (!peer) throw new Error("Browser control source connection unavailable");
    const services = deps.resolveServices({
      kind: "remote",
      remoteSessionId: request.remoteSessionId,
      workspaceIdentity: request.workspaceIdentity,
      workspacePath: request.workspacePath ?? "",
    });
    if (services.get(ZCodeAgentServiceDescriptor) !== peer) {
      throw new Error("Browser control source connection mismatch");
    }
  };

  const channel: IServerChannel = {
    async call<T>(_context: string, command: string, value?: unknown): Promise<T> {
      if (command === "list") {
        const request = zcodeBrowserListParamsSchema.parse(value);
        resolve(request);
        return (await browserControlMainBridge.list()) as T;
      }
      if (command === "execute") {
        const request = zcodeBrowserExecuteParamsSchema.parse(value);
        resolve(request);
        return (await browserControlMainBridge.execute(request)) as T;
      }
      throw new Error("Unsupported browser control operation");
    },
    listen() {
      throw new Error("Browser control events are unavailable");
    },
  };

  return {
    channel,
    dispose() {},
  };
}

export { BROWSER_CONTROL_RELAY_CHANNEL };
