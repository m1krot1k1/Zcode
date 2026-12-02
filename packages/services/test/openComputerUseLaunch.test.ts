import { describe, expect, it } from "vitest";
import { buildServerRemoteWorkspaceIdentity, ZCODE_CUA_PLUGIN_AUTHORITY_ENV_KEY } from "@zcode/shared";
import { BROKER_SOCKET_ENV } from "../src/cua-permission-broker/index.js";
import { resolveOpenComputerUseLaunchEnv } from "../src/node/cua-helpers.js";

describe("open Computer Use desktop launch", () => {
  const localDesktop = { serviceAuthorityMode: "desktop-local", pluginEnabled: true } as const;

  it.each(["darwin", "win32", "linux"] as const)("admits the open %s runtime without a Helper recipe", (platform) => {
    expect(resolveOpenComputerUseLaunchEnv({ ...localDesktop, platform })).toEqual({
      [BROKER_SOCKET_ENV]: expect.any(String),
      [ZCODE_CUA_PLUGIN_AUTHORITY_ENV_KEY]: expect.stringMatching(/^[a-f0-9]{32}$/u),
    });
  });

  it("keeps the desktop runtime out of remote, standalone and disabled launches", () => {
    expect(resolveOpenComputerUseLaunchEnv({
      ...localDesktop,
      workspaceIdentity: buildServerRemoteWorkspaceIdentity({ serverId: "fixture", workspacePath: "/workspace" }),
    })).toEqual({});
    expect(resolveOpenComputerUseLaunchEnv({ ...localDesktop, serviceAuthorityMode: "desktop-attached-remote" })).toEqual({});
    expect(resolveOpenComputerUseLaunchEnv({ ...localDesktop, serviceAuthorityMode: "standalone-server" })).toEqual({});
    expect(resolveOpenComputerUseLaunchEnv({ ...localDesktop, pluginEnabled: false })).toEqual({});
    expect(resolveOpenComputerUseLaunchEnv({ ...localDesktop, platform: "freebsd" })).toEqual({});
  });
});
