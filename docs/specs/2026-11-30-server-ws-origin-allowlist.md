# Server WebSocket Origin allowlist 与 host capability 绑定

- 状态：已实施（spec + code + unit 用例；`packages/server` typecheck 与
  `packages/server/test/wsOriginPolicy.test.ts` 已执行通过）
- 日期：2026-11-30
- 适用范围：`packages/server/src/http.ts`、`packages/server/test/wsOriginPolicy.test.ts`

## 1. 问题

`createHttpServer` 暴露三个跨站可达面：

1. `GET /ws`：`upgradeWebSocket` 直接调用 `setupChannelServer`，发布
   file / terminal / git 等全部已注册服务（`packages/server/src/http.ts` 修改前
   `:481-493`）。
2. `GET /ws/host`：需要一次性 capability，但 `POST /api/rpc-host-capability`
   在 loopback 无 token 时对任何调用方发放（修改前 `:470`、`:506-513`）。
3. token 比较使用 `===`（修改前 `:321-344`），不是常数时间；query token
   会随 `?token=` 出现在 URL 中。

浏览器 WebSocket 不受 CORS 约束：任意网页都能 `new WebSocket("ws://127.0.0.1:3030/ws")`
并读写 RPC。localhost 开发默认无 token，因此这是一个真实的“任意网站 → 本机
file/terminal/git”通道。DNS rebinding 使用同一入口：Origin 与 Host 都是攻击者
域名时同源比较会通过，因此策略额外校验回环监听下的 Host。

## 2. 决策

### 2.1 单一策略函数

`isWebSocketOriginAllowed(input)`（`http.ts` 内，纯函数）同时服务 `/ws` 与
`/ws/host`。默认放行规则：

| 条件                                  | 结果 | 说明                                                                        |
| ------------------------------------- | ---- | --------------------------------------------------------------------------- |
| 无 `Origin` 头                        | 放行 | Node/Electron/`ws` 原生客户端不发送 Origin                                  |
| `Origin: file://`                     | 放行 | 本地文件页面（由 `allowNativeOrigin` 控制）                                 |
| 同源：scheme + host + port 与请求一致 | 放行 | Host 取 `Host`，trustProxy 时取 `X-Forwarded-Host` 最后 hop；回环监听另见下 |
| 回环 server + 回环 Origin（任意端口） | 放行 | 本机 Vite/静态服务跨端口开发                                                |
| 回环监听 + 非回环 Host（同源反射）    | 403  | 防 DNS rebinding：`evil.example.com` 解析到 127.0.0.1 时 Origin=Host        |
| `Origin` 显式列在 `allowedOrigins`    | 放行 | 运营配置的反向代理域名                                                      |
| 其他（含 `Origin: null`）             | 403  | 在 `setupChannelServer` 之前拒绝                                            |

细则：

- 同源判定要求 scheme 一致。真实 TLS socket 视为 `https:`；plain socket 默认
  `http:`；只有 `trustProxy: true` 时才读取 `X-Forwarded-Proto` 的最后一个
  hop（与 lite-token cookie 的 Secure 判定同一信任边界）。
- `X-Forwarded-Host` 同样只在 `trustProxy: true` 时参与判定，且取最后一个 hop。
- 回环白名单（`http://localhost:*`、`http://127.0.0.1:*`、`http://[::1]:*`）
  只在**请求自身 Host 也是回环地址**时生效。否则远端页面只要声明
  `Origin: http://localhost:5173` 就能绕过 host 校验。
- server 监听回环地址（默认 `127.0.0.1`/`localhost`）时，同源分支还要求请求 Host
  是回环地址：DNS rebinding 中 Origin 与 Host 都是攻击者域名，单纯比较两者会放行。
  反向代理部署需要 `trustProxy: true` 或显式 `allowedOrigins`；这两种情况在更早的
  分支已经放行，不受该限制影响。
- `Origin: null` 默认拒绝：任何站点都能通过 sandbox iframe / `data:` 页面造出
  它，放行会让 allowlist 失效。需要时只能显式写进 `allowedOrigins: ["null"]`。
- `Origin` 必须是序列化 origin（无 path/search/userinfo）；畸形值直接 403。

### 2.2 接口

```ts
interface HttpServerOptions {
  allowedOrigins?: string[]; // 完整 origin，例如 "https://zcode.example.com"
  allowNativeOrigin?: boolean; // 默认 true；false 时要求显式 Origin
  trustProxy?: boolean; // 既有选项，同时控制 X-Forwarded-Host/Proto
}
```

`allowedOrigins` 未提供时回退到 `ZCODE_SERVER_ALLOWED_ORIGINS`（逗号分隔），
让 entry 无需改代码即可配置反向代理域名。

### 2.3 capability 与 Origin 绑定

`POST /api/rpc-host-capability`：

- 有 `authToken` 时仍由既有 `/api/` token 中间件要求 Bearer/query/cookie。
- 请求带 `Origin` 时，签发的 capability 在进程内绑定该 Origin（含 `expiresAt`，
  随 host capability TTL 清理）。
- 请求不带 `Origin`（原生 desktop fetch）时不绑定，保持既有 desktop 路径。

`GET /ws/host`（upgrade）：

- 先过 Origin 策略（2.1），再过 capability。
- `consume` 无论 Origin 是否匹配都先删除 capability（一次性语义，不能换 Origin
  重试）；不匹配返回 403，未知/过期返回 401。

状态所有者：capability 与其 Origin 绑定都只存在于 HTTP server 进程内存，
`createHttpServer` 是唯一读写点；不落盘、不跨进程广播。

```text
POST /api/rpc-host-capability (Origin: A)
  → issue capability C, 记录 C → A（TTL 30s）
WS upgrade /ws/host (Origin: A, C)
  → Origin 策略通过 → 删除 C → consume(C) 成功 → 绑定 A === A → setupChannelServer
WS upgrade /ws/host (Origin: B, C)
  → Origin 策略通过 → 删除 C → consume(C) 成功 → 绑定 A !== B → 403；C 不可重放
```

### 2.4 token 比较

`secureTokenEquals(expected, received)`：先比较 UTF-8 字节长度（不同长度直接
`false`，避免 `timingSafeEqual` 抛 `RangeError`），再 `crypto.timingSafeEqual`。
Authorization / query / cookie 三个入口统一使用。

日志只记录拒绝的 pathname，不记录完整 URL 与 token。本次未新增任何 token 日志。

## 3. 验收场景

| #   | 场景                                                      | 期望                          |
| --- | --------------------------------------------------------- | ----------------------------- |
| C1  | `/ws` 无 Origin                                           | 101                           |
| C2  | `/ws` 同源 `http://127.0.0.1:<port>`                      | 101                           |
| C3  | `/ws` `http://localhost:5173`（回环跨端口）               | 101                           |
| C4  | `/ws` `Origin: https://evil.example.com`                  | 403                           |
| C5  | `/ws` `Origin: null`                                      | 403                           |
| C6  | `/ws/host` 跨站 Origin + 任意 capability                  | 403（Origin 先于 capability） |
| C7  | capability 由 Origin A 申请，Origin B（同被策略允许）消费 | 403，且 capability 已消费     |
| C8  | capability 由无 Origin 的原生客户端申请并消费             | 101                           |
| C9  | 有 authToken 时无 token 申请 capability                   | 401                           |
| C10 | 有 authToken 时 `?token=` 认证成功，日志不含 token        | 200 且日志不含 token          |
| C11 | `trustProxy` 关闭时伪造 `X-Forwarded-Host/Proto`          | 403                           |
| C12 | `trustProxy` 开启且代理头同源                             | 101                           |
| C13 | `allowNativeOrigin: false`                                | 无 Origin / `file://` → 403   |
| C14 | 回环监听 + `Host`/`Origin` 同为 `evil.example.com:<port>` | 403（DNS rebinding）          |

测试：`packages/server/test/wsOriginPolicy.test.ts`（纯函数 + 真实 upgrade），
既有 `serverInfoHttp.test.ts`、`liteTokenCookie.test.ts`、`hostCapability.test.ts`
回归通过。

## 4. 兼容性与风险

- 反向代理终止 TLS：需要 `trustProxy: true` / `ZCODE_SERVER_TRUST_PROXY=1`，
  或把外部 origin 写进 `allowedOrigins` / `ZCODE_SERVER_ALLOWED_ORIGINS`；
  否则浏览器页面的 `https://…` Origin 与 plain socket 推出的 `http:` 不同源，
  upgrade 会被 403。这是关闭跨站通道的预期代价。
- 手机 Web 通过外部 relay 域名访问时，页面 Origin 与 `Host`/代理头必须能被
  上述任一规则解释；relay 改写 Host 而未提供 `X-Forwarded-Host` 的部署需要
  显式配置 `allowedOrigins`。
- `Origin: null` 被拒绝，因此 Chromium 的 `file://` 页面（发送 `Origin: null`）
  不能直连本 server；仓库内 web 客户端由 http(s) 提供，desktop 走 Node `ws`
  （无 Origin），不受影响。若未来需要 file:// 页面直连，必须显式白名单。
- 回环跨端口规则意味着本机任意 http 页面可连接 loopback server；无 token 的
  纯开发模式仍信任本机进程边界（能访问 loopback 的本机进程本就可直接调用）。
- DNS rebinding 只对回环监听做了 Host 约束。非回环监听（必须配置 authToken）
  仍按 Origin/Host 同源反射放行；若该部署同时暴露给不可信网络，应依赖 token，
  或收紧 `allowedOrigins`。
- capability 绑定使用原始 Origin 字符串（trim + 小写）。若代理只在其中一个
  请求上注入/剥离 Origin，会表现为 403；原生客户端两个请求都不带 Origin，
  不受影响。

## 5. 明确不做

- 不新增 WebSocket 子协议或 per-connection token 交换。
- 不改变 `/ws` 发布的服务集合（仍由 ServiceCollection 决定）。
- 不在本次引入内置 TLS listener。
