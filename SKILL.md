# koishi-plugin-adapter-dsh 上手（给 agent）

最短路径：在**本机常驻 Koishi** 上把源码插件跑起来、发消息验证、改代码即时生效。
适配器只是一条反向 WebSocket 通路，DSH 不启停 Koishi。

## 这是什么

Koishi 4.18 适配器：Koishi 用 `ctx.server.ws` 监听 `/dsh`，DSH 作为客户端连进来，
token 常量时间校验、默认只收回环。一条连接只切 Bot 的 `online/offline`，不重建 Bot；
日志走 reggol `Logger.targets` 实时回传。线路契约见 [PROTOCOL.md](./PROTOCOL.md)。

## 现场与前置

- Koishi 常驻 `D:\GitHub\koishi-dev`，`127.0.0.1:5140`，路径 `/dsh`，适配器挂在 `group:dsh-dev` 下，
  `allowInstall: true`。由 WMI 拉起，重启 DSH 不掉线——**别用工具启停 Koishi**。
- 配置在 `koishi.yml` 的 `koishi-plugin-adapter-dsh:mks8qx`：`token: t0-dev-token`、`path: /dsh`。
  桥端 token 必须与之一致，否则 `bad_token` 后 4001。
- DSH 侧的 `koishi_*` 工具在本会话直接可调；先 `koishi_status` 确认已 ready，断了再 `koishi_connect`。
- 源码放 `D:\GitHub\koishi-plugin-<name>`（**不要**塞进 koishi-dev 里面），临时物用 `.tmp-dsh-*`。

## 工具

| 工具 | 参数 | 说明 |
|---|---|---|
| `koishi_status` / `koishi_ping` | — | 桥状态 / RTT |
| `koishi_connect` | `url?` | 连接桥，一般按配置自动 |
| `koishi_dev` | `dir`, `target?`, `stop?` | 起/停 `tsc -w`；从 dir 逐级向上找 tsc |
| `koishi_enable` | `path`, `config?` | 挂本地插件；`config` 是整份配置，不是合并 |
| `koishi_expect` | `input`, `expect`, `timeoutMs?`, `channelId?` | 发消息并等匹配回执，失败带 adapter 日志 |
| `koishi_send` / `koishi_read` | `text` / `limit?` | 只发 / 读缓冲回执 |
| `koishi_logs` | `limit?`, `level?` | 读 Koishi 侧日志 |
| `koishi_reload` | `target?` | 热重载；省略 = 只重载第三方 `koishi-plugin-*` |
| `koishi_install` | `packages[]`, `reload?` | 应用根 `yarn add` 补依赖，装完自动重载 |
| `koishi_disable` | `name` | 卸条目，认完整 key、包名、目录短名（带点/去点） |
| `koishi_disconnect` | — | 只关桥，不动 Koishi |

## 标准五步

1. **建**：`D:\GitHub\koishi-plugin-<name>\package.json`（`main: lib/index.js`、`files: ["lib"]`、
   `devDependencies.typescript`）、`tsconfig.json`（照抄 `D:\GitHub\koishi-plugin-nezha\tsconfig.json`，
   要 `rootDir: src` / `outDir: lib`）、`src/index.ts`。
2. **编**：`koishi_dev({ dir })`，等 `status` 变 `ok`、`errors` 为空。
3. **挂**：`koishi_enable({ path: 'D:\\GitHub\\koishi-plugin-<name>' })`，要 `ok: true` 和 `key`
   （形如 `../x:hash`）。失败会自动 dispose 并回滚 key，可直接重试。
4. **测**：`koishi_expect({ input: '插件 命令', expect: '期望文本' })`，`pass: true` 才继续。
5. **改**：改 `src` 存盘 → 编译成功自动 reload，不用手动发命令；要换配置走
   `koishi_reload({ target, config })` 或冷启动 Koishi。

## 失败怎么看

- 帧级 `error.code`：`bad_token`（→4001，核对 token）、`not_ready`、`duplicate_hello`、`malformed`、
  `version_mismatch`（→4003）、`not_allowed`（→4002，非回环）、`kicked`（→4005，被新连接顶掉）、
  `unsupported_type`（仅报错，不关连接）。
- 命令 `result.code`：`reload_target_not_found`、`reload_path_invalid`、`reload_path_ambiguous`、
  `reload_config_invalid`、`reload_self_refused`、`loader_unavailable`、`reload_failed`；
  enable 另有 `enable_path_invalid`、`enable_exists`、`enable_failed`；
  disable 另有 `disable_target_not_found`、`disable_target_ambiguous`、`disable_group_refused`、
  `disable_self_refused`、`disable_core_refused`、`disable_failed`。
  `detail` 以 `busy:` 开头 = 有别的命令在跑；reload/install/enable/disable 共用一把锁且**不排队**。
- `install_*`：`install_disabled`（没开 `allowInstall`）、`install_not_allowed`（白名单外或语法错）、
  `install_failed`（看 `output` 尾部 8KB）、`install_timeout`（默认 170s）。
- 运行期异常看 `koishi_logs({ level: 'error' })`；`koishi_expect` 失败时 `logs` 里就有 adapter 侧报错。

## 坑（都踩过）

- 配置条目 key **不能写绝对路径**：`D:\...` 会被 `split(':')` 切成 `D`，报 `cannot resolve plugin "D"`。
  用相对 key 加引号，或直接 `koishi_enable`。
- 点开头的目录（`plugins/.tmp-*`）不是 yarn workspace，别指望它装本地依赖。
- 运行中手改 `koishi.yml` 再 reload **不生效**：loader 用内存旧配置重跑并覆盖文件。要改走 `reload({ path, config })`。
- 同名目录/同名包会 `*_ambiguous`，给完整 key。
- `@koishijs/*` 核心永不 reload（dispose 会拆掉 server、HTTP 甚至这条 WS）；重载适配器自身要 `force`，必断线重连。
- enable/disable 只支持 `@koishijs/loader`；disable 拒绝 group、核心插件与适配器自身。
- `reload` 的 `path` 可给文件或目录，但必须是绝对路径或应用根相对路径，且上级得有 `package.json`。

## 收尾

`koishi_dev({ dir, stop: true })` → `koishi_disable({ name })` → 删 `.tmp-dsh-*`。
留在现场的东西（key、路径、残留条目）逐条写进回话。
