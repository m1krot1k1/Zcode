import { randomUUID, timingSafeEqual } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { hostname, userInfo } from "node:os";
import * as nodePath from "node:path";
import { basename, extname, resolve } from "node:path";
import { Hono, type Context } from "hono";
import { serve } from "@hono/node-server";
import { createNodeWebSocket } from "@hono/node-ws";
import type { WebSocket } from "ws";
import {
  Emitter,
  VSBuffer,
  SocketProtocol,
  ChannelServer,
  ChannelClient,
  LoggingChannelServer,
  type ISocket,
} from "@zcode/rpc";
import type { TopicResourcePeers } from "@zcode/services/node";
import { TOPIC_RESOURCE_RELAY_CHANNEL } from "@zcode/shared";
import {
  ServiceCollection,
  IZCodeAgentService,
  createZCodeAgentConnectionScope,
  IBotsService,
  IProviderProvisioningTargetService,
} from "@zcode/services";
import {
  botProviders,
  formatLogPrefix,
  serverRemoteInfoOutputSchema,
  SERVER_REMOTE_PROTOCOL_VERSION,
  ZCODE_RPC_HOST_CAPABILITY_HEADER,
  ZCODE_COMPATIBILITY_MANIFEST,
  ZCODE_VERSION,
  type BotProvider,
  type ServerRemoteInfo,
  type ServerRemoteWorkspaceInfo,
} from "@zcode/shared";
import {
  SourceServerWorkspaceIdentityChannelServer,
  type SourceServerWorkspaceIdentityMapper,
} from "@zcode/services/node";
import { createHostCapabilityStore } from "./hostCapability.js";

function wrapWebSocket(ws: WebSocket): ISocket {
  const onData = new Emitter<VSBuffer>();
  const onClose = new Emitter<void>();
  const onEnd = new Emitter<void>();

  ws.on("message", (raw: Buffer | ArrayBuffer | Buffer[]) => {
    const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer);
    onData.fire(VSBuffer.wrap(new Uint8Array(buf)));
  });
  ws.on("close", () => {
    onClose.fire();
    onEnd.fire();
  });
  ws.on("error", () => {
    onClose.fire();
    onEnd.fire();
  });

  return {
    onData: onData.event,
    onClose: onClose.event,
    onEnd: onEnd.event,
    write(buffer: VSBuffer) {
      if (ws.readyState === ws.OPEN) {
        ws.send(buffer.buffer);
      }
    },
    end() {
      ws.close();
    },
    drain() {
      return Promise.resolve();
    },
    dispose() {
      ws.close();
    },
  };
}

const log = (...args: unknown[]) =>
  console.log(formatLogPrefix("zcode-server:http", process.pid), ...args);

function setupChannelServer(
  ws: WebSocket,
  services: ServiceCollection,
  clientMode: "desktop-continuous" | "web-remote-replayable",
  workspaceIdentityMapper?: SourceServerWorkspaceIdentityMapper,
  resourcePeers?: TopicResourcePeers,
) {
  const socket = wrapWebSocket(ws);
  const protocol = new SocketProtocol(socket);
  const rawServer = new ChannelServer(protocol, "server");
  // 用日志中间件包装，统一记录所有 RPC 调用
  const loggedServer = new LoggingChannelServer(rawServer, log);
  const server = workspaceIdentityMapper
    ? new SourceServerWorkspaceIdentityChannelServer(loggedServer, workspaceIdentityMapper)
    : loggedServer;
  const agentService = services.getOptional(IZCodeAgentService);
  const reverseClient =
    clientMode === "desktop-continuous" && resourcePeers ? new ChannelClient(protocol) : undefined;
  const peer = reverseClient
    ? resourcePeers?.attach(reverseClient.getChannel(TOPIC_RESOURCE_RELAY_CHANNEL))
    : undefined;
  const connectionScope = agentService
    ? createZCodeAgentConnectionScope(peer ? peer.wrapAgent(agentService) : agentService, {
        connectionId: `server-ws-${randomUUID()}`,
        clientMode,
        role: clientMode === "desktop-continuous" ? "trusted-host-relay" : "terminal-client",
      })
    : undefined;
  const overrides = new Map<string, unknown>();
  if (connectionScope) {
    overrides.set(IZCodeAgentService.channelName, connectionScope.service);
  }
  // Provisioning 携带跨 Environment 凭据，只允许 Desktop trusted host 使用；普通 Web
  // remote/replayable 客户端即使知道频道名，也不能获得 target 写入接口。
  if (
    clientMode !== "desktop-continuous" &&
    services.getOptional(IProviderProvisioningTargetService)
  ) {
    overrides.set(IProviderProvisioningTargetService.channelName, {
      apply: async () => {
        throw new Error("Provider Provisioning 仅支持受信 Desktop Host");
      },
    });
  }
  services.exposeOnChannelServer(server, overrides);
  socket.onClose(() => {
    peer?.dispose();
    reverseClient?.dispose();
    void connectionScope?.dispose();
    rawServer.dispose();
  });
}

interface HttpServerOptions {
  topicResourcePeers?: TopicResourcePeers;
  serverId?: string;
  virtualProjects?: boolean;
  /** Source Server регистрирует ICodeIntelligenceService и объявляет его клиентам. */
  codeIntelligence?: boolean;
  migrationFailedPathCount?: number;
  workspaceIdentityMapper?: SourceServerWorkspaceIdentityMapper;
  name?: string;
  host?: string;
  authRequired?: boolean;
  authToken?: string;
  spaFallback?: boolean;
  staticRoot?: string;
  workspaces?: ServerRemoteWorkspaceInfo[];
  /**
   * 仅在“能连到本 server 的对端都是受信 TLS 终止代理”时开启，才允许根据
   * X-Forwarded-Proto 给 lite-token cookie 加 Secure。默认 false，避免伪造头。
   */
  trustProxy?: boolean;
  /**
   * WebSocket upgrade 的额外 Origin 白名单（完整序列化 origin，含 scheme 与端口，
   * 例如 `https://zcode.example.com`）。默认策略之外才需要显式列出。
   * 未提供时回退到 `ZCODE_SERVER_ALLOWED_ORIGINS`（逗号分隔）。
   */
  allowedOrigins?: string[];
  /**
   * 是否允许没有 Origin 头的原生客户端与 file:// 页面。默认 true：
   * Node/Electron 的 WebSocket 客户端不发送 Origin，禁用会直接切断 desktop 连接。
   */
  allowNativeOrigin?: boolean;
}

function readTrimmedEnv(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value ? value : undefined;
}

export function resolveHttpServerId(options: HttpServerOptions = {}): string {
  return (
    options.serverId?.trim() || readTrimmedEnv("ZCODE_SERVER_ID") || hostname() || "zcode-server"
  );
}

function resolveServerWorkspaces(options: HttpServerOptions): ServerRemoteWorkspaceInfo[] {
  if (options.workspaces) {
    return options.workspaces;
  }
  const workspacePath = readTrimmedEnv("ZCODE_SERVER_WORKSPACE") || process.cwd();
  return [
    {
      path: workspacePath,
      label: basename(workspacePath) || workspacePath,
    },
  ];
}

function createServerInfo(options: HttpServerOptions): ServerRemoteInfo {
  return serverRemoteInfoOutputSchema.parse({
    serverId: resolveHttpServerId(options),
    ...(options.name?.trim() || readTrimmedEnv("ZCODE_SERVER_NAME")
      ? { name: options.name?.trim() || readTrimmedEnv("ZCODE_SERVER_NAME") }
      : {}),
    version: ZCODE_VERSION,
    protocolVersion: SERVER_REMOTE_PROTOCOL_VERSION,
    authRequired: options.authRequired ?? Boolean(options.authToken?.trim()),
    workspaces: resolveServerWorkspaces(options),
    compatibility: ZCODE_COMPATIBILITY_MANIFEST,
    migration: { failedPathCount: options.migrationFailedPathCount ?? 0 },
    identity: { osUser: userInfo().username, hostname: hostname() },
    capabilities: {
      desktopContinuous: true,
      websocketRpc: true,
      ...(options.virtualProjects ? { virtualProjects: true } : {}),
      processResourceTelemetry: true,
      ...(options.codeIntelligence ? { codeIntelligence: true } : {}),
    },
  });
}

const zcodeLiteTokenCookieName = "zcode_lite_token";
const ZCODE_SERVER_TRUST_PROXY_ENV = "ZCODE_SERVER_TRUST_PROXY";

// 显式浏览器端过期：服务端令牌是长期有效的，session cookie 会在浏览器会话结束后消失，
// 行为不一致。30 天与常见“保持登录”语义一致。
const LITE_TOKEN_COOKIE_MAX_AGE_SECONDS = 2_592_000;

/**
 * 读取可信代理开关。只有显式 1/true/yes 才开启；未知值一律 false，
 * 避免把任意部署误判成“前面一定有受信 TLS 代理”。
 */
export function resolveTrustProxyFromEnv(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const raw = env[ZCODE_SERVER_TRUST_PROXY_ENV]?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

/**
 * 判定 lite-token cookie 是否应带 Secure。
 *
 * 不使用 `c.req.url` 的 scheme：Node/Hono adapter 接受 absolute-form request target
 * （`GET https://host/path HTTP/1.1`），plain socket 上的客户端可以借此伪造 https:。
 * 只信真实 socket 的加密状态，或显式开启 trustProxy 后的 X-Forwarded-Proto。
 * 多值代理链取最后一个 hop：它由最近的可信代理写入，最左侧才是客户端可伪造的原始值。
 */
export function isLiteTokenCookieSecure(input: {
  /** 真实 Node socket 是否 TLS；来自连接本身，不可由请求头伪造。 */
  socketEncrypted: boolean;
  /** 是否显式信任前置 TLS 代理（HttpServerOptions.trustProxy）。 */
  trustProxy: boolean;
  /** 原始 X-Forwarded-Proto；只有 trustProxy 为 true 时才参与判定。 */
  forwardedProto: string | undefined;
}): boolean {
  if (input.socketEncrypted) {
    return true;
  }
  if (!input.trustProxy) {
    return false;
  }
  const hops = input.forwardedProto?.split(",") ?? [];
  const nearestHop = hops.at(-1)?.trim().toLowerCase();
  return nearestHop === "https";
}

export function buildLiteTokenSetCookie(token: string, options: { secure: boolean }): string {
  const attributes = [
    `${zcodeLiteTokenCookieName}=${encodeURIComponent(token)}`,
    "Path=/",
    `Max-Age=${LITE_TOKEN_COOKIE_MAX_AGE_SECONDS}`,
    "HttpOnly",
    "SameSite=Lax",
  ];
  if (options.secure) {
    attributes.push("Secure");
  }
  return attributes.join("; ");
}

interface NodeRequestBindings {
  incoming?: { socket?: { encrypted?: boolean } };
}

function readRequestSocketEncrypted(c: Context): boolean {
  // @hono/node-server 把 Node HttpBindings 放在 c.env；socket.encrypted 只有真实 TLS 连接为 true。
  const bindings: unknown = c.env;
  if (typeof bindings !== "object" || bindings === null) {
    return false;
  }
  const incoming = (bindings as NodeRequestBindings).incoming;
  return incoming?.socket?.encrypted === true;
}

const staticMimeTypes: Record<string, string> = {
  ".css": "text/css; charset=utf-8",
  ".gif": "image/gif",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
  ".wasm": "application/wasm",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

function parseCookieHeader(header: string | undefined): Map<string, string> {
  const cookies = new Map<string, string>();
  if (!header) {
    return cookies;
  }
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator <= 0) {
      continue;
    }
    const name = part.slice(0, separator).trim();
    const value = part.slice(separator + 1).trim();
    if (name) {
      cookies.set(name, value);
    }
  }
  return cookies;
}

/**
 * 常数时间比较 token，避免按响应时间逐字节猜测。
 * `timingSafeEqual` 对不等长输入会抛错，因此先比较长度；长度本身不是秘密。
 */
export function secureTokenEquals(expected: string, received: string | undefined | null): boolean {
  if (typeof received !== "string") {
    return false;
  }
  const expectedBytes = Buffer.from(expected, "utf8");
  const receivedBytes = Buffer.from(received, "utf8");
  if (expectedBytes.length !== receivedBytes.length) {
    return false;
  }
  return timingSafeEqual(expectedBytes, receivedBytes);
}

function hasValidLiteToken(c: Context, token: string, trustProxy: boolean): boolean {
  const authorization = c.req.header("authorization");
  if (
    authorization?.startsWith("Bearer ") &&
    secureTokenEquals(token, authorization.slice("Bearer ".length).trim())
  ) {
    return true;
  }
  const url = new URL(c.req.url);
  if (secureTokenEquals(token, url.searchParams.get("token"))) {
    c.header(
      "Set-Cookie",
      buildLiteTokenSetCookie(token, {
        secure: isLiteTokenCookieSecure({
          socketEncrypted: readRequestSocketEncrypted(c),
          trustProxy,
          forwardedProto: c.req.header("x-forwarded-proto"),
        }),
      }),
    );
    return true;
  }
  return secureTokenEquals(
    token,
    parseCookieHeader(c.req.header("cookie")).get(zcodeLiteTokenCookieName),
  );
}

function isTokenProtectedPath(pathname: string): boolean {
  return pathname === "/ws" || pathname.startsWith("/ws/") || pathname.startsWith("/api/");
}

function isStaticFallbackAllowed(pathname: string): boolean {
  return !isTokenProtectedPath(pathname);
}

// 盘符路径（"Z:/x"、"Z:\x"、"Z:x"）在 Windows 的 path.resolve 下会被当作绝对/盘符相对
// 路径解析到另一块盘（含 subst 虚拟盘与映射的网络盘），一律拒绝，不做静态资源解析。
const DRIVE_QUALIFIED_PATH_PATTERN = /^[a-zA-Z]:/;

export function isPathDriveQualified(pathname: string): boolean {
  return DRIVE_QUALIFIED_PATH_PATTERN.test(pathname);
}

// pathApi 可注入便于跨平台测试。Windows 跨盘时 path.relative 返回的是绝对路径（如
// "Z:\marker.txt"），不以 ".." 开头，曾因此被误判为「在静态根内」导致越盘读取；
// relative 结果为绝对路径的一律视为越界，posix 语义不受影响。
export function isInsideDirectory(
  root: string,
  candidate: string,
  pathApi: Pick<typeof nodePath, "relative" | "isAbsolute" | "sep"> = nodePath,
): boolean {
  const diff = pathApi.relative(root, candidate);
  if (pathApi.isAbsolute(diff)) return false;
  return diff === "" || (!diff.startsWith("..") && !diff.includes(`..${pathApi.sep}`));
}

async function resolveStaticFile(
  staticRoot: string,
  pathname: string,
  spaFallback: boolean,
): Promise<string | null> {
  const root = resolve(staticRoot);
  const normalizedPathname = pathname === "/" ? "/index.html" : pathname;
  // 修复原因：битый percent-encoding (`/%E0%A4%A`) выбрасывал URIError мимо try/catch
  // вызывающего кода → HTTP 500 и stack trace в stderr. Такого файла не существует,
  // поэтому отвечаем штатным 404.
  let decodedPathname: string;
  try {
    decodedPathname = decodeURIComponent(normalizedPathname);
  } catch {
    return null;
  }
  const relativePath = decodedPathname.replace(/^\/+/, "");
  // 盘符路径必须在 resolve 之前拦截（含 %3A 解码后的形式），否则 Windows 上会解析到
  // 静态根所在盘之外的路径；直接 404，也不进入 SPA fallback。
  if (isPathDriveQualified(relativePath)) {
    return null;
  }
  let candidate = resolve(root, relativePath);
  if (!isInsideDirectory(root, candidate)) {
    return null;
  }

  try {
    const candidateStat = await stat(candidate);
    if (candidateStat.isDirectory()) {
      candidate = resolve(candidate, "index.html");
      if (!isInsideDirectory(root, candidate)) {
        return null;
      }
      const indexStat = await stat(candidate);
      return indexStat.isFile() ? candidate : null;
    }
    if (candidateStat.isFile()) {
      return candidate;
    }
  } catch {
    // 静态资源未命中时再进入 SPA fallback，保留真实文件错误的 404 语义。
  }

  if (!spaFallback || !isStaticFallbackAllowed(pathname)) {
    return null;
  }
  const indexFile = resolve(root, "index.html");
  try {
    const indexStat = await stat(indexFile);
    return indexStat.isFile() ? indexFile : null;
  } catch {
    return null;
  }
}

function staticContentType(filePath: string): string {
  return staticMimeTypes[extname(filePath).toLowerCase()] ?? "application/octet-stream";
}

function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  return (
    normalized === "127.0.0.1" ||
    normalized === "::1" ||
    normalized === "[::1]" ||
    normalized === "localhost"
  );
}

const WEBSOCKET_ALLOWED_ORIGINS_ENV = "ZCODE_SERVER_ALLOWED_ORIGINS";

export interface WebSocketOriginPolicyInput {
  /** 请求的 Origin 头；缺失表示非浏览器（原生）客户端。 */
  origin?: string | null;
  /** Host 头。反向代理可能改写成上游地址。 */
  host?: string | null;
  /** X-Forwarded-Host；仅 trustProxy 时参与判定。 */
  forwardedHost?: string | null;
  /** X-Forwarded-Proto；仅 trustProxy 时参与判定。 */
  forwardedProto?: string | null;
  /** 真实 Node socket 是否 TLS。 */
  socketEncrypted?: boolean;
  /** 是否信任前置代理写入的 X-Forwarded-* 头。 */
  trustProxy?: boolean;
  /** server 实际监听的 host；回环监听时拒绝非回环 Host（防 DNS rebinding）。 */
  listenHost?: string;
  /** 默认策略之外额外允许的完整 origin。 */
  allowedOrigins?: readonly string[];
  /** 是否允许缺失 Origin 与 file://；默认 true。 */
  allowNativeOrigin?: boolean;
}

interface ParsedWebSocketOrigin {
  kind: "http" | "file" | "opaque";
  scheme: "http:" | "https:";
  hostname: string;
  port: string;
  canonical: string;
}

interface RequestAuthority {
  hostname: string;
  port: string;
}

function parseWebSocketOrigin(raw: string): ParsedWebSocketOrigin | null {
  const value = raw.trim();
  if (!value) {
    return null;
  }
  // 浏览器把不透明 origin（sandbox iframe、data: 页面）序列化成字面量 "null"。
  // 任何站点都能造出它，因此默认策略拒绝，只允许显式白名单。
  if (value.toLowerCase() === "null") {
    return { kind: "opaque", scheme: "http:", hostname: "", port: "", canonical: "null" };
  }
  if (/^file:\/\//i.test(value)) {
    // file:// 页面没有 host，无法做同源比较；由 allowNativeOrigin 或显式白名单放行。
    const rest = value.slice("file://".length);
    if (rest.includes("/") || rest.includes("?") || rest.includes("#")) {
      return null;
    }
    return { kind: "file", scheme: "http:", hostname: "", port: "", canonical: "file://" };
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return null;
  }
  if (url.username || url.password) {
    return null;
  }
  // 浏览器发出的 Origin 是序列化 origin，不带 path/search/hash；
  // 带这些部分的值不是合法 Origin，不能参与同源判定。
  if ((url.pathname && url.pathname !== "/") || url.search || url.hash) {
    return null;
  }
  const hostname = url.hostname.toLowerCase();
  if (!hostname) {
    return null;
  }
  const scheme = url.protocol;
  const port = url.port || (scheme === "https:" ? "443" : "80");
  return { kind: "http", scheme, hostname, port, canonical: `${scheme}//${hostname}:${port}` };
}

function parseRequestAuthority(
  raw: string | null | undefined,
  scheme: "http:" | "https:",
): RequestAuthority | null {
  const value = raw?.trim();
  if (!value) {
    return null;
  }
  // Host 只能是 authority；出现 path/userinfo/分隔符时按不可解析处理，避免绕过。
  if (/[/\\?#@,\s]/.test(value)) {
    return null;
  }
  try {
    const url = new URL(`${scheme}//${value}`);
    const hostname = url.hostname.toLowerCase();
    if (!hostname) {
      return null;
    }
    return { hostname, port: url.port || (scheme === "https:" ? "443" : "80") };
  } catch {
    return null;
  }
}

function lastForwardedHop(raw: string | null | undefined): string | undefined {
  // 多值代理链取最后一个 hop：最左侧可被客户端伪造，最近的可信代理值才可信。
  const hop = raw?.split(",").at(-1)?.trim();
  return hop || undefined;
}

function resolveRequestScheme(input: WebSocketOriginPolicyInput): "http:" | "https:" {
  if (input.socketEncrypted === true) {
    return "https:";
  }
  if (input.trustProxy === true) {
    const proto = lastForwardedHop(input.forwardedProto)?.toLowerCase();
    if (proto === "https") {
      return "https:";
    }
  }
  return "http:";
}

function isLoopbackOriginHostname(hostname: string): boolean {
  return (
    hostname === "localhost" ||
    hostname === "[::1]" ||
    hostname === "127.0.0.1" ||
    hostname === "0.0.0.0" ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname)
  );
}

function matchesAllowedOrigin(
  origin: ParsedWebSocketOrigin,
  allowedOrigins: readonly string[] | undefined,
): boolean {
  if (!allowedOrigins?.length) {
    return false;
  }
  return allowedOrigins.some((entry) => {
    const allowed = parseWebSocketOrigin(entry);
    return allowed !== null && allowed.canonical === origin.canonical;
  });
}

/**
 * WebSocket upgrade 的 Origin 策略（`/ws`、`/ws/host` 共用）。
 *
 * 默认放行：同源（scheme + host + port 与请求一致）、回环地址上任意端口的
 * http(s) 页面、file://、以及缺失 Origin（Node/Electron 原生客户端）。
 * 其他一律拒绝，防止任意网站通过浏览器连接本机 file/terminal/git RPC。
 */
export function isWebSocketOriginAllowed(input: WebSocketOriginPolicyInput): boolean {
  const allowNative = input.allowNativeOrigin !== false;
  const rawOrigin = input.origin?.trim();
  if (!rawOrigin) {
    return allowNative;
  }

  const origin = parseWebSocketOrigin(rawOrigin);
  if (!origin) {
    return false;
  }
  if (matchesAllowedOrigin(origin, input.allowedOrigins)) {
    return true;
  }
  if (origin.kind === "file") {
    return allowNative;
  }
  if (origin.kind === "opaque") {
    return false;
  }

  const scheme = resolveRequestScheme(input);
  // 只有显式信任代理时才读 X-Forwarded-Host，否则客户端可伪造 Host 绕过同源判定。
  const forwardedHost =
    input.trustProxy === true ? lastForwardedHop(input.forwardedHost) : undefined;
  const requestAuthority = parseRequestAuthority(forwardedHost ?? input.host, scheme);
  if (!requestAuthority) {
    return false;
  }

  if (
    origin.scheme === scheme &&
    origin.hostname === requestAuthority.hostname &&
    origin.port === requestAuthority.port
  ) {
    // DNS rebinding：攻击者域名解析到 127.0.0.1 时，Origin 与 Host 都是该域名，
    // 同源比较会通过。回环监听只接受回环 Host；反向代理部署需 trustProxy 或
    // 显式 allowedOrigins（两者都已在前面的分支放行）。
    const listenHost = input.listenHost?.trim().toLowerCase();
    if (listenHost && isLoopbackHost(listenHost) && input.trustProxy !== true) {
      return isLoopbackOriginHostname(requestAuthority.hostname);
    }
    return true;
  }

  // 本机开发：server 自身在回环地址时，允许其他回环端口的页面（Vite/静态服务）。
  // 必须同时校验请求 Host 是回环地址，否则远端页面伪造 Origin: http://localhost 即可绕过。
  if (
    isLoopbackOriginHostname(requestAuthority.hostname) &&
    isLoopbackOriginHostname(origin.hostname)
  ) {
    return true;
  }

  return false;
}

/**
 * 读取 `ZCODE_SERVER_ALLOWED_ORIGINS`（逗号分隔的完整 origin）。
 * 未设置时返回 undefined，由默认策略接管。
 */
export function resolveAllowedOriginsFromEnv(
  env: Record<string, string | undefined> = process.env,
): string[] | undefined {
  const raw = env[WEBSOCKET_ALLOWED_ORIGINS_ENV]?.trim();
  if (!raw) {
    return undefined;
  }
  const origins = raw
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  return origins.length > 0 ? origins : undefined;
}

export function createHttpServer(
  services: ServiceCollection,
  port = 3030,
  options: HttpServerOptions = {},
) {
  const app = new Hono();
  const { injectWebSocket, upgradeWebSocket } = createNodeWebSocket({ app });
  const hostCapabilities = createHostCapabilityStore();

  const host = options.host?.trim() || "127.0.0.1";
  const authToken = options.authToken?.trim();
  // 非回环监听会把 file/terminal/git 等全部已注册服务暴露到网络；没有 token 时必须拒绝启动，
  // 不能依赖调用方记得设置 ZCODE_SERVER_AUTH_TOKEN。
  if (!isLoopbackHost(host) && !authToken) {
    throw new Error(
      `Non-loopback host ${host} requires authentication; set ZCODE_SERVER_AUTH_TOKEN or pass authToken`,
    );
  }
  const trustProxy = options.trustProxy === true;
  if (authToken) {
    app.use("*", async (c, next) => {
      const pathname = new URL(c.req.url).pathname;
      const validToken = hasValidLiteToken(c, authToken, trustProxy);
      if (!isTokenProtectedPath(pathname) || validToken) {
        await next();
        return;
      }
      return c.json({ error: "Unauthorized" }, 401);
    });
  }

  const allowedOrigins = options.allowedOrigins ?? resolveAllowedOriginsFromEnv();
  const isAllowedUpgradeOrigin = (c: Context): boolean =>
    isWebSocketOriginAllowed({
      origin: c.req.header("origin"),
      host: c.req.header("host"),
      forwardedHost: c.req.header("x-forwarded-host"),
      forwardedProto: c.req.header("x-forwarded-proto"),
      socketEncrypted: readRequestSocketEncrypted(c),
      trustProxy,
      listenHost: host,
      allowedOrigins,
      ...(options.allowNativeOrigin !== undefined
        ? { allowNativeOrigin: options.allowNativeOrigin }
        : {}),
    });

  // 必须在 setupChannelServer 之前拒绝跨站 upgrade：浏览器 WebSocket 不受 CORS 约束，
  // 任意网页都能连到本机 /ws 并调用 file/terminal/git 服务。
  const enforceWebSocketOrigin = async (c: Context, next: () => Promise<void>) => {
    if (isAllowedUpgradeOrigin(c)) {
      await next();
      return;
    }
    // 只记录 pathname：URL 可能带 ?token=，不能进日志。
    log(`websocket upgrade rejected: disallowed Origin for ${new URL(c.req.url).pathname}`);
    return c.json({ error: "Forbidden origin" }, 403);
  };
  app.use("/ws", enforceWebSocketOrigin);
  app.use("/ws/host", enforceWebSocketOrigin);

  // capability 与发起请求的 Origin 绑定：浏览器取得的 capability 只能被同一 Origin
  // 的 `/ws/host` 消费。原生 desktop 客户端（fetch + ws）不发送 Origin，保持无绑定路径。
  const hostCapabilityOrigins = new Map<string, { origin: string; expiresAt: number }>();
  const readHostCapabilityOrigin = (c: Context): string | undefined => {
    const origin = c.req.header("origin")?.trim().toLowerCase();
    return origin ? origin : undefined;
  };
  const issueHostCapability = (c: Context) => {
    const issued = hostCapabilities.issue();
    const origin = readHostCapabilityOrigin(c);
    if (origin) {
      const now = Date.now();
      for (const [capability, binding] of hostCapabilityOrigins) {
        if (binding.expiresAt <= now) {
          hostCapabilityOrigins.delete(capability);
        }
      }
      hostCapabilityOrigins.set(issued.capability, { origin, expiresAt: issued.expiresAt });
    }
    return issued;
  };
  const consumeHostCapability = (c: Context): "ok" | "invalid" | "origin-mismatch" => {
    const capability = c.req.header(ZCODE_RPC_HOST_CAPABILITY_HEADER);
    const binding = capability ? hostCapabilityOrigins.get(capability) : undefined;
    // 一次性 capability 无论 Origin 是否匹配都先删除：不允许换一个 Origin 重试。
    if (capability) {
      hostCapabilityOrigins.delete(capability);
    }
    if (!hostCapabilities.consume(capability)) {
      return "invalid";
    }
    if (binding && binding.origin !== readHostCapabilityOrigin(c)) {
      return "origin-mismatch";
    }
    return "ok";
  };

  app.get("/api/server-info", (c) => c.json(createServerInfo(options)));
  app.post("/api/rpc-host-capability", (c) => c.json(issueHostCapability(c)));

  // 普通 `/ws` 永远是 terminal-client；浏览器/任意客户端设置旧 mode header
  // 都不能再把自己提升为 trusted host。
  app.get(
    "/ws",
    upgradeWebSocket(() => ({
      onOpen(_event, ws) {
        setupChannelServer(
          ws.raw as WebSocket,
          services,
          "web-remote-replayable",
          options.workspaceIdentityMapper,
        );
      },
    })),
  );

  const upgradeTrustedHostWebSocket = upgradeWebSocket(() => ({
    onOpen(_event, ws) {
      setupChannelServer(
        ws.raw as WebSocket,
        services,
        "desktop-continuous",
        options.workspaceIdentityMapper,
        options.topicResourcePeers,
      );
    },
  }));
  app.use("/ws/host", async (c, next) => {
    const result = consumeHostCapability(c);
    if (result === "invalid") {
      return c.json({ error: "Invalid or expired host capability" }, 401);
    }
    if (result === "origin-mismatch") {
      return c.json({ error: "Host capability origin mismatch" }, 403);
    }
    await next();
  });
  app.get("/ws/host", upgradeTrustedHostWebSocket);

  const handleBotCallback = async (c: Context) => {
    const provider = c.req.param("provider") as BotProvider;
    if (!botProviders.includes(provider)) {
      return c.json({ error: `Unsupported provider: ${provider}` }, 400);
    }
    if (provider !== "webhook") {
      return c.json({ error: `Provider ${provider} does not support HTTP callbacks.` }, 400);
    }
    const botsService = services.getOptional(IBotsService);
    if (!botsService) {
      return c.json({ error: "Bots service is not available." }, 503);
    }
    const rawBodyText = await c.req.text().catch(() => "");
    let rawBody: unknown = {};
    if (rawBodyText) {
      try {
        rawBody = JSON.parse(rawBodyText) as unknown;
      } catch {
        rawBody = { payload: rawBodyText };
      }
    }
    const webhookSecret = c.req.header("x-zcode-bot-secret");
    const botId = c.req.param("botId");
    const result = await botsService.handleProviderCallbackResponse(provider, {
      ...(typeof rawBody === "object" && rawBody !== null ? rawBody : { payload: rawBody }),
      rawBody: rawBodyText,
      ...(botId ? { botId } : {}),
      ...(webhookSecret ? { webhookSecret } : {}),
    });
    const responseBody = result.responseBody ?? { ok: result.ok, replies: result.replies };
    if (result.status === 400) {
      return c.json(responseBody, 400);
    }
    if (result.status === 401) {
      return c.json(responseBody, 401);
    }
    if (result.status === 503) {
      // Bugfix：Bot 业务失败必须把可重试状态透传给 HTTP provider；返回 200 会让
      // webhook/网关误以为消息已消费，效果与提前提交 Telegram offset 相同。
      return c.json(responseBody, 503);
    }
    return c.json(responseBody, 200);
  };

  app.post("/api/bots/:provider", handleBotCallback);
  app.post("/api/bots/:provider/:botId", handleBotCallback);

  // Bug 原因：旧 `/api/connect-remote` + `/ws/remote/:id` 会在 Server 内另起临时 stdio
  // runtime，绕过 R3 的 Window Host → Source Server attachment 主链；两个入口必须一起不可达。

  if (options.staticRoot?.trim()) {
    const staticRoot = options.staticRoot.trim();
    app.get("*", async (c) => {
      const pathname = new URL(c.req.url).pathname;
      const filePath = await resolveStaticFile(staticRoot, pathname, options.spaFallback ?? true);
      if (!filePath) {
        return c.notFound();
      }
      return c.body(await readFile(filePath), 200, {
        "Cache-Control": filePath.endsWith("index.html")
          ? "no-cache"
          : "public, max-age=31536000, immutable",
        "Content-Type": staticContentType(filePath),
      });
    });
  }

  const server = serve({ fetch: app.fetch, hostname: host, port }, () => {
    const address = server.address();
    const listenPort = typeof address === "object" && address ? address.port : port;
    log(`http://${host}:${listenPort}`);
  });

  injectWebSocket(server);

  return server;
}
