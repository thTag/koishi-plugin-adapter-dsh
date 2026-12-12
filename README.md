# koishi-plugin-adapter-dsh

把运行中的 Koishi 接到 DeepSeek Harness（DSH）上，用于插件开发联调。

- **反向 WebSocket**：Koishi 用 `ctx.server.ws` 监听，DSH 连进来。DSH 不控制 Koishi 的启停。
- **Bot 常驻**：一条连接的生死只改 Bot 的 `online/offline`，不重建 Bot。
- **日志回传**：挂 reggol 的 `Logger.targets`，把日志实时推给已握手的 DSH。
- 线路契约见 [PROTOCOL.md](./PROTOCOL.md)。
- 用 DSH 桥一步步跑通（建 / 编 / 挂 / 测 / 改）见 [SKILL.md](./SKILL.md)。

## 状态

T0 已实现：`hello`/`ready` 握手、token 常量时间校验、回环限制、`ping`/`pong`、
心跳超时（4004）、握手超时（4008）、日志帧转发、连接与 Bot 状态生命周期、dispose 幂等。

T1 已实现：`message` 帧——入站构造 Session 并 dispatch，出站覆盖 `createMessage` 推回
DSH（回复 id 形如 `dsh-N`）。

T2 已实现：`command` 帧的 `reload`——调用 `ctx.loader` 热重载插件，不重启进程、
不断开连接，回 `result`。`features` 随实现递增：T1 `["ping","log","message"]` → T2 追加 `reload` → T3 追加 `install`。
默认只重载第三方 `koishi-plugin-*` 条目，拒绝重载适配器自身（`args.force === true` 才放行）。
协议见 [PROTOCOL.md](./PROTOCOL.md) §11，实测结论与实现备注见 §12。

T3 已实现：`command` 帧的 `install`——在应用根用 `yarn add` 补装缺失依赖，装完默认热重载，
不重启进程。安全默认 `allowInstall: false`，开启后只放行 `installAllowlistPrefixes` 前缀。
协议见 [PROTOCOL.md](./PROTOCOL.md) §13。
已用真实 npm 包在常驻实例上验证「卸依赖 → 冷启动失败 → install 补装 → 自动 reload 恢复」，
`@koishijs/*` 核心零 unload、连接不断。

## 安装

```bash
npm i koishi-plugin-adapter-dsh
```

在 Koishi 控制台启用「适配器：dsh」，填 `token` 和 `path`。

## 配置

| 字段 | 默认 | 说明 |
|---|---|---|
| `path` | `/dsh` | WebSocket 升级路径 |
| `token` | 必填 | 共享密钥，DSH 侧相同 |
| `selfId` | `dsh` | 在 Koishi 里的机器人账号 |
| `channelId` | `dsh:dev` | 默认频道 |
| `allowRemote` | `false` | 只收本机连接 |
| `heartbeatIntervalMs` | `15000` | 建议给客户端的心跳间隔 |
| `heartbeatTimeoutMs` | `45000` | 收不到任何帧就断开（4004） |
| `handshakeTimeoutMs` | `10000` | 握手超时（4008） |
| `maxConnections` | `1` | 已就绪连接上限，新连接顶掉旧的（4005） |
| `allowInstall` | `false` | 允许 DSH 在应用根执行 `yarn add` |
| `installAllowlistPrefixes` | `koishi-plugin-`, `@koishijs/plugin-` | 安装白名单前缀 |
| `installTimeoutMs` | `170000` | 单次 `yarn add` 超时（客户端等 200s，服务端先回） |
| `log` | `true` | 转发日志 |
| `logLevels` | info/success/warn/error | 转发级别；`debug` 需要显式加入 |

依赖 Koishi 的 `server` 服务（`@cordisjs/plugin-server`，控制台默认自带）。

## 实现说明

本包以 **CommonJS** 发布。Koishi 4.18.11 的 ESM 入口在 Node 下加载即崩：
`koishi/lib/index.mjs` → `@koishijs/loader/lib/index.mjs` 里
`import Loader from './shared.js'` 拿到的是 CJS 的 `module.exports` 对象，
`NodeLoader extends` 一个非构造函数会直接抛 `TypeError`。Koishi loader 用 `import()`
加载插件，CJS 入口照常工作，所以这里不带 `"type": "module"`。

## 本地联调

```bash
node --check lib/index.js
```

起 Koishi 并启用插件后，用任意 WebSocket 客户端连 `ws://127.0.0.1:5140/dsh`
（`path` 按配置），第一帧发 `hello`：

```json
{ "v": 1, "id": "12345678", "type": "hello", "ts": 1765521234567, "data": { "token": "<与配置一致>", "client": { "name": "dsh-koishi-dev", "version": "0.1.0" } } }
```

收到 `ready` 后按 `heartbeat.intervalMs` 发 `ping`，服务端回 `pong`（`seq` 原样回填）：

```json
{ "v": 1, "id": "12345679", "type": "ping", "ts": 1765521240000, "data": { "seq": 1, "ts": 1765521240000 } }
```
