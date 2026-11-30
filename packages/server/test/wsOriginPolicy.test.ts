import { afterEach, describe, expect, it, vi } from "vitest";
import { once } from "node:events";
import type { ServerType } from "@hono/node-server";
import type { AddressInfo } from "node:net";
import { ServiceCollection } from "@zcode/services";
import { WebSocket } from "ws";
import {
  createHttpServer,
  isWebSocketOriginAllowed,
  resolveAllowedOriginsFromEnv,
  secureTokenEquals,
} from "../src/http.js";

async function waitForListening(server: ServerType): Promise<AddressInfo> {
  if (!server.listening) await once(server, "listening");
  return server.address() as AddressInfo;
}

/**
 * 触发一次真实 WebSocket upgrade，返回握手状态码。
 * 被中间件拒绝时 @hono/node-ws 直接回 `HTTP/1.1 <status>` 并关闭 socket，
 * `ws` 客户端因此走 `unexpected-response` 而不是 `open`。
 */
function websocketStatus(url: string, headers: Record<string, string> = {}): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, { headers });
    const timer = setTimeout(() => {
      socket.terminate();
      reject(new Error(`websocket handshake timeout: ${url}`));
    }, 3_000);
    const finish = (status: number) => {
      clearTimeout(timer);
      resolve(status);
    };
    socket.on("open", () => {
      finish(101);
      socket.terminate();
    });
    socket.on("unexpected-response", (_request, response) => {
      response.resume();
      finish(response.statusCode ?? 0);
      socket.terminate();
    });
    socket.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

describe("WebSocket Origin 策略（纯函数）", () => {
  const loopbackHost = { host: "127.0.0.1:3030" };

  it("允许缺失 Origin 的原生客户端与 file://，拒绝浏览器不透明 origin", () => {
    expect(isWebSocketOriginAllowed({ ...loopbackHost })).toBe(true);
    expect(isWebSocketOriginAllowed({ ...loopbackHost, origin: "" })).toBe(true);
    expect(isWebSocketOriginAllowed({ ...loopbackHost, origin: "file://" })).toBe(true);
    // Origin: null 任何站点都能造出来（sandbox iframe / data:），必须显式白名单。
    expect(isWebSocketOriginAllowed({ ...loopbackHost, origin: "null" })).toBe(false);
  });

  it("允许同源 http 与回环地址上的其他开发端口", () => {
    expect(isWebSocketOriginAllowed({ ...loopbackHost, origin: "http://127.0.0.1:3030" })).toBe(
      true,
    );
    expect(isWebSocketOriginAllowed({ ...loopbackHost, origin: "http://localhost:5173" })).toBe(
      true,
    );
    expect(isWebSocketOriginAllowed({ ...loopbackHost, origin: "http://[::1]:5173" })).toBe(true);
  });

  it("拒绝跨站 Origin，包括伪造的回环 Origin 出现在非回环请求上", () => {
    expect(isWebSocketOriginAllowed({ ...loopbackHost, origin: "https://evil.example.com" })).toBe(
      false,
    );
    // 远端 server 上，任意页面都能声明 Origin: http://localhost，不能因此放行。
    expect(
      isWebSocketOriginAllowed({
        host: "192.168.1.10:3030",
        origin: "http://localhost:5173",
      }),
    ).toBe(false);
    expect(
      isWebSocketOriginAllowed({ host: "192.168.1.10:3030", origin: "http://192.168.1.10:3030" }),
    ).toBe(true);
  });

  it("同源要求 scheme 一致，https 页面不能连明文 server", () => {
    expect(
      isWebSocketOriginAllowed({ host: "example.com:3030", origin: "https://example.com:3030" }),
    ).toBe(false);
    expect(
      isWebSocketOriginAllowed({ host: "example.com:3030", origin: "http://example.com:3030" }),
    ).toBe(true);
    expect(
      isWebSocketOriginAllowed({
        host: "example.com:3030",
        origin: "http://example.com:3030",
        socketEncrypted: true,
      }),
    ).toBe(false);
  });

  it("只在 trustProxy 开启时使用 X-Forwarded-Host/Proto", () => {
    const proxied = {
      host: "127.0.0.1:3030",
      forwardedHost: "studio.example.com",
      forwardedProto: "https",
      origin: "https://studio.example.com",
    };
    // 未信任代理：X-Forwarded-* 可被客户端伪造，必须忽略。
    expect(isWebSocketOriginAllowed(proxied)).toBe(false);
    expect(isWebSocketOriginAllowed({ ...proxied, trustProxy: true })).toBe(true);
    // 多值链取最后一个 hop。
    expect(
      isWebSocketOriginAllowed({
        ...proxied,
        trustProxy: true,
        forwardedHost: "evil.example.com, studio.example.com",
        forwardedProto: "http, https",
      }),
    ).toBe(true);
    expect(
      isWebSocketOriginAllowed({ ...proxied, trustProxy: true, forwardedProto: "https, http" }),
    ).toBe(false);
  });

  it("回环监听只接受回环 Host，拒绝 DNS rebinding 域名", () => {
    const rebinding = {
      listenHost: "127.0.0.1",
      host: "evil.example.com:3030",
      origin: "http://evil.example.com:3030",
    };
    // Origin 与 Host 都指向攻击者域名：普通同源比较会放行，回环监听必须拒绝。
    expect(isWebSocketOriginAllowed(rebinding)).toBe(false);
    expect(
      isWebSocketOriginAllowed({
        ...rebinding,
        host: "localhost:3030",
        origin: "http://localhost:3030",
      }),
    ).toBe(true);
    // 受信代理与显式白名单是反向代理部署的放行通道。
    expect(isWebSocketOriginAllowed({ ...rebinding, trustProxy: true })).toBe(true);
    expect(
      isWebSocketOriginAllowed({
        ...rebinding,
        allowedOrigins: ["http://evil.example.com:3030"],
      }),
    ).toBe(true);
    // 非回环监听（必须带 token）保持同源语义。
    expect(isWebSocketOriginAllowed({ ...rebinding, listenHost: "0.0.0.0" })).toBe(true);
  });

  it("allowedOrigins 可放行默认策略之外的显式来源", () => {
    const input = {
      ...loopbackHost,
      origin: "https://app.example.com",
      allowedOrigins: ["https://app.example.com"],
    };
    expect(isWebSocketOriginAllowed(input)).toBe(true);
    expect(isWebSocketOriginAllowed({ ...input, origin: "https://other.example.com" })).toBe(false);
    // 显式 null 白名单是唯一放行不透明 origin 的方式。
    expect(
      isWebSocketOriginAllowed({ ...loopbackHost, origin: "null", allowedOrigins: ["null"] }),
    ).toBe(true);
  });

  it("allowNativeOrigin=false 时拒绝缺失 Origin 与 file://", () => {
    expect(isWebSocketOriginAllowed({ ...loopbackHost, allowNativeOrigin: false })).toBe(false);
    expect(
      isWebSocketOriginAllowed({ ...loopbackHost, origin: "file://", allowNativeOrigin: false }),
    ).toBe(false);
    // 显式白名单优先于 allowNativeOrigin。
    expect(
      isWebSocketOriginAllowed({
        ...loopbackHost,
        origin: "file://",
        allowNativeOrigin: false,
        allowedOrigins: ["file://"],
      }),
    ).toBe(true);
  });

  it("拒绝畸形或非 origin 形式的 Origin 头", () => {
    for (const origin of [
      "https://evil.example.com/path",
      "https://evil.example.com?x=1",
      "http://user:pass@evil.example.com",
      "chrome-extension://abcdef",
      "ws://127.0.0.1:3030",
      "not a url",
    ]) {
      expect(isWebSocketOriginAllowed({ ...loopbackHost, origin })).toBe(false);
    }
  });

  it("从环境变量读取逗号分隔的允许来源", () => {
    expect(
      resolveAllowedOriginsFromEnv({
        ZCODE_SERVER_ALLOWED_ORIGINS: " https://a.example.com , https://b.example.com ",
      }),
    ).toEqual(["https://a.example.com", "https://b.example.com"]);
    expect(resolveAllowedOriginsFromEnv({ ZCODE_SERVER_ALLOWED_ORIGINS: "  " })).toBeUndefined();
    expect(resolveAllowedOriginsFromEnv({})).toBeUndefined();
  });
});

describe("token 常数时间比较", () => {
  it("只在长度与内容都一致时返回 true", () => {
    expect(secureTokenEquals("secret-token", "secret-token")).toBe(true);
    expect(secureTokenEquals("secret-token", "secret-tokeX")).toBe(false);
    // 长度不同时不能抛 RangeError（timingSafeEqual 的要求）。
    expect(secureTokenEquals("secret-token", "secret")).toBe(false);
    expect(secureTokenEquals("secret-token", undefined)).toBe(false);
    expect(secureTokenEquals("secret-token", null)).toBe(false);
  });
});

describe("WebSocket upgrade Origin 强制（真实 server）", () => {
  const servers: ServerType[] = [];

  afterEach(async () => {
    await Promise.all(
      servers.splice(0).map(
        (server) =>
          new Promise<void>((resolve, reject) => {
            server.close((error?: Error) => (error ? reject(error) : resolve()));
          }),
      ),
    );
  });

  async function startServer(options: Parameters<typeof createHttpServer>[2] = {}) {
    const server = createHttpServer(new ServiceCollection(), 0, options);
    servers.push(server);
    const address = await waitForListening(server);
    const httpBase = `http://127.0.0.1:${address.port}`;
    const wsBase = `ws://127.0.0.1:${address.port}`;
    return { port: address.port, httpBase, wsBase };
  }

  it("/ws 允许同源、回环开发页与原生客户端，拒绝跨站 origin", async () => {
    const { wsBase, port } = await startServer();

    await expect(
      websocketStatus(`${wsBase}/ws`, { origin: `http://127.0.0.1:${port}` }),
    ).resolves.toBe(101);
    await expect(
      websocketStatus(`${wsBase}/ws`, { origin: "http://localhost:5173" }),
    ).resolves.toBe(101);
    // Node/Electron 客户端不带 Origin。
    await expect(websocketStatus(`${wsBase}/ws`)).resolves.toBe(101);
    await expect(
      websocketStatus(`${wsBase}/ws`, { origin: "https://evil.example.com" }),
    ).resolves.toBe(403);
    await expect(websocketStatus(`${wsBase}/ws`, { origin: "null" })).resolves.toBe(403);
  });

  it("/ws 拒绝 DNS rebinding 风格的 Host + Origin（server 监听回环）", async () => {
    const { wsBase, port } = await startServer();
    await expect(
      websocketStatus(`${wsBase}/ws`, {
        host: `evil.example.com:${port}`,
        origin: `http://evil.example.com:${port}`,
      }),
    ).resolves.toBe(403);
  });

  it("/ws/host 同样在 Origin 检查之后才处理 capability", async () => {
    const { wsBase } = await startServer();
    const capability = "irrelevant-capability";
    await expect(
      websocketStatus(`${wsBase}/ws/host`, {
        origin: "https://evil.example.com",
        "x-zcode-rpc-host-capability": capability,
      }),
    ).resolves.toBe(403);
  });

  it("capability 绑定发起的 Origin：换 Origin 403，且不能重放", async () => {
    const { httpBase, wsBase, port } = await startServer();
    const issued = await fetch(`${httpBase}/api/rpc-host-capability`, {
      method: "POST",
      headers: { origin: `http://127.0.0.1:${port}` },
    });
    expect(issued.status).toBe(200);
    const { capability } = (await issued.json()) as { capability: string };
    expect(typeof capability).toBe("string");

    // localhost 与 127.0.0.1 都是被策略允许的 Origin，但不是发起的那个。
    await expect(
      websocketStatus(`${wsBase}/ws/host`, {
        origin: `http://localhost:${port}`,
        "x-zcode-rpc-host-capability": capability,
      }),
    ).resolves.toBe(403);

    // capability 已被消费：换回原 Origin 也只能得到 401，不能重试。
    await expect(
      websocketStatus(`${wsBase}/ws/host`, {
        origin: `http://127.0.0.1:${port}`,
        "x-zcode-rpc-host-capability": capability,
      }),
    ).resolves.toBe(401);
  });

  it("原生 desktop 路径（无 Origin）仍可申请并消费 capability", async () => {
    const { httpBase, wsBase } = await startServer();
    const issued = await fetch(`${httpBase}/api/rpc-host-capability`, { method: "POST" });
    expect(issued.status).toBe(200);
    const { capability } = (await issued.json()) as { capability: string };

    await expect(
      websocketStatus(`${wsBase}/ws/host`, { "x-zcode-rpc-host-capability": capability }),
    ).resolves.toBe(101);
  });

  it("带 authToken 时 capability 仍需认证，且 query token 不写入日志", async () => {
    const recorded: string[] = [];
    const capture = (...args: unknown[]) => {
      recorded.push(args.map((arg) => String(arg)).join(" "));
    };
    const logSpy = vi.spyOn(console, "log").mockImplementation(capture);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(capture);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(capture);
    try {
      const { httpBase, wsBase } = await startServer({ authToken: "super-secret-token" });

      const unauthenticated = await fetch(`${httpBase}/api/rpc-host-capability`, {
        method: "POST",
      });
      expect(unauthenticated.status).toBe(401);

      const authenticated = await fetch(
        `${httpBase}/api/rpc-host-capability?token=super-secret-token`,
        { method: "POST" },
      );
      expect(authenticated.status).toBe(200);

      // 跨站 upgrade 即使带合法 token 也被 Origin 拒绝。
      await expect(
        websocketStatus(`${wsBase}/ws?token=super-secret-token`, {
          origin: "https://evil.example.com",
        }),
      ).resolves.toBe(403);
    } finally {
      logSpy.mockRestore();
      errorSpy.mockRestore();
      warnSpy.mockRestore();
    }

    expect(recorded.join("\n")).not.toContain("super-secret-token");
  });
});
