# DSH ⇄ Koishi 反向 WebSocket 协议 v1

> 线路级契约。实现必须按本文档收发；改字段先改本文档并升 `v`。
> 服务端 = Koishi（`koishi-plugin-adapter-dsh`），客户端 = DSH（`dsh-koishi-dev`）。

## 1. 传输

- 一条原生 WebSocket 连接，文本帧，UTF-8 JSON。
- 服务端在 Koishi 的 HTTP 服务上按路径注册升级路由，默认 `/dsh`（配置项 `path`）。
- 客户端连接 `ws://<host>:<port><path>`，默认 `ws://127.0.0.1:5140/dsh`。
- 连接是**临时**的：客户端可以随时断开重连；断开不影响 Koishi 里的插件与 Bot 配置。

## 2. 信封

每帧一个 JSON 对象：

```json
{ "v": 1, "id": "<发送方生成，8-36 字符>", "type": "hello", "ts": 1765521234567, "data": {} }
```

| 字段 | 类型 | 说明 |
|---|---|---|
| `v` | int | 协议版本，当前 1；不匹配直接关连接 |
| `id` | string | 发送方自增/随机，用于回执与去重；接收方只回填到 `data.replyTo` |
| `type` | string | 帧类型，见下表 |
| `ts` | int | 发送方毫秒时间戳 |
| `data` | object | 类型相关载荷，缺省 `{}` |

未知 `type`：回 `error`（`code: unsupported_type`），**不关连接**。

## 3. 握手

```
client                                server
  |---- hello {token, client} --------->|
  |                                     | 校验 token / 回环 / 版本
  |<--- ready {server, selfId, ...} ----|
  |                                     |
  |---- ping {seq, ts} ---------------->|
  |<--- pong {seq, ts, serverTs} -------|
```

`ready` 之前除 `hello` 外的帧一律 `error(not_ready)`；10 秒内没收到 `hello` 直接关连接（4008）。

### hello（客户端 → 服务端）

```json
{ "token": "shared-secret", "client": { "name": "dsh-koishi-dev", "version": "0.1.0" } }
```

### ready（服务端 → 客户端）

```json
{
  "protocol": 1,
  "server": { "name": "koishi", "adapterVersion": "0.1.0", "node": "v24.13.0" },
  "platform": "dsh",
  "selfId": "dsh",
  "channelId": "dsh:dev",
  "features": ["ping", "log"],
  "heartbeat": { "intervalMs": 15000, "timeoutMs": 45000 }
}
```

`features` 是能力协商：客户端只能用这里出现过的帧类型。v1 只保证 `ping`、`log`；
后续 `message`、`reload`、`install` 会追加进这个数组。

## 4. 心跳

- **客户端**负责发 `ping`，间隔取 `ready.heartbeat.intervalMs`。
- 服务端 45 秒（`timeoutMs`）收不到任何帧 → 关闭连接（4004）。
- 服务端不主动 ping；客户端断开后由客户端自己决定何时重连。
- `ping` / `pong` 的 `seq` 由客户端递增，服务端原样回填。

## 5. 日志

服务端把 Koishi 的日志（reggol `Logger.targets`）转发给已就绪的客户端：

```json
{ "level": "error", "name": "tnd", "content": "fetch failed: 404", "ts": 1765521234567 }
```

- `level` ∈ `debug | info | success | warn | error`
- 服务端只转发 `logLevels` 配置内的级别；默认 info 及以上
- 客户端必须做有界缓冲（默认 200 条），不能无限增长
- 日志帧**不保序插入到业务帧之前**，只保证按产生顺序到达

## 6. 错误与关闭

```json
{ "code": "bad_token", "message": "invalid token", "fatal": true }
```

| code | 含义 | fatal |
|---|---|---|
| `bad_token` | token 不匹配 | 是，随后 4001 |
| `not_ready` | 握手前发了别的帧 | 否 |
| `duplicate_hello` | 重复 hello | 否 |
| `malformed` | JSON 解析失败 / 信封缺字段 | 是，随后 4003 |
| `version_mismatch` | `v` 不是 1 | 是，随后 4003 |
| `unsupported_type` | 未知 type | 否 |
| `not_allowed` | 非回环地址且未开 `allowRemote`；或命令未授权 | 是，随后 4002 |
| `kicked` | 被更新的连接顶掉 | 是，随后 4005 |

关闭码补充：4008 = 握手超时，4004 = 心跳超时。`1000` 是正常关闭。

## 7. 命令帧（历史预留；现行契约见 §11 reload、§13 install）

> 本节是 T0 的预留草案，示例里的 `data.replyTo` 与 `needsApproval` 已过时，**以 §11 / §13 为准**。

自动重载与自动补依赖都走同一对帧，服务端按 `features` 声明是否支持。

```json
{ "type": "command", "data": { "cmd": "reload", "args": { "plugins": ["tnd"] }, "replyTo": "<id>" } }
{ "type": "result",  "data": { "replyTo": "<id>", "ok": true, "detail": "reloaded in 412ms" } }
{ "type": "command", "data": { "cmd": "install", "args": { "packages": ["koishi-plugin-foo@1.2.3"] } } }
```

约束（写进 T2/T3 的实现）：

- `reload` 只调用 Koishi loader 的热重载，**禁止重建进程**。
- `install` 只允许配置白名单内的包名/版本范围；**默认根本不允许执行**，必须在 Koishi 侧显式开启 `allowInstall`（见 §13），没有 `needsApproval` 这种逐次确认帧。
- 两个命令都必须带超时与产物回传（stdout/stderr 合并后尾部 8KB）。

## 8. 安全

- 只接受回环地址（`127.0.0.0/8`、`::1`、其映射形式），除非显式 `allowRemote: true`。
- `token` 必填，常量时间比较。
- 默认最多 1 条连接，新连接顶掉旧连接（4005）。
- 不通过网络发送凭据；日志在转发前不做脱敏，客户端自己负责展示范围。

## 9. 版本策略

- `v` 不变 = 向后兼容，只加字段与 `features`。
- 破坏性改动升 `v`，服务端对旧版本回 `version_mismatch`。

## 10. 消息（T1 追加）

本节只新增既有的信封字段与一个 `type`，`v` 仍为 1。`ready.features` 从 T1 起为
`["ping", "log", "message"]`（§3 的 ready 示例是 T0 快照，其余字段语义不变）。
客户端只在 `features` 出现 `message` 时收发本节的帧。

### message（客户端 → 服务端，DSH 发测试消息）

```json
{
  "v": 1,
  "id": "12345678",
  "type": "message",
  "ts": 1765521234567,
  "data": {
    "channelId": "dsh:dev",
    "userId": "dsh:dev-user",
    "nickname": "DSH",
    "plain": "ping",
    "content": [{ "type": "text", "attrs": { "content": "ping" }, "children": [] }],
    "timestamp": 1765521234567
  }
}
```

- `channelId` 必填（非空字符串）；`plain` 必填（字符串）。校验失败回
  `error { code: "invalid_message", fatal: false }`，**不关连接**。
- `userId` 缺省为 `<selfId>-user`；`nickname` 缺省为 `userId`；`timestamp` 缺省取信封 `ts`。
- 服务端以 `plain` 为准，构造 Session 后 `bot.dispatch`：

  ```js
  bot.session({
    type: 'message',
    channel: { id: channelId, type: 0 },
    user: { id: userId, name: nickname },
    message: { id: frame.id, content: plain, elements: [text(plain)] },
    id: frame.id,
    content: plain,
    timestamp,
  })
  ```

- `content` 在 v1 只保证 `text`，服务端不解析它（以 `plain` 为权威）。
- dispatch 同步抛错回 `error { code: "dispatch_error", message, fatal: false }`，连接保持。

### message（服务端 → 客户端，Bot 回复）

```json
{
  "v": 1,
  "id": "87654321",
  "type": "message",
  "ts": 1765521234999,
  "data": {
    "channelId": "dsh:dev",
    "messageId": "dsh-1",
    "plain": "pong",
    "content": [{ "type": "text", "attrs": { "content": "pong" }, "children": [] }],
    "timestamp": 1765521234999
  }
}
```

- 由 `Bot.createMessage(channelId, content, referrer, options)` 触发：适配器把 h fragment
  拍平成 `plain`，返回 `[{ id, channel: { id }, content }]`；`Bot.sendMessage` 基类据此映射 id。
- `messageId` 为适配器进程内自增的 `dsh-N`，不保证跨重连唯一。
- **没有已就绪连接时不发送**：`createMessage` 直接抛错（Koishi 会记进日志），不静默成功。
- 富文本降级（v1）：`content` 里只保证 `text`；`quote` / `at` 等拍平成 text；
  `image` 忽略，服务端记一条 `warn` 日志。

## 11. 命令与结果（T2 追加）

本节只新增 `command` / `result` 两种帧，`v` 仍为 1。`ready.features` 从 T2 起为
`["ping", "log", "message", "reload"]`（§3 的 ready 示例是 T0 快照，其余字段语义不变）。
客户端只在 `features` 出现 `reload` 时发送本节的命令。§14 给 `args` 追加 `path` / `config`。

### command（客户端 → 服务端）

```json
{
  "v": 1,
  "id": "9f3c1a7d2b",
  "type": "command",
  "ts": 1765521234567,
  "data": { "cmd": "reload", "args": { "target": "koishi-plugin-foo" } }
}
```

- `data` 里**只有** `cmd` 与 `args`，**没有** `data.replyTo`（§7 的旧示例已过时，以本节为准）。
- 回执键是收到的 command 帧的**信封 `id`**（见 result.replyTo），不是任何嵌套字段。
- `args.target` 可省略：字符串，插件 id 或包名；省略/空串 = 全部可重载条目。
- `args.force` 可省略：布尔，仅用于放行"重载适配器自身"，见下。

### result（服务端 → 客户端）

成功：

```json
{
  "v": 1,
  "id": "c0a8f5e1d2",
  "type": "result",
  "ts": 1765521234999,
  "data": {
    "replyTo": "9f3c1a7d2b",
    "ok": true,
    "detail": "reloaded 2 entries in 412ms",
    "entries": ["probe:5web2o", "chat:9k2x1c"]
  }
}
```

失败（连接保持）：

```json
{
  "v": 1,
  "id": "c0a8f5e1d3",
  "type": "result",
  "ts": 1765521234999,
  "data": {
    "replyTo": "9f3c1a7d2b",
    "ok": false,
    "detail": "没有匹配 \"koishi-plugin-nope\" 的 loader 条目",
    "code": "reload_target_not_found"
  }
}
```

- `replyTo` 必须等于对应 command 帧的信封 `id`；对不上的 result 客户端应丢弃。
- `entries` 是被重载条目的 Koishi loader id（形如 `probe:5web2o`，即配置 key），成功时必有；
  部分成功时列出已经成功的条目。
- `detail` 成功时固定包含条目数与耗时（`reloaded N entries in Xms`），可直接给用户看。
- 失败 `code`：

  | code | 含义 |
  |---|---|
  | `reload_target_not_found` | `target` 没有匹配的 loader 条目 |
  | `loader_unavailable` | 没有 `ctx.loader`（非 loader 启动），或 loader 实现无法识别 |
  | `reload_failed` | loader/插件在重载中抛错，或部分成功，或已有 reload 在执行 |
  | `unsupported_command` | `cmd` 不是 `reload` |
  | `reload_self_refused` | 命中适配器自身且 `args.force !== true`（T2 增补，不在原三码内） |

### target 语义

- **省略 / 空串**：只重载"第三方插件"——解析出的包名匹配
  `/^(?:@[^/]+\/)?koishi-plugin-/`，并排除适配器自身。理由：核心插件（`@koishijs/plugin-server`、
  `plugin-http` 等）被 dispose 会拆掉正在运行的 server/HTTP 服务甚至这条 WS；`group` 条目
  会连带 dispose 全部子插件。所以默认只碰开发者自己的 `koishi-plugin-*`。
- **显式 target**：按以下任一值精确匹配——loader id（`probe:5web2o`）、fork key（`5web2o`）、
  配置短名（`probe`）、完整包名（`koishi-plugin-probe`）。命中 `group` 条目回
  `reload_failed`（group 不能单独热重载）。
- **适配器自身**：任何情况下默认拒绝（`reload_self_refused`），因为 dispose 自己会关掉这条
  socket；`args.force === true` 才执行，执行后连接必然断开，属于调试用途。

### 硬约束（实现必须遵守）

- 只调用 loader 的热重载；**禁止**重启进程、**禁止** `loader.exit()` / `fullReload()`、
  **禁止**要求 DSH 重连才生效。
- 默认不改写 loader 配置：重载过程中的临时 key 变更必须在同一 tick 还原，配置文件内容不变；
  §14 的 `args.path` / `args.config` 是显式例外（会落盘）。
- 重载失败不得断开连接，任何异常都不得逃出帧处理（只有 force 重载自身除外）。

## 12. 热重载实现说明（T2，实测于 2026-12-12）

> 本节是实现备注，不是线路契约；实现可以换，但 §11 的可观察行为不变。

**运行时到底是哪个 loader**：Koishi 4.18.11（本仓库 devDependency）挂到 `ctx.loader` 的是
`@koishijs/loader` 4.6.11 的 `NodeLoader`，**不是** `@cordisjs/loader` 0.13.1：

- `ctx.loader.constructor.name === 'NodeLoader'`，有 `reload()` / `unload()` / `resolve()`，
  没有 `entries()`；插件由 `NodeLoader.import()` 里的 `require()` 加载。
- `@cordisjs/loader` 0.13.1 是独立 `cordis` 3.18.1 框架的包（`cordis` 的依赖），
  Koishi 4.18.11 全部入口（CJS worker / ESM 构建）都不使用它的 `Entry` API。

实测 A（真实 loader，改 `probe/index.js` 后观察回复）：

| 做法 | 结果 |
|---|---|
| `loader.reload(parent,key,source)`（fork 已存在 → `fork.update`） | 仍是旧代码（v1），不重新 import |
| `fork.dispose()` + `loader.reload()`，不清 `require.cache` | 仍是旧代码（v1）——模块缓存生效 |
| 清 `require.cache` + `fork.dispose()` + `loader.reload()` | 新代码生效（v2/v3/v4），每次约 1–5ms |

实测 B（`@cordisjs/loader` 0.13.1 `Entry`，对照）：

- `entry.refresh()`：有 fork 时什么都不做，不会重新 import → 旧代码；
- `entry.update({})`：只 `partial-dispose` + `patch()` → 旧代码；
- `entry.stop()` + `entry.start()`：会再次 `tree.import()`，但 Node 的 ESM/CJS 模块缓存不会
  因此失效 → 仍是旧代码；原生 `import()` 对文件 URL 的缓存连 `?query` 也不能让 CJS 重新求值。
  因此适配器对 cordis loader 只承诺"重新应用 + 尽力清 CJS 缓存"，Koishi 4 走的是真正生效的老 loader 路径。

老 loader 的落地步骤（适配器里的 `reloadKoishiEntry`）：

1. 从 `ctx.scope[Symbol.for('koishi.loader.record')]` 递归列出 fork（含嵌套 group）；
2. 解析包名：`loader.store` → `loader.cache` 的模块文件 → 向上找最近的 `package.json`；
3. 删除该包目录下所有 `require.cache` 条目；
4. `fork.dispose()`——koishi loader 的 `internal/fork` 监听会把配置 key 改成 `~key`（等于禁用）
   并延迟写盘，因此在同一 tick 内还原 `config[key]`，配置文件不会被写成禁用；
5. `await loader.reload(parent, key, source)`，由 `require()` 重新加载模块；
6. 校验新 fork 已创建；全程 `try/catch`，失败只回 `result`，连接保持。

已知限制：如果目标插件本身是 ESM（`type: module`，走 Node 的 `require(esm)`），ESM 模块缓存
可能仍持有旧实例；Koishi 4 的 loader 用 `require()`，普通 CJS 插件不受影响。

## 13. 安装依赖（T3 追加）

本节只新增 `command` 的一个 `cmd` 与 `result` 的若干字段，`v` 仍为 1。
`ready.features` 从 T3 起为 `["ping", "log", "message", "reload", "install"]`（§14 起再加 `enable`、`disable`）。
客户端只在 `features` 出现 `install` 时发送本节命令。

### command（客户端 → 服务端）

```json
{
  "v": 1,
  "id": "7d2f0c1a9e",
  "type": "command",
  "ts": 1765521234567,
  "data": {
    "cmd": "install",
    "args": { "packages": ["koishi-plugin-foo@1.2.3"], "reload": true }
  }
}
```

- `args.packages` 必填：**非空字符串数组**，每项是 npm 包名 + 可选版本/范围/tag，例如
  `koishi-plugin-foo`、`koishi-plugin-foo@1.2.3`、`@koishijs/plugin-foo@^4`。
- `args.reload` 可省略：布尔，默认 `true`；`false` 时安装成功也不热重载。
- 服务端在**应用根目录**执行 `yarn add <packages...>`（不是适配器自己的目录）：
  优先 `ctx.baseDir`，取不到用 `process.cwd()`；该目录必须存在 `package.json`。
- 全程不重启进程、不调 `loader.exit()`、不改配置文件；安装期间事件循环不被阻塞
  （异步子进程），`ping` 照常回 `pong`。
- 与 `reload` 共用一把锁：同一时间只允许一个命令。

### result（服务端 → 客户端）

成功（默认带回自动重载结果）：

```json
{
  "v": 1,
  "id": "8a1e3b7c2d",
  "type": "result",
  "ts": 1765521242890,
  "data": {
    "replyTo": "7d2f0c1a9e",
    "ok": true,
    "detail": "installed 1 package in 8123ms; reloaded 1 entries in 13ms",
    "installed": ["koishi-plugin-foo@1.2.3"],
    "output": "➤ YN0000: · Done with warnings in 8s\n...",
    "entries": ["foo:9k2x1c"],
    "reload": { "ok": true, "detail": "reloaded 1 entries in 13ms", "entries": ["foo:9k2x1c"] }
  }
}
```

失败（连接保持）：

```json
{
  "v": 1,
  "id": "8a1e3b7c2e",
  "type": "result",
  "ts": 1765521242999,
  "data": {
    "replyTo": "7d2f0c1a9e",
    "ok": false,
    "code": "install_failed",
    "detail": "yarn add 失败（exit 1）",
    "output": "➤ YN0000: ┌ Resolution step\n➤ YN0001: │ Error: koishi-plugin-... not found\n"
  }
}
```

字段：

| 字段 | 出现时机 | 语义 |
|---|---|---|
| `replyTo` | 恒有 | 对应 command 帧的信封 `id` |
| `ok` | 恒有 | 安装是否成功（自动重载失败不翻转它，见下） |
| `detail` | 恒有 | 单行人类可读结果；成功时含 `installed N package(s) in Xms` 与重载摘要 |
| `installed` | 成功时 | 实际传给 yarn 的包名数组（原样） |
| `output` | 恒有（可能为空串） | yarn 的 stdout+stderr **尾部 8KB**（按 UTF-8 字节截断，不切断多字节字符） |
| `entries` | 自动重载成功时 | 同 §11：被重载的 loader 条目 id |
| `reload` | 请求了重载时 | `{ok, detail, code?, entries?}`；重载失败时 `ok:false`，但外层仍 `ok:true` |

### 错误码

| code | 含义 |
|---|---|
| `install_disabled` | Koishi 配置 `allowInstall` 不是 `true`（默认 false，直接拒绝，不执行任何命令） |
| `install_not_allowed` | `packages` 不是非空字符串数组、包名/版本语法非法，或包名不在前缀白名单内 |
| `install_failed` | yarn 不可用、应用根找不到 `package.json`、yarn 退出码非 0，或**已有命令在执行**（此时 `detail` 以 `busy:` 开头） |
| `install_timeout` | 超过 `installTimeoutMs`（默认 170000ms）被终止，子进程树一并 kill |
| `unsupported_command` | `cmd` 既不是 `reload` 也不是 `install` |

### 安全默认

- `allowInstall: false`（默认）下任何 install 都回 `install_disabled`，连子进程都不会创建。
- 开启后仍只放行 `installAllowlistPrefixes`（默认 `["koishi-plugin-", "@koishijs/plugin-"]`）
  前缀的**包名**；前缀匹配的是去掉 `@version` 后的名字，带 scope 的 `@koishijs/plugin-*` 同样适用。
- 包名语法收紧为 `name` / `scoped name` + `@版本/tag`，不允许空白、引号、分号、路径分隔符等。
- 注意：白名单只限制"装哪个包"，不限制包自己的安装脚本。`yarn add` 会执行依赖的
  `postinstall`，所以 `allowInstall` 只适合本机开发联调，不要在生产实例上打开。

### 实现备注（不是线路契约）

- **Windows 上不能直接 `execFile('yarn.cmd')`**：Node ≥ 20.12（CVE-2024-27980 修复）对
  `.cmd`/`.bat` 的 spawn 直接抛 `EINVAL`。实现改为在 PATH 上定位 `yarn.cmd`，再解析出它
  背后的 `yarn.js`（`@yarnpkg/cli-dist` / `yarn` / `corepack` 三种常见布局，或读 shim 里的
  `%dp0%\...js`），用 `execFile(process.execPath, [yarn.js, 'add', ...packages])` 执行。
  这仍然**不经过 shell**，包名也从不拼进命令行字符串。POSIX 上直接 `execFile('yarn', ...)`。
- 超时默认 **170s**（不是 180s）：DSH 客户端自身固定 180s 超时，服务端必须先在 170s 收尾并
  回 `install_timeout`，否则客户端会先合成自己的 `timeout`，看不到服务端的输出与错误码。
- 超时/停止时用 `taskkill /pid <pid> /T /F`（Windows）终止整棵子进程树；`dispose` 时也会终止
  正在跑的 yarn。
- 自动重载走 §11 的同一套 `reloadPlugins()`，但用 `all` 选择模式：覆盖第三方**和本地目录插件**
  （后者的包名往往不匹配 `koishi-plugin-*`，只按默认过滤会漏掉缺依赖的一方，装完等于没装），
  仍排除适配器自身与 `@koishijs/*` 核心插件；`install` 命令不认 `args.target` / `args.force`。
  实测：本地 `plugins/*` 插件缺依赖 → install → 该条目被 unload/apply、功能恢复，连接不断。
- "装完就能被 reload 应用"的前提是插件已在 Koishi 配置里（`koishi.yml`）有条目——
  loader 只会重新 import 已配置的条目；install 本身不改配置。
- 自动 reload 有两条硬前提：一是配置里有、loader record 里没有（import/apply 失败）的条目也要能被重新 import；
  二是 Node 26 的 CJS loader 在 native 层按路径缓存 package.json 的「不存在」结果
  （internal/modules/package_json_reader），补装后不会失效，所以解析兜底要临时替换
  `Module._readPackage` 重读磁盘，再清 `Module._pathCache`/`_statCache` 重跑原解析。
- 因此「补装后无需重启进程」成立，但首轮兜底会打一行 ExperimentalWarning
  （`Module._readPackage` 是实验 API，每进程一次）。

## 14. 运行期配置与本地插件挂载（T4 追加）

本节给 §11 的 reload 追加两个可选参数，并新增 `enable` / `disable` 两种帧；`v` 仍为 1。
`ready.features` 从 T4 起为
`["ping", "log", "message", "reload", "install", "enable", "disable"]`。
客户端只在 `features` 出现对应项时发送本节内容。

适用范围：**本机开发联调**。enable 会在运行中的实例里 apply 磁盘上的代码，disable 会 dispose
正在跑的插件；两者都不重启进程、不调 `loader.exit()`、不要求重连。

### reload 追加参数（客户端 → 服务端）

```json
{
  "v": 1,
  "id": "4a8c1e0b7d",
  "type": "command",
  "ts": 1765521234567,
  "data": {
    "cmd": "reload",
    "args": { "path": "plugins/foo/index.js", "config": { "prefix": "!" } }
  }
}
```

- `args.path` 可省略：本地源码/构建文件的路径，绝对路径或应用根相对路径都可以，
  文件或它所在的目录都行。服务端换算成 loader 条目（见下），与 `args.target` 同时给时
  `path` 优先。命中 0 条回 `reload_target_not_found`，命中多条回 `reload_path_ambiguous`。
- `args.config` 可省略：对象，替换该条目在 loader 里的**整份配置**（不是深合并），
  落盘后再热重载，做到「改配置热生效」。非对象回 `reload_config_invalid`。
  只改磁盘上的 `koishi.yml` 再 reload 不生效：loader 用内存里的旧配置重跑，并在 dispose 时
  用旧配置把文件覆盖回去；所以必须先写内存配置再 `saveConfig`。
- 成功时 `result` 追加 `config: true`、`path`（换算后的相对 key）。

**路径换算（实现契约）**：绝对路径 → 规范化；相对路径 → 相对应用根（`ctx.baseDir`）解析；
从目标（文件取父目录）向上找最近的含 `package.json` 的目录；用该目录反推三项匹配值——
应用根相对 key（如 `./plugins/foo`）、`package.json` 的 `name`、绝对目录——与 loader 条目的
key / 配置短名 / 包名 / 解析出的目录或文件逐一比对。为什么不能直接把绝对路径当 key：
loader 用 `key.split(':', 1)` 取插件名，Windows 的 `D:\...` 会被切成 `D`，报
`cannot resolve plugin "D"`；因此落盘一律用相对路径形式，并对这类 key 加单引号。

### enable（客户端 → 服务端）

```json
{
  "v": 1,
  "id": "5b9d2f1c8e",
  "type": "enable",
  "ts": 1765521234567,
  "data": { "args": { "path": "plugins/tmp-probe", "config": { "verbose": true } } }
}
```

- 入口按该目录 package.json 的 `exports["."]` / `main` 解析，再退 `index.js`，只接受 `.js` / `.cjs` / `.mjs`；
  解析不到回 `enable_path_invalid`（detail 列出试过的候选）。只有 `exports` 没有 `main` 时，key 用入口文件相对路径，
  便于 loader 直接 require 文件。
- `args.path` 必填，语义同上述路径换算；目录里必须有 `package.json`，入口必须能被应用根解析到。
- `args.config` 可省略，对象，默认 `{}`；非对象回 `enable_config_invalid`。
- 挂载位置跟现场 `koishi.yml` 的 `dsh-dev` group 对齐：存在 `group:dsh-dev` 活动条目就挂它下面，
  没有该 group 才挂根；不改用户已有条目与 group 结构。
- 新 key 形如 `./plugins/tmp-probe:<6 位随机>`（正斜杠、带引号写盘），随机后缀避免撞 key。
- 服务端写内存配置 + `saveConfig`，再 `loader.reload()` apply；apply 抛错则 dispose 新 fork、
  从配置回滚并回 `enable_failed`，已有条目不受影响。
- 与 reload / install 共用一把锁：同一时间只允许一个命令，其余回 `enable_failed`（detail 以 `busy:` 开头）。

### disable（客户端 → 服务端）

```json
{
  "v": 1,
  "id": "6c0e3a2d9f",
  "type": "disable",
  "ts": 1765521234567,
  "data": { "args": { "name": "probe:97rlpm" } }
}
```

- `args.name` 必填，字符串；按 loader id、fork key、配置短名、包名、文件/目录绝对路径精确匹配。
  本地目录还可只给目录名：`basename` 原样、去掉前导点、补上前导点三种写法都认（`.tmp-a` / `tmp-a`），
  也认该目录 `package.json` 的 `name`。
- 0 条回 `disable_target_not_found`，多条回 `disable_target_ambiguous`（先给更精确的值）。
- 服务端 `loader.unload()` + 从内存配置删除 key（连同 loader 自动加的 `~key` 备份）并落盘。
- 拒绝：group 条目（`disable_group_refused`）、适配器自身（`disable_self_refused`）、
  `@koishijs/*` 核心插件（`disable_core_refused`，dispose 它们会拆掉正在用的服务）。
- 同样受命令锁保护，busy 时回 `disable_failed`。
- 与 enable 对称：disable 之后再 enable 同一个目录即可恢复。

### result（服务端 → 客户端）

```json
{
  "v": 1,
  "id": "7d1f4b3e0a",
  "type": "result",
  "ts": 1765521234899,
  "data": {
    "replyTo": "5b9d2f1c8e",
    "ok": true,
    "detail": "enabled ./plugins/tmp-probe:9k2x1c in 18ms",
    "entries": ["./plugins/tmp-probe:9k2x1c"],
    "key": "./plugins/tmp-probe:9k2x1c",
    "file": "D:/GitHub/koishi-dev/plugins/tmp-probe/index.js"
  }
}
```

- `replyTo` 恒为对应帧的信封 `id`；`ok`、`detail` 恒有；`entries` 语义同 §11（这里是单个 key）。
- enable / disable 成功时追加 `key`；enable 另追加 `file`（解析出的入口绝对路径）。
- 失败 `code`：

  | code | 含义 |
  |---|---|
  | `reload_path_invalid` | `args.path` 为空、不存在，或路径及上级都没有 `package.json` |
  | `reload_path_ambiguous` | 路径命中了多个 loader 条目 |
  | `reload_config_invalid` | `args.config` 不是对象 |
  | `reload_target_not_found` | 路径没有匹配的条目（也用于无路径时的 target 未命中） |
  | `reload_self_refused` / `reload_failed` / `loader_unavailable` | 同 §11 |
  | `enable_path_invalid` | `args.path` 为空、不存在、没有 `package.json`，或入口解析不到 |
  | `enable_config_invalid` | `args.config` 不是对象 |
  | `enable_exists` | 该目录/包名已经是配置里的条目（改配置请用 reload） |
  | `enable_group_unavailable` | `dsh-dev` group 在配置里但当前没有活动 fork |
  | `enable_failed` | apply 抛错（已回滚）、拿不到配置对象、或已有命令在执行（detail 以 `busy:` 开头） |
  | `disable_target_not_found` | `args.name` 为空或没有匹配条目 |
  | `disable_target_ambiguous` | `args.name` 命中多个条目 |
  | `disable_group_refused` | 命中的是 group 条目 |
  | `disable_self_refused` | 命中的是适配器自身 |
  | `disable_core_refused` | 命中的是 `@koishijs/*` 核心插件 |
  | `disable_failed` | unload 抛错、fork 未从 record 移除、或已有命令在执行 |
  | `loader_unavailable` | 没有 `ctx.loader`，或不是 `@koishijs/loader`（enable / disable 只支持它） |

### 安全默认

- 两种帧都要先完成 hello（token 校验通过）；未鉴权一律 `not_ready`。
- 仅 loopback、token 等 §8 默认不变；本节没有新增网络入口。
- enable 执行的是磁盘上已有代码，等价于把该目录写进 `koishi.yml` 再重启，不联网、不装包。
- disable 不动核心（`@koishijs/*`）与适配器自身，避免拆掉 server/HTTP/这条 WS。
- 回滚：enable 失败会 dispose 新 fork 并删 key；disable 失败只回 result，连接保持。

### 实现备注（不是线路契约）

- 「内存配置」指 `fork.parent.scope.config`（根上是 `loader.entry.scope.config`，与
  `loader.config.plugins` 是同一个对象）。写它之后必须 `await loader.writeConfig(true)`：
  `writeConfig` 会 dump `loader.config`，只改文件会被 dispose 监听里的旧内存配置覆盖。
  用 silent 写盘避免 `app.emit("config")` 触发 group 的 accept 链路（它会拿启动时的旧配置副本
  重跑一遍，可能把刚挂上的条目挤掉）。
- 路径 key 写盘后做一次行级加引号：`'./plugins/x:abc123': {}`。js-yaml 默认不加引号，
  引上只是更明确；解析结果不变。
- enable 后至少 `setImmediate` 再看 fork 是否带 `error`：cordis 的 apply 是异步 ensure 的，
  同步返回时还看不到 apply 抛错。
- 命令锁是`this.commandBusy`，reload / install / enable / disable 共用；busy 不排队，直接拒绝。
- 本节的路径换算与 `packageInfoOf` 共用「最近 package.json」的判定（最多向上 10 层）。
