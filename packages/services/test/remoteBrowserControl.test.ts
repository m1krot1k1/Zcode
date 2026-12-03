import { describe, expect, it, vi } from "vitest";
import type { IChannel } from "@zcode/rpc";
import { createRemoteBrowserControlExecutor } from "../src/node/remoteBrowserControl.js";

function createChannel(calls: Array<{ command: string; arg: unknown }>, result: unknown): IChannel {
  return {
    async call<T>(command: string, arg?: unknown): Promise<T> {
      calls.push({ command, arg });
      return result as T;
    },
    listen() {
      throw new Error("not used");
    },
  };
}

describe("remote browser control executor", () => {
  it("forwards list and execute over the private relay channel", async () => {
    const calls: Array<{ command: string; arg: unknown }> = [];
    const browsers = [{ browserId: "iab:remote", type: "iab" }];
    const executor = createRemoteBrowserControlExecutor(() => createChannel(calls, browsers));
    const listInput = {
      requestId: "req-list",
      sessionId: "session-1",
      workspaceKey: "remote:ssh:host:/repo",
      workspacePath: "/repo",
      workspaceIdentity: "remote:ssh:host:/repo",
      remoteSessionId: "remote-1",
      clientMode: "desktop-continuous" as const,
      sessionContext: "live" as const,
    };
    await expect(executor.list(listInput)).resolves.toEqual(browsers);
    expect(calls[0]).toEqual({ command: "list", arg: listInput });

    const executeInput = {
      ...listInput,
      requestId: "req-exec",
      command: { method: "getPageContent" },
    };
    await expect(executor.execute(executeInput)).resolves.toEqual(browsers);
    expect(calls[1]).toEqual({ command: "execute", arg: executeInput });
  });
});
