'use strict'

/**
 * koishi-plugin-adapter-dsh
 *
 * 反向 WebSocket 适配器：DSH（DeepSeek Harness）主动连进来，把测试消息推进 Koishi，
 * 再把回复和日志读回去。线路契约见 PROTOCOL.md。
 *
 * T0 范围：握手（hello/ready）、token 校验、回环限制、心跳（ping/pong）、日志转发、
 * 连接与 Bot 状态生命周期、dispose 幂等。
 * T1 范围：message 帧——入站 DSH 消息构造 Session 并 dispatch，出站 Koishi 回复
 * 覆盖 Bot.createMessage 推回 DSH；features 追加 message。
 * T2 范围：command 帧的 reload 命令——只调用 ctx.loader 的热重载（Koishi 4.x 的
 * @koishijs/loader：清 require.cache + fork.dispose + loader.reload；@cordisjs/loader：
 * Entry.stop + Entry.start），绝不重启进程、不调 loader.exit()、不要求 DSH 重连；
 * features 追加 reload。
 * T3 范围：command 帧的 install 命令——在 Koishi 应用根（ctx.baseDir / cwd，必须有
 * package.json）用 child_process.execFile 异步跑 yarn add，不经过 shell；白名单前缀 +
 * allowInstall 双重开关，180s 内超时（默认 170s）终止子进程树；成功后按需热重载。
 * features 追加 install。
 * T4 范围：运行期配置与插件挂载——reload 认 args.path（源码/构建路径换算成 loader 条目）
 * 与 args.config（写回内存配置 + 落盘 + 热重载），新增 enable / disable 帧；
 * features 追加 enable、disable。绝不重启进程。
 *
 * 注意：本包以 CommonJS 发布。Koishi 4.18.11 的 ESM 入口（koishi/lib/index.mjs）在
 * Node 下加载即崩（@koishijs/loader 的 lib/index.mjs 里 `import Loader from './shared.js'`
 * 拿到的是 CJS 的 module.exports 对象，NodeLoader extends 一个非构造函数），
 * 所以 ESM 插件里 `import 'koishi'` 无法工作；CJS 入口是 Koishi 的既定加载方式。
 */

const { createHash, randomUUID, timingSafeEqual } = require('node:crypto')
const { execFile } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const Module = require('node:module')
const { createRequire } = require('node:module')
const { fileURLToPath } = require('node:url')
const { Adapter, Bot, Schema, h } = require('koishi')
const { version: ADAPTER_VERSION } = require('../package.json')

const PROTOCOL_VERSION = 1

/** 关闭码，与 PROTOCOL.md §6 对齐 */
const CLOSE = {
  normal: 1000,
  goingAway: 1001,
  badToken: 4001,
  notAllowed: 4002,
  malformed: 4003,
  heartbeatTimeout: 4004,
  kicked: 4005,
  handshakeTimeout: 4008,
}

const LOG_LEVELS = ['debug', 'info', 'success', 'warn', 'error']

/** 老 loader（@koishijs/loader 4.6.x）把插件 fork 记在 ctx.scope 的这个 symbol 下。 */
const K_RECORD = Symbol.for('koishi.loader.record')
/** 适配器自己的包名：reload 默认拒绝重载它（除非 args.force === true）。 */
const SELF_PACKAGE = 'koishi-plugin-adapter-dsh'
/** 默认 target=全部 时只重载第三方插件：koishi-plugin-* / @scope/koishi-plugin-*。 */
const RELOADABLE_DEFAULT = /^(?:@[^/]+\/)?koishi-plugin-/

const name = 'adapter-dsh'
const inject = ['server']

const Config = Schema.object({
  path: Schema.string().default('/dsh')
    .description('WebSocket 升级路径，DSH 侧要填同一个。'),
  token: Schema.string().role('secret').required()
    .description('共享密钥，必填；DSH 侧配置同一个值。'),
  selfId: Schema.string().default('dsh')
    .description('这条连接在 Koishi 里对应的机器人账号 id。'),
  channelId: Schema.string().default('dsh:dev')
    .description('默认频道 id；DSH 侧不指定时用它。'),
  allowRemote: Schema.boolean().default(false)
    .description('允许非回环地址连接。默认只收本机，不建议打开。'),
  heartbeatIntervalMs: Schema.natural().default(15_000)
    .description('建议给客户端的心跳间隔（毫秒）。'),
  heartbeatTimeoutMs: Schema.natural().default(45_000)
    .description('超过这么久收不到任何帧就断开（毫秒）。'),
  handshakeTimeoutMs: Schema.natural().default(10_000)
    .description('连上后多久内必须完成 hello（毫秒）。'),
  maxConnections: Schema.natural().default(1).min(1)
    .description('同时允许的已就绪连接数，超出的旧连接会被顶掉（4005）。'),
  log: Schema.boolean().default(true)
    .description('把 Koishi 日志转发给已连接的客户端。'),
  logLevels: Schema.array(Schema.union(LOG_LEVELS))
    .default(['info', 'success', 'warn', 'error'])
    .description('转发哪些级别的日志。'),
  allowInstall: Schema.boolean().default(false)
    .description('允许 DSH 用 command=install 在应用根目录执行 yarn add。默认关闭。'),
  installAllowlistPrefixes: Schema.array(Schema.string())
    .default(['koishi-plugin-', '@koishijs/plugin-'])
    .description('允许安装的包名前缀白名单；包名（含 scope）必须以其中之一开头。'),
  installTimeoutMs: Schema.natural().default(170_000)
    .description('单次 yarn add 的超时（毫秒），超时终止子进程并回 install_timeout。默认 170s，比 DSH 一侧的 180s 短，保证服务端结果先到。'),
})

function apply(ctx, config) {
  ctx.plugin(DshBot, config)
}

/** 常驻 Bot：socket 生灭只改 online/offline，不重建 Bot。 */
class DshBot extends Bot {
  constructor(ctx, config) {
    super(ctx, config, 'dsh')
    this.selfId = config.selfId
    ctx.plugin(DshAdapter, this)
  }

  /**
   * 出站 message（Koishi → DSH）。Bot.sendMessage 基类会自动把返回值的 id 映射出去。
   * 没有就绪连接时抛错（Koishi 会把它记进日志），不能静默成功。
   */
  async createMessage(channelId, content, referrer, options) {
    const adapter = this.adapter
    if (!adapter || typeof adapter.pushMessage !== 'function') {
      throw new Error('adapter-dsh: 适配器尚未就绪，消息未发送')
    }
    return adapter.pushMessage(channelId, content, referrer, options)
  }
}

class DshAdapter extends Adapter {
  static reusable = true

  constructor(ctx, bot) {
    super(ctx)
    this.bot = bot
    this.logger = ctx.logger(name)
    /** @type {Set<object>} 所有连接（含未握手） */
    this.states = new Set()
    /** 出站 messageId 自增计数：dsh-N */
    this.messageSeq = 0
    /** 串行化命令：reload / install 同一时间只允许一个。 */
    this.commandBusy = false
    this.originalResolve = null
    this.wrappedResolve = null
    this.patchResolver()
    /** 正在跑的 yarn 子进程，stop() 时要一并终止。 */
    this.installChild = null
    this.layer = null
    this.logTarget = null
    this.stopped = false
    this.fork(ctx, bot)
    ctx.on('dispose', () => this.stop())
  }

  get config() {
    return this.bot.config
  }

  // Bot.start() 在 Koishi ready 时会调用 connect()；热加载的插件同样走这里。
  async connect() {
    this.start()
    this.syncStatus()
  }

  async disconnect() {
    this.stop()
  }

  start() {
    if (this.stopped || this.layer) return
    const server = this.ctx.server
    if (!server) throw new Error('adapter-dsh 需要 ctx.server（@cordisjs/plugin-server）')
    this.layer = server.ws(this.config.path, (socket, request) => {
      try {
        this.accept(socket, request)
      } catch (error) {
        this.logger.warn('接受连接时出错：%s', error?.stack ?? error)
        this.closeSocket(socket, CLOSE.goingAway, 'internal error')
      }
    })
    if (this.config.log) this.installLogTarget()
    this.logger.info('反向 WebSocket 已监听 %s', this.config.path)
  }

  /** 连接变化后同步 Bot 状态：有 ready 连接才算 online。 */
  syncStatus() {
    if (this.stopped) return
    const online = [...this.states].some((state) => state.ready)
    if (online) this.bot.online()
    else this.bot.offline()
  }

  accept(socket, request) {
    const remote = request?.socket?.remoteAddress
    if (!this.config.allowRemote && !isLoopback(remote)) {
      this.logger.warn('拒绝非回环连接 %s', remote)
      this.sendRaw(socket, 'error', {
        code: 'not_allowed',
        message: 'remote address is not loopback; enable allowRemote to accept it',
        fatal: true,
      })
      this.closeSocket(socket, CLOSE.notAllowed, 'not_allowed')
      return
    }

    const state = {
      socket,
      ready: false,
      hello: null,
      lastSeen: Date.now(),
      handshakeTimer: null,
      heartbeatTimer: null,
    }
    this.states.add(state)

    on(socket, 'message', (data) => this.onMessage(state, data))
    on(socket, 'close', () => this.onClose(state))
    on(socket, 'error', (error) => this.logger.debug('socket 错误：%s', error?.message ?? error))

    state.handshakeTimer = setTimeout(() => {
      if (!state.ready) this.drop(state, CLOSE.handshakeTimeout, 'handshake timeout')
    }, this.config.handshakeTimeoutMs)
    state.handshakeTimer.unref?.()

    this.logger.debug('新连接 %s，等待 hello', remote)
  }

  onMessage(state, data) {
    if (this.stopped || !this.states.has(state)) return
    state.lastSeen = Date.now()

    let frame
    try {
      const text = typeof data === 'string' ? data : Buffer.from(data).toString('utf8')
      frame = JSON.parse(text)
    } catch {
      return this.fail(state, 'malformed', 'frame is not valid JSON', CLOSE.malformed)
    }
    if (!isPlainObject(frame)) {
      return this.fail(state, 'malformed', 'envelope must be an object', CLOSE.malformed)
    }
    // 信封字段校验见 PROTOCOL.md §2：缺 id/ts/type 都算 malformed；v 不是数字才算 malformed，
    // v 是数字但不等于 1 则回 version_mismatch。
    if (typeof frame.id !== 'string' || frame.id.length < 8 || frame.id.length > 36) {
      return this.fail(state, 'malformed', 'envelope.id must be a string of 8-36 chars', CLOSE.malformed)
    }
    if (typeof frame.ts !== 'number') {
      return this.fail(state, 'malformed', 'envelope.ts must be a number', CLOSE.malformed)
    }
    if (typeof frame.v !== 'number') {
      return this.fail(state, 'malformed', 'envelope.v must be a number', CLOSE.malformed)
    }
    if (frame.v !== PROTOCOL_VERSION) {
      return this.fail(state, 'version_mismatch', `unsupported protocol version ${frame.v}`, CLOSE.malformed)
    }
    if (typeof frame.type !== 'string' || !frame.type) {
      return this.fail(state, 'malformed', 'envelope.type must be a non-empty string', CLOSE.malformed)
    }

    const body = isPlainObject(frame.data) ? frame.data : {}
    if (frame.type === 'hello') return this.onHello(state, body)
    if (!state.ready) return this.sendError(state, 'not_ready', 'send hello before any other frame')

    switch (frame.type) {
      case 'ping':
        return this.send(state, 'pong', { seq: body.seq, ts: body.ts, serverTs: Date.now() })
      case 'pong':
        return
      case 'message':
        return this.onMessageFrame(state, frame, body)
      case 'command':
        return this.onCommandFrame(state, frame, body)
      case 'enable':
        return this.onManageFrame(state, frame, body, 'enable')
      case 'disable':
        return this.onManageFrame(state, frame, body, 'disable')
      default:
        return this.sendError(state, 'unsupported_type', `unknown frame type ${frame.type}`)
    }
  }

  onHello(state, body) {
    if (state.ready) return this.sendError(state, 'duplicate_hello', 'hello already received')

    const token = typeof body.token === 'string' ? body.token : ''
    if (!verifyToken(token, this.config.token)) {
      return this.fail(state, 'bad_token', 'invalid token', CLOSE.badToken)
    }

    // 先按上限踢掉旧连接，再把当前连接标记为 ready，避免状态闪烁。
    const limit = Math.max(1, this.config.maxConnections)
    const others = [...this.states].filter((other) => other !== state && other.ready)
    while (others.length >= limit) {
      const old = others.shift()
      this.sendError(old, 'kicked', 'connection replaced by a newer one', true)
      this.drop(old, CLOSE.kicked, 'kicked', false)
    }

    state.ready = true
    state.hello = isPlainObject(body.client) ? body.client : null
    clearTimeout(state.handshakeTimer)
    state.handshakeTimer = null

    const timeout = Math.max(50, this.config.heartbeatTimeoutMs)
    const sweep = Math.max(50, Math.min(1000, Math.floor(timeout / 4)))
    state.heartbeatTimer = setInterval(() => this.checkHeartbeat(state), sweep)
    state.heartbeatTimer.unref?.()

    this.syncStatus()
    this.send(state, 'ready', {
      protocol: PROTOCOL_VERSION,
      server: {
        name: 'koishi',
        adapterVersion: ADAPTER_VERSION,
        node: process.version,
      },
      platform: this.bot.platform,
      selfId: this.bot.selfId,
      channelId: this.config.channelId,
      features: ['ping', 'log', 'message', 'reload', 'install', 'enable', 'disable'],
      heartbeat: {
        intervalMs: this.config.heartbeatIntervalMs,
        timeoutMs: this.config.heartbeatTimeoutMs,
      },
    })
    // ready 先发，日志帧随后；客户端不会在握手完成前收到 log。
    this.logger.info(
      'DSH 已连接（%s %s）',
      state.hello?.name ?? 'unknown',
      state.hello?.version ?? 'unknown',
    )
  }

  /**
   * 入站 message（DSH → Koishi）：构造 Session 并 dispatch 给 Koishi 中间件。
   * 同步异常只回 error(dispatch_error, fatal:false)，连接保持。
   */
  onMessageFrame(state, frame, body) {
    if (typeof body.channelId !== 'string' || !body.channelId) {
      return this.sendError(state, 'invalid_message', 'message.channelId must be a non-empty string')
    }
    if (typeof body.plain !== 'string') {
      return this.sendError(state, 'invalid_message', 'message.plain must be a string')
    }
    const channelId = body.channelId
    const plain = body.plain
    const userId = typeof body.userId === 'string' && body.userId ? body.userId : `${this.bot.selfId}-user`
    const nickname = typeof body.nickname === 'string' && body.nickname ? body.nickname : userId
    const timestamp = typeof body.timestamp === 'number' ? body.timestamp : frame.ts
    try {
      const session = this.bot.session({
        type: 'message',
        channel: { id: channelId, type: 0 },
        user: { id: userId, name: nickname },
        message: { id: frame.id, content: plain, elements: [h.text(plain)] },
        id: frame.id,
        content: plain,
        timestamp,
      })
      this.bot.dispatch(session)
      this.logger.debug('已派发消息 %s（%s）', frame.id, plain)
    } catch (error) {
      this.logger.warn('dispatch 消息失败：%s', error?.stack ?? error)
      this.sendError(state, 'dispatch_error', error?.message ?? String(error))
    }
  }


  // ---- command 帧（T2 reload / T3 install）----

  /**
   * command 帧：v1 认 reload 与 install（enable / disable 是独立帧，见 §14）。无论成败都回 result（replyTo = 收到的 command 帧 id），
   * 连接保持；只有重载适配器自身且 force=true 时才会自断连接。
   * install 与 reload 共用一把锁：同一时间只跑一个命令，其余回 busy。
   */
  onCommandFrame(state, frame, body) {
    const replyTo = frame.id
    const cmd = typeof body.cmd === 'string' ? body.cmd.trim() : ''
    const args = isPlainObject(body.args) ? body.args : {}
    if (cmd !== 'reload' && cmd !== 'install') {
      return this.sendResult(state, replyTo, {
        ok: false,
        detail: `unsupported command: ${cmd || '(empty)'}`,
        code: 'unsupported_command',
      })
    }
    if (this.commandBusy) {
      return this.sendResult(state, replyTo, {
        ok: false,
        detail: 'busy: another command is already running',
        code: cmd === 'install' ? 'install_failed' : 'reload_failed',
      })
    }
    this.commandBusy = true
    Promise.resolve()
      .then(() => (cmd === 'install' ? this.runInstall(args) : this.reloadPlugins(args)))
      .then((result) => this.sendResult(state, replyTo, result))
      .catch((error) => {
        this.logger.warn('%s 失败：%s', cmd, error?.stack ?? error)
        this.sendResult(state, replyTo, {
          ok: false,
          detail: error?.message ? String(error.message) : String(error),
          code: error?.code || (cmd === 'install' ? 'install_failed' : 'reload_failed'),
          ...(Array.isArray(error?.entries) ? { entries: error.entries } : {}),
          ...(cmd === 'install' ? { output: '' } : {}),
        })
      })
      .finally(() => {
        this.commandBusy = false
      })
  }

  // ---- enable / disable 帧（T4）----

  /**
   * enable / disable 独立帧：与 reload / install 共用一把锁，永远回 result（replyTo = 帧 id），
   * 连接保持。两者都要求已完成 hello（token 鉴权）。
   */
  onManageFrame(state, frame, body, cmd) {
    const replyTo = frame.id
    const args = isPlainObject(body.args) ? body.args : {}
    if (this.commandBusy) {
      return this.sendResult(state, replyTo, {
        ok: false,
        detail: 'busy: another command is already running',
        code: `${cmd}_failed`,
      })
    }
    this.commandBusy = true
    Promise.resolve()
      .then(() => (cmd === 'enable' ? this.runEnable(args) : this.runDisable(args)))
      .then((result) => this.sendResult(state, replyTo, result))
      .catch((error) => {
        this.logger.warn('%s 失败：%s', cmd, error?.stack ?? error)
        this.sendResult(state, replyTo, {
          ok: false,
          detail: error?.message ? String(error.message) : String(error),
          code: error?.code || `${cmd}_failed`,
          ...(Array.isArray(error?.entries) ? { entries: error.entries } : {}),
        })
      })
      .finally(() => {
        this.commandBusy = false
      })
  }

  /**
   * 把「源码/构建文件路径」换算成 loader 条目：绝对路径或（应用根相对的）相对路径 →
   * 最近的含 package.json 的目录 → 反推相对 key / 包名，用来匹配现有配置条目。
   * 绝对路径 key 不能直接进 koishi.yml（loader 按 ':' 切名字，会拿 "D" 去解析），
   * 所以这里一律产相对路径形式。
   * @param {string} input
   * @param {string} prefix 错误码前缀（reload / enable）
   */
  resolveLocalPath(input, prefix = 'reload') {
    const loader = this.getLoader()
    if (!loader) {
      throw reloadFailure('loader_unavailable', 'ctx.loader 不可用：当前实例不是由 loader 启动的')
    }
    const baseDir = safeBaseDir(this.ctx) || loader.baseDir || this.getInstallDir()
    if (!baseDir) {
      throw reloadFailure(`${prefix}_path_invalid`, '找不到应用根目录，无法换算成相对路径')
    }
    if (typeof input !== 'string' || !input.trim()) {
      throw reloadFailure(`${prefix}_path_invalid`, 'args.path 必须是非空字符串')
    }
    const raw = input.trim()
    const target = path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(baseDir, raw)
    let stats
    try {
      stats = fs.statSync(target)
    } catch {
      throw reloadFailure(`${prefix}_path_invalid`, `路径不存在：${target}`)
    }
    const start = stats.isDirectory() ? target : path.dirname(target)
    const info = packageDirInfoOf(start)
    if (!info.dir) {
      throw reloadFailure(`${prefix}_path_invalid`, `路径及其上级都没有 package.json：${target}`)
    }
    const key = relativeKeyOf(baseDir, info.dir)
    const forms = new Set(
      [key, key.replace(/^\.\//, ''), info.name, normalPath(info.dir)].filter((value) => !!value),
    )
    return { loader, baseDir: path.resolve(baseDir), dir: info.dir, name: info.name || null, key, forms, target }
  }

  /** 落盘内存里的 loader 配置；路径形式的 key 额外加引号，避免 YAML 歧义。 */
  async persistConfig(loader, pathKeys = []) {
    if (typeof loader?.writeConfig !== 'function') {
      this.logger.warn('loader 没有 writeConfig()，配置只改了内存，未落盘')
      return false
    }
    try {
      await loader.writeConfig(true)
      quotePathKeys(loader, pathKeys)
      return true
    } catch (error) {
      this.logger.warn('写回配置失败：%s', error?.stack ?? error)
      return false
    }
  }

  /**
   * 运行期把本地插件挂进配置并 apply：挂到 dsh-dev group 下（与 koishi.yml 现有结构对齐），
   * 没有这个 group 才挂根。不改用户已有条目，失败回滚。
   * @param {{ path?: string, config?: object }} args
   */
  async runEnable(args = {}) {
    const startedAt = Date.now()
    const info = this.resolveLocalPath(args.path, 'enable')
    const loader = info.loader
    if (detectLoaderApi(loader) !== 'koishi') {
      throw reloadFailure('loader_unavailable', 'enable / disable 只支持 @koishijs/loader（Koishi 4 默认实现）')
    }
    const config = args.config === undefined ? {} : args.config
    if (!isPlainObject(config)) {
      throw reloadFailure('enable_config_invalid', 'args.config 必须是对象')
    }
    // 入口按 package.json 的 exports["."] / main 解析，再退 index.js；自己拼绝对路径，
    // 不走 require 解目录（点开头目录在 Node 目录解析里会踩 main 校验失败）。
    const entry = resolvePluginEntry(info.dir)
    if (!entry.file) {
      throw reloadFailure(
        'enable_path_invalid',
        `解析不到插件入口（${info.key}）：试过 ${entry.attempts.join(', ') || '(没有 exports/main/index)'}`,
      )
    }
    const file = entry.file
    const keyBase = entry.needsFileKey && entry.rel ? info.key.replace(/\/+$/, '') + '/' + entry.rel : info.key
    const entries = this.listKoishiEntries(loader)
    const existing = entries.find((entry) => matchesLocalPath(entry, info))
    if (existing) {
      throw reloadFailure('enable_exists', `插件已挂载：${existing.id}；改配置请用 reload`)
    }

    const group = entries.find((entry) => entry.group && (entry.name === 'dsh-dev' || entry.id === 'group:dsh-dev'))
    let parent
    if (group) {
      if (!group.fork || !group.fork.ctx) {
        throw reloadFailure('enable_group_unavailable', `group ${group.id} 没有活动 fork，无法挂载`)
      }
      parent = group.fork.ctx
    } else {
      parent = loader.entry
    }
    const targetConfig = parent?.scope?.config
    if (!targetConfig || typeof targetConfig !== 'object') {
      throw reloadFailure('enable_failed', '拿不到目标 scope 的配置对象')
    }

    let key = `${keyBase}:${randomUUID().slice(0, 6)}`
    while (key in targetConfig) key = `${keyBase}:${randomUUID().slice(0, 6)}`
    targetConfig[key] = config
    let fork = null
    try {
      fork = await loader.reload(parent, key, config)
      await new Promise((resolve) => setImmediate(resolve))
      if (!fork || !fork.runtime || !fork.runtime.plugin) {
        throw new Error('loader 没有创建 fork')
      }
      // 不可复用插件的 apply 跑在 runtime 上（ensure 异步），错误记在 runtime.error；
      // 可复用插件才记在 fork.error。
      const failure = fork.runtime.error ?? fork.error ?? (fork.runtime.hasError ? new Error('apply 失败') : null)
      if (failure) throw failure
    } catch (error) {
      try {
        // dispose 会同步触发 loader 的 internal/fork 监听，把 config[key] 改名成 ~key，
        // 所以回滚要两个都删，否则会留下一行停用备份。
        fork?.dispose?.()
      } catch {}
      delete targetConfig[key]
      delete targetConfig['~' + key]
      await this.persistConfig(loader, [key])
      throw reloadFailure('enable_failed', `挂载 ${key} 失败：${error?.message ?? error}`)
    }
    const persisted = await this.persistConfig(loader, [key])
    const ms = Date.now() - startedAt
    this.logger.info('已启用本地插件 %s（%s，入口 %s）', key, info.dir, file)
    return {
      ok: true,
      detail: `enabled ${key} in ${ms}ms${persisted ? '' : '（配置未落盘）'}`,
      entries: [key],
      key,
      file,
    }
  }

  /**
   * 运行期摘掉本地插件：unload + 从配置里删除 key（含 loader 写的 ~key 备份）。
   * @koishijs/* 核心与适配器自身不 unload。
   * @param {{ name?: string, target?: string }} args
   */
  async runDisable(args = {}) {
    const startedAt = Date.now()
    const loader = this.getLoader()
    if (!loader) {
      throw reloadFailure('loader_unavailable', 'ctx.loader 不可用：当前实例不是由 loader 启动的')
    }
    if (detectLoaderApi(loader) !== 'koishi') {
      throw reloadFailure('loader_unavailable', 'enable / disable 只支持 @koishijs/loader（Koishi 4 默认实现）')
    }
    const name = typeof args.name === 'string' && args.name.trim()
      ? args.name.trim()
      : (typeof args.target === 'string' ? args.target.trim() : '')
    if (!name) throw reloadFailure('disable_target_not_found', 'args.name 必须是非空字符串')

    // 短名两种写法都接受：目录 basename 原样、去前导点、补前导点，以及目录 package.json 的 name。
    const wanted = new Set([name, name.startsWith('.') ? name.slice(1) : '.' + name])
    const entries = this.listKoishiEntries(loader)
    const matches = entries.filter((entry) => {
      const values = [entry.id, entry.key, entry.name, entry.requested, entry.packageName, entry.file, entry.dir]
      let dir = entry.dir || (typeof entry.file === 'string' && entry.file ? path.dirname(entry.file) : null)
      if (!dir && typeof entry.name === 'string' && entry.name.startsWith('.')) {
        // describe 没解析出文件时，用配置里的相对短名直接还原目录。
        try {
          const fromKey = path.resolve(loader.baseDir || '', entry.name)
          if (fs.statSync(fromKey).isDirectory()) dir = fromKey
        } catch {}
      }
      if (dir) {
        const base = path.basename(dir)
        values.push(base, base.startsWith('.') ? base.slice(1) : '.' + base)
        const pkgName = packageNameIn(dir)
        if (pkgName) values.push(pkgName)
      }
      return values.some((value) => typeof value === 'string' && wanted.has(value))
    })
    if (!matches.length) throw reloadFailure('disable_target_not_found', `没有匹配 "${name}" 的 loader 条目`)
    if (matches.length > 1) {
      throw reloadFailure('disable_target_ambiguous', `"${name}" 命中多个条目：${matches.map((entry) => entry.id).join(', ')}`)
    }
    const entry = matches[0]
    if (entry.group) throw reloadFailure('disable_group_refused', `"${entry.id}" 是 group 条目`)
    if (this.isSelfEntry(entry)) throw reloadFailure('disable_self_refused', '拒绝 disable 适配器自身（会断开当前连接）')
    if (typeof entry.packageName === 'string' && entry.packageName.startsWith('@koishijs/')) {
      throw reloadFailure('disable_core_refused', `${entry.packageName} 是核心插件，不 unload`)
    }

    const config = entry.parent?.scope?.config
    try {
      loader.unload(entry.parent, entry.key)
    } catch (error) {
      throw reloadFailure('disable_failed', `unload ${entry.key} 失败：${error?.message ?? error}`)
    }
    if (config) {
      delete config[entry.key]
      delete config['~' + entry.key]
    }
    const persisted = await this.persistConfig(loader)
    const record = entry.parent?.scope?.[K_RECORD]
    if (record && record[entry.key]) {
      throw reloadFailure('disable_failed', `${entry.key} 已从配置删除，但 fork 仍在 record 里`)
    }
    const ms = Date.now() - startedAt
    this.logger.info('已停用本地插件 %s（%s）', entry.id, entry.dir ?? entry.file ?? '')
    return {
      ok: true,
      detail: `disabled ${entry.key} in ${ms}ms${persisted ? '' : '（配置未落盘）'}`,
      entries: [entry.key],
      key: entry.key,
    }
  }

  // ---- install（T3）----

  /**
   * 在 Koishi 应用根执行 yarn add。不重启进程、不动配置；失败一律回 result（连接保持）。
   * 安全默认：allowInstall=false 直接拒绝；开启后只放行白名单前缀的包名。
   * @returns {Promise<object>} result.data 的载荷（不含 replyTo）
   */
  async runInstall(args = {}) {
    const startedAt = Date.now()
    if (this.config.allowInstall !== true) {
      return {
        ok: false,
        code: 'install_disabled',
        detail: 'install 已禁用：请在 Koishi 配置里显式打开 allowInstall（默认 false）',
        output: '',
      }
    }

    const packages = normalizeInstallPackages(args.packages)
    if (!packages.ok) {
      return { ok: false, code: 'install_not_allowed', detail: packages.detail, output: '' }
    }
    const prefixes = normalizePrefixes(this.config.installAllowlistPrefixes)
    for (const spec of packages.items) {
      if (!isAllowedInstallSpec(spec, prefixes)) {
        return {
          ok: false,
          code: 'install_not_allowed',
          detail: `"${spec}" 不在安装白名单内（允许的前缀：${prefixes.join(', ')}）`,
          output: '',
        }
      }
    }

    const dir = this.getInstallDir()
    if (!dir) {
      return {
        ok: false,
        code: 'install_failed',
        detail: `找不到含 package.json 的 Koishi 应用根（ctx.baseDir=${safeBaseDir(this.ctx)}, cwd=${process.cwd()}）`,
        output: '',
      }
    }

    this.logger.info('开始安装 %s（目录 %s）', packages.items.join(' '), dir)
    const run = await this.yarnAdd(dir, packages.items)
    const output = tailBytes(run.output || '', 8192)
    const timeoutMs = this.installTimeoutMs()

    if (run.timedOut) {
      this.logger.warn('yarn add 超时（%dms），已终止', timeoutMs)
      return {
        ok: false,
        code: 'install_timeout',
        detail: `yarn add 超过 ${timeoutMs}ms 被终止`,
        output,
      }
    }
    if (run.unavailable) {
      return { ok: false, code: 'install_failed', detail: run.unavailable, output }
    }
    if (run.code !== 0) {
      return {
        ok: false,
        code: 'install_failed',
        detail: `yarn add 失败（exit ${run.code === null ? 'unknown' : run.code}）`,
        output,
      }
    }

    const ms = Date.now() - startedAt
    const count = packages.items.length
    let detail = `installed ${count} package${count === 1 ? '' : 's'} in ${ms}ms`
    const result = { ok: true, detail, installed: packages.items.slice(), output }

    // 默认安装成功后热重载（args.reload === false 时跳过）；重载失败不改变安装成功的事实。
    if (args.reload !== false) {
      try {
        const reloaded = await this.reloadPlugins({ all: true })
        detail += `; ${reloaded.detail}`
        result.reload = { ok: true, detail: reloaded.detail, entries: reloaded.entries }
        if (Array.isArray(reloaded.entries)) result.entries = reloaded.entries
      } catch (error) {
        const reason = error?.message ? String(error.message) : String(error)
        detail += `; reload failed: ${reason}`
        result.reload = {
          ok: false,
          code: error?.code || 'reload_failed',
          detail: reason,
          ...(Array.isArray(error?.entries) ? { entries: error.entries } : {}),
        }
        this.logger.warn('install 后 reload 失败：%s', error?.stack ?? error)
      }
    }
    result.detail = detail
    return result
  }

  /**
   * 长驻进程里，刚补装的包首次解析仍会被判 MODULE_NOT_FOUND。只清 Module._pathCache /
   * _statCache 不够：Node 的 CJS loader 把 package.json 的读取结果（含"不存在"）缓存在
   * native 层（internal/modules/package_json_reader），只按路径字符串命中，mtime 变了也不
   * 失效——启动时探过"缺依赖"的包补装后永远解析不到。给 Module._resolveFilename 挂一层
   * "只在失败后兜底"的补丁：裸包名解析失败时，临时把 Module._readPackage 换成"缓存说没有
   * 就重读磁盘"的版本，用同一个 parent 重跑原始解析——Node 自己会把结果连同正确的 lookup
   * 路径写回 _pathCache，之后的 require 直接命中。成功路径零开销。
   */
  patchResolver() {
    if (this.originalResolve) return
    const original = Module._resolveFilename
    const adapter = this
    const wrapped = function (request, parent, isMain, options) {
      try {
        return original.call(this, request, parent, isMain, options)
      } catch (error) {
        if (error?.code !== 'MODULE_NOT_FOUND') throw error
        if (typeof request !== 'string' || request.startsWith('.') || path.isAbsolute(request)) throw error
        const dir = adapter.getInstallDir()
        if (!dir) throw error
        adapter.logger.debug('解析 %s 失败，按应用根重试一次', request)
        try {
          Module._statCache?.clear?.()
          Module._pathCache = Object.create(null)
        } catch {}
        // 负缓存只按路径命中；命中"不存在"时直接重读磁盘，让本次解析看见刚补装的包。
        // 旧版 Node 没有 Module._readPackage（< 22），退回 createRequire 再解析一次。
        const refreshPackageJson = typeof Module._readPackage === 'function'
        const originalRead = Module._readPackage
        if (refreshPackageJson) {
          Module._readPackage = function (requestPath) {
            const cached = originalRead(requestPath)
            if (cached.exists !== false) return cached
            const pkgPath = path.join(requestPath, 'package.json')
            let json
            try {
              json = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
            } catch {
              return cached
            }
            return { ...json, exists: true, pjsonPath: pkgPath }
          }
        }
        // 重跑内部还会走这个补丁，不摘掉会无限递归。
        Module._resolveFilename = original
        try {
          if (!refreshPackageJson) return createRequire(path.join(dir, 'package.json')).resolve(request)
          return original.call(this, request, parent, isMain, options)
        } catch (retryError) {
          adapter.logger.debug('解析 %s 重试仍失败：%s', request, retryError?.code ?? retryError)
          throw error
        } finally {
          if (refreshPackageJson) Module._readPackage = originalRead
          if (Module._resolveFilename === original) Module._resolveFilename = wrapped
        }
      }
    }
    this.wrappedResolve = wrapped
    Module._resolveFilename = wrapped
    this.originalResolve = original
  }

  unpatchResolver() {
    if (!this.originalResolve) return
    if (Module._resolveFilename === this.wrappedResolve) Module._resolveFilename = this.originalResolve
    this.originalResolve = null
    this.wrappedResolve = null
  }

  /** 应用根：优先 ctx.baseDir，其次 cwd；两者都必须真有 package.json。 */
  getInstallDir() {
    const candidates = []
    const baseDir = safeBaseDir(this.ctx)
    if (baseDir) candidates.push(baseDir)
    candidates.push(process.cwd())
    for (const dir of candidates) {
      try {
        if (fs.statSync(path.join(dir, 'package.json')).isFile()) return dir
      } catch {
        // 试下一个
      }
    }
    return null
  }

  installTimeoutMs() {
    const value = Number(this.config.installTimeoutMs)
    return Number.isFinite(value) && value > 0 ? Math.floor(value) : 170_000
  }

  /**
   * 异步跑 yarn add，不阻塞事件循环；超时终止整棵子进程树。
   * @returns {Promise<{ code: number|null, timedOut: boolean, output: string, unavailable?: string }>}
   */
  yarnAdd(dir, packages) {
    return new Promise((resolve) => {
      const command = resolveYarnCommand()
      if (command.error) {
        resolve({ code: null, timedOut: false, output: '', unavailable: command.error })
        return
      }
      const timeoutMs = this.installTimeoutMs()
      let timedOut = false
      let child
      try {
        child = execFile(
          command.file,
          [...command.prefixArgs, 'add', ...packages],
          {
            cwd: dir,
            windowsHide: true,
            maxBuffer: 4 * 1024 * 1024,
            env: process.env,
          },
          (error, stdout, stderr) => {
            clearTimeout(timer)
            if (this.installChild === child) this.installChild = null
            const chunks = []
            if (stdout) chunks.push(stdout)
            if (stderr) chunks.push(stderr)
            if (error && !stdout && !stderr) chunks.push(error.message)
            const code = typeof error?.code === 'number' ? error.code : error ? null : 0
            resolve({ code, timedOut, output: chunks.join('') })
          },
        )
      } catch (error) {
        resolve({ code: null, timedOut: false, output: '', unavailable: error?.message ?? String(error) })
        return
      }
      this.installChild = child
      const timer = setTimeout(() => {
        timedOut = true
        killProcessTree(child)
      }, timeoutMs)
      timer.unref?.()
    })
  }

  /**
   * 执行 reload。绝不重启进程、不调 loader.exit()。
   * - args.path：源码/构建路径 → 换算成 loader 条目（§14），优先于 args.target；
   * - args.config：把新配置写回该条目的内存配置并落盘，再重载（改配置热生效）。
   * 除此之外不改配置结构；重载过程中的临时 key 变更仍在同一 tick 还原。
   * @param {{ target?: string, path?: string, config?: object, force?: boolean, all?: boolean }} args
   */
  async reloadPlugins(args = {}) {
    const startedAt = Date.now()
    const loader = this.getLoader()
    if (!loader) {
      throw reloadFailure('loader_unavailable', 'ctx.loader 不可用：当前实例不是由 loader 启动的，无法热重载')
    }
    const api = detectLoaderApi(loader)
    if (!api) {
      throw reloadFailure('loader_unavailable', '无法识别的 ctx.loader 实现（既不是 @koishijs/loader 也不是 @cordisjs/loader）')
    }
    const force = args.force === true
    const target = typeof args.target === 'string' ? args.target.trim() : ''
    const pathArg = typeof args.path === 'string' && args.path.trim() ? args.path.trim() : ''
    let configArg
    if (args.config !== undefined) {
      if (!isPlainObject(args.config)) {
        throw reloadFailure('reload_config_invalid', 'args.config 必须是对象')
      }
      configArg = args.config
    }
    const entries = api === 'cordis' ? this.listCordisEntries(loader) : this.listKoishiEntries(loader)
    const local = pathArg ? this.resolveLocalPath(pathArg, 'reload') : null

    let selected
    if (local) {
      const matches = entries.filter((entry) => matchesLocalPath(entry, local))
      if (!matches.length) {
        throw reloadFailure('reload_target_not_found', `路径 ${local.key} 没有匹配的 loader 条目`)
      }
      if (matches.length > 1) {
        throw reloadFailure(
          'reload_path_ambiguous',
          `路径 ${local.key} 命中多个条目：${matches.map((entry) => entry.id).join(', ')}`,
        )
      }
      selected = matches
      if (selected.some((entry) => entry.group)) {
        throw reloadFailure('reload_failed', `${selected[0].id} 是 group 条目，不是可单独热重载的插件`)
      }
      if (selected.some((entry) => this.isSelfEntry(entry)) && !force) {
        throw reloadFailure(
          'reload_self_refused',
          '拒绝重载适配器自身（会断掉当前 DSH 连接）；确需重载请传 args.force = true',
        )
      }
    } else if (target) {
      const matches = entries.filter((entry) => this.matchesTarget(entry, target))
      if (!matches.length) {
        throw reloadFailure('reload_target_not_found', `没有匹配 "${target}" 的 loader 条目`)
      }
      selected = matches.filter((entry) => !entry.group)
      if (!selected.length) {
        throw reloadFailure('reload_failed', `"${target}" 是 group 条目，不是可单独热重载的插件`)
      }
      if (selected.some((entry) => this.isSelfEntry(entry)) && !force) {
        throw reloadFailure(
          'reload_self_refused',
          '拒绝重载适配器自身（会断掉当前 DSH 连接）；确需重载请传 args.force = true',
        )
      }
    } else if (args.all === true) {
      // install 补依赖后的自动重载：缺依赖的一方可能是第三方，也可能是本地目录插件
      // （包名不匹配 koishi-plugin-*，甚至没有 packageName），两者都要覆盖，否则装完等于没装。
      // 核心 @koishijs/* 仍跳过——dispose 它们会拆掉正在使用的服务，甚至断掉这条 WS。
      selected = entries.filter((entry) => {
        if (entry.group || this.isSelfEntry(entry)) return false
        if (!entry.packageName) return true
        if (entry.packageName.startsWith('@koishijs/')) return false
        return true
      })
    } else {
      // 默认只重载第三方插件：核心插件（@koishijs/plugin-*，如 server/http/bot）被 dispose
      // 会拆掉正在使用的服务，甚至断掉这条 WS；group 条目会连带 dispose 全部子插件。
      selected = entries.filter(
        (entry) => !entry.group && entry.packageName && RELOADABLE_DEFAULT.test(entry.packageName),
      )
      selected = selected.filter((entry) => !this.isSelfEntry(entry))
    }

    const reloaded = []
    const failed = []
    for (const entry of selected) {
      if (this.stopped) break
      try {
        // 写内存配置（不是只改文件）：loader.reload 用的是 scope.config 里的对象，
        // 且 dispose 时的 internal/fork 监听会用旧内存配置写盘，只改磁盘会被覆盖。
        if (configArg) {
          const scopeConfig = entry.parent?.scope?.config
          if (scopeConfig && entry.key in scopeConfig) scopeConfig[entry.key] = configArg
        }
        if (api === 'cordis') await this.reloadCordisEntry(loader, entry)
        else await this.reloadKoishiEntry(loader, entry)
        reloaded.push(entry.id)
      } catch (error) {
        this.logger.warn('重载条目 %s 失败：%s', entry.id, error?.stack ?? error)
        failed.push(`${entry.id}: ${error?.message ?? error}`)
      }
    }
    if (configArg && reloaded.length) {
      await this.persistConfig(loader, reloaded.filter((id) => id.includes('/') || id.includes('.')))
    }
    const ms = Date.now() - startedAt

    if (failed.length && !reloaded.length) {
      throw reloadFailure('reload_failed', `reload 失败：${failed.join('; ')}`)
    }
    if (failed.length) {
      throw reloadFailure(
        'reload_failed',
        `reloaded ${reloaded.length} entries in ${ms}ms；失败：${failed.join('; ')}`,
        reloaded,
      )
    }
    return {
      ok: true,
      detail: `reloaded ${reloaded.length} entries in ${ms}ms${configArg ? '; config updated' : ''}`,
      entries: reloaded,
      ...(configArg ? { config: true } : {}),
      ...(local ? { path: local.key } : {}),
    }
  }

  sendResult(state, replyTo, payload) {
    return this.send(state, 'result', { replyTo, ...payload })
  }

  /** 取 ctx.loader；不同版本挂载点略有差异，按顺序尝试。 */
  getLoader() {
    const ctx = this.ctx
    const candidates = []
    try {
      candidates.push(ctx?.loader)
    } catch {}
    try {
      if (typeof ctx?.get === 'function') candidates.push(ctx.get('loader'))
    } catch {}
    try {
      if (ctx?.root && ctx.root !== ctx) candidates.push(ctx.root.loader)
    } catch {}
    for (const candidate of candidates) {
      if (candidate) return candidate
    }
    return null
  }

  // ---- 老 loader：@koishijs/loader 4.6.x（Koishi 4.18.11 实际使用的实现）----

  listKoishiEntries(loader) {
    const entries = []
    const seenContexts = new Set()
    const walk = (ctx) => {
      if (!ctx || seenContexts.has(ctx)) return
      seenContexts.add(ctx)
      let record
      try {
        record = ctx.scope && ctx.scope[K_RECORD]
      } catch {
        return
      }
      if (!record || typeof record !== 'object') return
      for (const key of Object.keys(record)) {
        const fork = record[key]
        if (!fork || typeof fork !== 'object') continue
        const plugin = fork.runtime && fork.runtime.plugin
        const entry = {
          api: 'koishi',
          id: key,
          key,
          name: key.split(':', 1)[0],
          fork,
          parent: ctx,
          plugin,
          group: !!plugin && plugin.name === 'group',
        }
        Object.assign(entry, this.describeKoishiEntry(loader, entry))
        entries.push(entry)
        // 显式 group 的子插件记在 group fork 自己的 ctx.scope 里
        if (entry.group && fork.ctx) walk(fork.ctx)
      }
      // 配置里有、record 里没有的 key：插件 import/apply 失败时 loader 会整条丢掉记录，
      // 这类条目既无法按名字匹配也无法 dispose，只能走"按 key 重新 import"的下补路径。
      const config = ctx.scope && ctx.scope.config
      if (!config || typeof config !== 'object') return
      for (const key of Object.keys(config)) {
        if (key in record || key.startsWith('~')) continue
        const name = key.split(':', 1)[0]
        const entry = { api: 'koishi', id: key, key, name, fork: null, parent: ctx, plugin: null, group: name === 'group', missing: true }
        Object.assign(entry, this.describeKoishiEntry(loader, entry))
        entries.push(entry)
      }
    }
    walk(loader.entry)
    return entries
  }

  describeKoishiEntry(loader, entry) {
    let requested = entry.name
    try {
      const resolved = typeof loader.app?.registry?.resolve === 'function'
        ? loader.app.registry.resolve(entry.plugin)
        : entry.plugin
      const stored = loader.store && typeof loader.store.get === 'function' ? loader.store.get(resolved) : null
      if (typeof stored === 'string' && stored) requested = stored
    } catch {
      // 保留配置里的短名
    }
    let file = null
    try {
      file = loader.cache?.[requested] ?? null
    } catch {}
    if (!file) file = resolveSpecifier(requested, loader.baseDir)
    const info = packageInfoOf(file)
    return {
      requested,
      packageName: info.name || requested,
      file: file || null,
      dir: info.dir || null,
    }
  }

  async reloadKoishiEntry(loader, entry) {
    const parent = entry.parent
    const key = entry.key
    const config = parent?.scope?.config
    if (!config || !(key in config)) {
      throw new Error(`entry ${key} 不在 loader 配置里，无法安全热重载`)
    }
    const source = config[key]
    const fork = entry.fork
    if (entry.missing) this.primeLoaderCache(loader, entry)
    const purged = this.purgeModuleCache(entry)
    // 失败条目没有 fork 可 dispose：清掉缓存后直接让 loader 重新 import 即可。
    if (fork && typeof fork.dispose === 'function') fork.dispose()
    // 老 loader 的 internal/fork 监听会把 config key 改名成 "~key"（等于禁用）并延迟写盘；
    // 同一 tick 内还原，重载后配置文件内容保持不变。
    delete config['~' + key]
    config[key] = source
    await loader.reload(parent, key, source)
    const record = parent?.scope?.[K_RECORD]
    const recreated = record && record[key]
    if (!recreated || !recreated.runtime || !recreated.runtime.plugin) {
      // 带 $if 且条件为假的条目，loader 会直接跳过而不建 fork——那也算按预期处理了。
      if (source && typeof source === 'object' && '$if' in source) {
        this.logger.debug('%s 的 $if 为假，loader 跳过', key)
        return null
      }
      throw new Error(`entry ${key} 重载后没有重新应用`)
    }
    entry.fork = recreated
    entry.purged = purged
    this.logger.debug('已热重载 %s（清除 %d 个模块缓存）', key, purged)
    return recreated
  }

  // ---- 新 loader：@cordisjs/loader 0.13.x（Loaders 风格，Entry.stop/start）----

  listCordisEntries(loader) {
    const entries = []
    let iterator
    try {
      iterator = loader.entries()
    } catch {
      return entries
    }
    const baseDir = loader.ctx?.baseDir || loader.baseDir
    for (const item of iterator) {
      if (!item || !item.options) continue
      const name = typeof item.options.name === 'string' ? item.options.name : ''
      const file = resolveSpecifier(name, baseDir)
      const info = packageInfoOf(file)
      entries.push({
        api: 'cordis',
        id: item.id,
        key: item.id,
        name,
        requested: name,
        packageName: info.name || specifierPackageName(name),
        file: file || null,
        dir: info.dir || null,
        entry: item,
        plugin: item.fork?.runtime?.plugin,
        group: !!item.options.group,
      })
    }
    return entries
  }

  async reloadCordisEntry(loader, entry) {
    const item = entry.entry
    if (!item || typeof item.stop !== 'function' || typeof item.start !== 'function') {
      throw new Error(`entry ${entry.id} 缺少 stop()/start()，无法热重载`)
    }
    const purged = this.purgeModuleCache(entry)
    // cordis 的 Entry.refresh()/update() 都只重新应用已有 fork，不会重新 import；
    // 只有 stop() 丢掉 fork、start() 再次 tree.import 才可能读到新代码。
    await item.stop()
    await item.start()
    if (!item.fork || !item.fork.runtime || !item.fork.runtime.plugin) {
      throw new Error(`entry ${entry.id} 重载后没有重新应用`)
    }
    entry.fork = item.fork
    entry.purged = purged
    return item
  }

  // ---- 通用 ----

  isSelfEntry(entry) {
    if (entry.plugin && entry.plugin === module.exports) return true
    if (entry.packageName === SELF_PACKAGE) return true
    if (entry.requested === SELF_PACKAGE) return true
    return false
  }

  matchesTarget(entry, target) {
    const values = [entry.id, entry.key, entry.name, entry.requested, entry.packageName, entry.file]
    for (const value of values) {
      if (typeof value === 'string' && value === target) return true
    }
    return false
  }

  /** 清掉这个包目录下所有 require 缓存（Node 的模块缓存不会因 reload 自动失效）。 */
  /**
   * 失败条目要重新 import 时，加载器的规格名缓存（loader.cache）里没有它，
   * 长驻进程里首次解析仍会 ENOENT。用应用根自己的 createRequire 解析出绝对路径，
   * 写回 loader 的 name -> file 映射，让重新 import 走已有的解析结果。
   */
  primeLoaderCache(loader, entry) {
    try {
      const dir = this.getInstallDir()
      if (!dir) return
      const req = createRequire(path.join(dir, 'package.json'))
      const file = req.resolve(entry.requested)
      if (loader.cache && typeof loader.cache === 'object') loader.cache[entry.requested] = file
      if (!entry.file) entry.file = file
      if (!entry.dir) entry.dir = path.dirname(file)
    } catch (error) {
      this.logger.debug('预解析 %s 失败：%s', entry.requested, error?.message ?? error)
    }
  }
  purgeModuleCache(entry) {
    // 仅删 require.cache 不够：Node 还会缓存解析结果（Module._pathCache），
    // 刚补装的包在长驻进程里仍可能被判 ENOENT。整表清空代价可忽略。
    try {
      Module._pathCache = Object.create(null)
      Module._statCache?.clear?.()
    } catch {}
    const dirs = []
    if (entry.dir) dirs.push(entry.dir)
    if (entry.file) dirs.push(entry.file)
    if (!dirs.length) return 0
    let removed = 0
    for (const id of Object.keys(require.cache)) {
      for (const dir of dirs) {
        if (id === dir || id.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep)) {
          delete require.cache[id]
          removed++
          break
        }
      }
    }
    return removed
  }

  /** 出站 message（Koishi → DSH）：只推给已就绪连接，没有连接时抛错。 */
  pushMessage(channelId, content, referrer, options) {
    const ready = [...this.states].filter((state) => state.ready)
    if (this.stopped || !ready.length) {
      throw new Error('adapter-dsh: 没有已连接的 DSH 客户端，消息未发送')
    }
    const plain = stringifyContent(content)
    const elements = flattenElements(content, () => {
      this.logger.warn('出站消息包含图片元素，v1 只支持 text，已忽略')
    })
    const messageId = `dsh-${++this.messageSeq}`
    const data = {
      channelId: channelId || this.config.channelId,
      messageId,
      plain,
      content: elements,
      timestamp: Date.now(),
    }
    const delivered = ready.filter((state) => this.send(state, 'message', data))
    if (!delivered.length) throw new Error('adapter-dsh: 向 DSH 发送消息失败（连接已断开）')
    return [{ id: messageId, channel: { id: data.channelId }, content: plain, timestamp: data.timestamp }]
  }

  checkHeartbeat(state) {
    if (!state.ready || !this.states.has(state)) return
    const timeout = Math.max(50, this.config.heartbeatTimeoutMs)
    if (Date.now() - state.lastSeen > timeout) {
      this.drop(state, CLOSE.heartbeatTimeout, 'heartbeat timeout')
    }
  }

  onClose(state) {
    const tracked = this.states.has(state)
    const wasReady = state.ready
    if (tracked) this.states.delete(state)
    clearTimeout(state.handshakeTimer)
    state.handshakeTimer = null
    clearInterval(state.heartbeatTimer)
    state.heartbeatTimer = null
    if (wasReady) this.logger.info('DSH 已断开')
    if (tracked) this.syncStatus()
  }

  // ---- 帧收发 ----

  send(state, type, data) {
    return this.sendRaw(state.socket, type, data)
  }

  sendRaw(socket, type, data) {
    if (!socket || socket.readyState !== 1) return false
    try {
      socket.send(JSON.stringify({
        v: PROTOCOL_VERSION,
        id: randomUUID(),
        type,
        ts: Date.now(),
        data,
      }))
      return true
    } catch {
      return false
    }
  }

  sendError(state, code, message, fatal = false) {
    return this.send(state, 'error', { code, message, fatal })
  }

  /** 致命错误：先回 error 帧，再关连接。 */
  fail(state, code, message, closeCode) {
    this.sendError(state, code, message, true)
    this.drop(state, closeCode, code)
  }

  drop(state, closeCode, reason, sync = true) {
    if (!state) return
    const tracked = this.states.has(state)
    if (tracked) this.states.delete(state)
    clearTimeout(state.handshakeTimer)
    state.handshakeTimer = null
    clearInterval(state.heartbeatTimer)
    state.heartbeatTimer = null
    this.closeSocket(state.socket, closeCode, reason)
    if (tracked && sync) this.syncStatus()
  }

  closeSocket(socket, code, reason) {
    if (!socket) return
    try {
      if (socket.readyState === 0 || socket.readyState === 1) socket.close(code, reason)
    } catch {
      // 已经关掉了
    }
  }

  // ---- 日志转发 ----

  installLogTarget() {
    if (this.logTarget) return
    const LoggerClass = this.logger?.constructor
    const targets = LoggerClass?.targets
    if (!Array.isArray(targets)) {
      this.logger.warn('拿不到 reggol 的 Logger.targets，日志转发已禁用')
      return
    }
    const allowed = new Set(this.config.logLevels)
    const target = {
      // 让 reggol 不要先按全局 base 过滤掉 debug，级别由 allowed 自己判断。
      levels: { base: 3 },
      record: (record) => {
        if (!allowed.has(record.type)) return
        const payload = {
          level: record.type,
          name: record.name,
          content: record.content,
          ts: record.timestamp,
        }
        for (const state of this.states) {
          if (state.ready) this.send(state, 'log', payload)
        }
      },
    }
    targets.push(target)
    this.logTarget = target
  }

  removeLogTarget() {
    const target = this.logTarget
    this.logTarget = null
    if (!target) return
    const targets = this.logger?.constructor?.targets
    if (!Array.isArray(targets)) return
    const index = targets.indexOf(target)
    if (index >= 0) targets.splice(index, 1)
  }

  // ---- 生命周期 ----

  /** 幂等：dispose、Bot.stop、热重载都会走到这里。 */
  stop() {
    if (this.stopped) return
    this.stopped = true
    this.unpatchResolver()
    const states = [...this.states]
    this.states.clear()
    for (const state of states) {
      clearTimeout(state.handshakeTimer)
      state.handshakeTimer = null
      clearInterval(state.heartbeatTimer)
      state.heartbeatTimer = null
      this.closeSocket(state.socket, CLOSE.goingAway, 'server disposing')
    }
    this.removeLogTarget()
    // 正在跑的 yarn 一并终止，避免 dispose 后还留一个安装进程。
    if (this.installChild) {
      killProcessTree(this.installChild)
      this.installChild = null
    }
    try {
      this.layer?.close()
    } catch {
      // layer 已经被 server 的 disposable 关掉了
    }
    this.layer = null
  }
}

// ---- reload 工具（T2）----

function reloadFailure(code, message, entries) {
  const error = new Error(message)
  error.code = code
  if (entries) error.entries = entries
  return error
}

/** 返回 'cordis' | 'koishi' | null，只做能力探测，不改 loader 状态。 */
function detectLoaderApi(loader) {
  if (!loader) return null
  if (typeof loader.entries === 'function' && typeof loader.resolve === 'function') return 'cordis'
  if (
    typeof loader.reload === 'function' &&
    typeof loader.unload === 'function' &&
    loader.entry
  ) {
    return 'koishi'
  }
  return null
}

/** 把包名/相对路径/file URL 解析成绝对文件名；解析不了返回 null。 */
function resolveSpecifier(spec, baseDir) {
  if (typeof spec !== 'string' || !spec) return null
  if (spec.startsWith('file:')) {
    try {
      return fileURLToPath(spec)
    } catch {
      return null
    }
  }
  if (path.isAbsolute(spec)) return spec
  try {
    const anchor = path.join(baseDir || process.cwd(), '__dsh-resolve__.js')
    return createRequire(anchor).resolve(spec)
  } catch {
    return null
  }
}

const packageInfoCache = new Map()

/** 从模块文件向上找最近的 package.json，返回 { name, dir }。 */
function packageInfoOf(file) {
  if (!file) return {}
  const cached = packageInfoCache.get(file)
  if (cached) return cached
  let dir = path.dirname(file)
  let info = {}
  for (let depth = 0; depth < 10; depth++) {
    const candidate = path.join(dir, 'package.json')
    try {
      if (fs.statSync(candidate).isFile()) {
        const pkg = JSON.parse(fs.readFileSync(candidate, 'utf8'))
        info = { name: typeof pkg.name === 'string' ? pkg.name : null, dir }
        break
      }
    } catch {
      // 没有或读不了，继续往上
    }
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  packageInfoCache.set(file, info)
  return info
}

/** 从目录向上找最近的 package.json，返回 { name, dir }；找不到返回 {}。 */
function packageDirInfoOf(start) {
  let dir = path.resolve(start)
  for (let depth = 0; depth < 10; depth++) {
    try {
      if (fs.statSync(path.join(dir, 'package.json')).isFile()) {
        let pkg = {}
        try {
          pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'))
        } catch {}
        return { name: typeof pkg.name === 'string' ? pkg.name : null, dir }
      }
    } catch {
      // 继续往上
    }
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return {}
}

/** 统一成正斜杠的绝对路径（不解析大小写）。 */
function normalPath(target) {
  return path.resolve(target).replace(/\\/g, '/')
}

/** 应用根相对的 key：'./plugins/x' 或 '../x'，一律正斜杠。 */
function relativeKeyOf(baseDir, dir) {
  const rel = path.relative(path.resolve(baseDir), path.resolve(dir)).replace(/\\/g, '/')
  if (!rel || rel === '.') return '.'
  return rel.startsWith('../') ? rel : './' + rel
}

function samePath(a, b) {
  try {
    return normalPath(a) === normalPath(b)
  } catch {
    return false
  }
}

/** entry 是否就是 info 指向的那个本地插件目录/文件（按路径、包名、相对 key 任一匹配）。 */
function matchesLocalPath(entry, info) {
  if (entry.dir && samePath(entry.dir, info.dir)) return true
  if (entry.file && samePath(entry.file, info.target)) return true
  if (info.name && entry.packageName === info.name) return true
  for (const value of [entry.name, entry.requested]) {
    if (typeof value === 'string' && value && info.forms.has(value)) return true
  }
  if (typeof entry.key === 'string') {
    const name = entry.key.split(':', 1)[0]
    if (info.forms.has(name)) return true
  }
  return false
}

/**
 * 解析插件入口文件：package.json 的 exports["."]（字符串，或 require/node/default/import 里的字符串）、
 * 字符串 main，再退 index.js / index.cjs / index.mjs；候选逐个 stat + require.resolve 绝对路径。
 * 只接受 .js/.cjs/.mjs。返回 { file, attempts }，找不到时 file 为 null（attempts 带全部候选用于报错）。
 */
function resolvePluginEntry(dir) {
  const attempts = []
  const tryFile = (rel) => {
    if (typeof rel !== 'string' || !rel) return null
    const abs = path.isAbsolute(rel) ? path.normalize(rel) : path.resolve(dir, rel)
    attempts.push(abs)
    try {
      if (!fs.statSync(abs).isFile()) return null
    } catch {
      return null
    }
    let resolved = abs
    try {
      resolved = createRequire(path.join(dir, 'package.json')).resolve(abs)
    } catch {
      // stat 已通过，拿不到解析结果就用原路径
    }
    return /\.(js|cjs|mjs)$/i.test(resolved) ? resolved : null
  }
  let pkg = {}
  try {
    pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'))
  } catch {}
  let fromExports = null
  const exp = pkg.exports
  if (typeof exp === 'string') fromExports = exp
  else if (exp && typeof exp === 'object') {
    const dot = exp['.'] ?? exp
    if (typeof dot === 'string') fromExports = dot
    else if (dot && typeof dot === 'object') {
      for (const key of ['require', 'node', 'default', 'import']) {
        if (typeof dot[key] === 'string') { fromExports = dot[key]; break }
      }
    }
  }
  const fromMain = typeof pkg.main === 'string' ? pkg.main : null
  const file = (fromExports && tryFile(fromExports)) || (fromMain && tryFile(fromMain))
    || tryFile('index.js') || tryFile('index.cjs') || tryFile('index.mjs')
  // loader 自己按目录 import，只认 main；只有 exports 没有 main 时它解不开，
  // 这种情况改用相对入口文件作 key，让 loader 直接 require 文件。
  const needsFileKey = !fromMain && !!fromExports && !!file
  const rel = file ? path.relative(dir, file).split(path.sep).join('/') : null
  return { file, attempts, needsFileKey, rel }
}

/** 读目录下 package.json 的 name；读不到返回 null。 */
function packageNameIn(dir) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'))
    return typeof pkg.name === 'string' && pkg.name ? pkg.name : null
  } catch {
    return null
  }
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** 把刚写进 YAML 的路径 key 补上单引号（js-yaml 默认不引，引上是等价的更明确写法）。 */
function quotePathKeys(loader, keys) {
  const file = loader?.filename
  if (!file || loader?.mime !== 'application/yaml' || !Array.isArray(keys) || !keys.length) return
  try {
    let text = fs.readFileSync(file, 'utf8')
    let changed = false
    for (const key of keys) {
      if (typeof key !== 'string' || !key) continue
      for (const form of [key, '~' + key]) {
        const re = new RegExp('^(\\s*)' + escapeRegExp(form) + ':', 'm')
        if (!re.test(text)) continue
        text = text.replace(re, (line, indent) => `${indent}'${form}':`)
        changed = true
      }
    }
    if (changed) fs.writeFileSync(file, text)
  } catch {
    // 引号只是写法优化，读不到文件不影响内存配置
  }
}

function specifierPackageName(spec) {
  if (typeof spec !== 'string' || !spec) return spec
  const [head, tail] = spec.split('/')
  if (head.startsWith('@') && tail) return `${head}/${tail}`
  return head.replace(/\?.*$/, '')
}

// ---- install 工具（T3）----

/** 包名前缀白名单：只保留非空字符串并去重。 */
function normalizePrefixes(prefixes) {
  const list = Array.isArray(prefixes) ? prefixes : []
  const output = []
  for (const item of list) {
    if (typeof item !== 'string') continue
    const value = item.trim()
    if (value && !output.includes(value)) output.push(value)
  }
  return output
}

/**
 * 校验 args.packages：必须是非空字符串数组，每项是合法的 npm 包名 + 可选版本/标签。
 * 语法收得很紧：不允许空白、引号、分号、路径分隔符等任何会进入 shell 的字符。
 */
function normalizeInstallPackages(input) {
  if (!Array.isArray(input) || !input.length) {
    return { ok: false, detail: 'packages 必须是非空字符串数组' }
  }
  const items = []
  for (const raw of input) {
    if (typeof raw !== 'string') return { ok: false, detail: 'packages 必须是非空字符串数组' }
    const spec = raw.trim()
    if (!spec) return { ok: false, detail: 'packages 里不能有空字符串' }
    if (spec.length > 214) return { ok: false, detail: `包名过长：${spec.slice(0, 40)}…` }
    if (!PACKAGE_SPEC_RE.test(spec)) {
      return { ok: false, detail: `不是合法的包名/版本：${JSON.stringify(spec)}` }
    }
    items.push(spec)
  }
  return { ok: true, items }
}

/** 包名（去掉 @version 部分）是否以任一白名单前缀开头。 */
function isAllowedInstallSpec(spec, prefixes) {
  const name = packageNameOfSpec(spec)
  if (!name) return false
  return prefixes.some((prefix) => name.startsWith(prefix))
}

/** "@scope/name@1.2.3" → "@scope/name"；"name@latest" → "name"。 */
function packageNameOfSpec(spec) {
  if (typeof spec !== 'string' || !spec) return ''
  const start = spec.startsWith('@') ? 1 : 0
  const at = spec.indexOf('@', start)
  return at > 0 ? spec.slice(0, at) : spec
}

/** 只允许 name / scoped name + 可选的纯文本版本、range 或 tag。 */
const PACKAGE_SPEC_RE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*(?:@[0-9A-Za-z.^~*+_-]+)?$/

function safeBaseDir(ctx) {
  try {
    if (typeof ctx?.baseDir === 'string' && ctx.baseDir) return ctx.baseDir
  } catch {
    // ctx 释放后可能取不到
  }
  return null
}

/** 取 UTF-8 字符串的尾部 maxBytes 字节（不会切断多字节字符）。 */
function tailBytes(text, maxBytes) {
  const value = typeof text === 'string' ? text : String(text ?? '')
  if (Buffer.byteLength(value) <= maxBytes) return value
  const buf = Buffer.from(value)
  const tail = buf.subarray(buf.length - maxBytes).toString('utf8')
  // 起点可能落在多字节字符中间，去掉开头的替换符。
  return tail.replace(/^\uFFFD+/, '')
}

/**
 * 找到可用的 yarn CLI。
 * Windows 上 .cmd 不能直接 execFile（Node ≥20.12 的 CVE-2024-27980 修复后 spawn .cmd 会
 * EINVAL），所以定位 yarn.cmd 背后的 yarn.js，再用 execFile(process.execPath, [yarn.js, ...])
 * 执行：仍然不经过 shell，包名也不拼进命令行字符串。
 */
function resolveYarnCommand() {
  if (process.platform !== 'win32') return { file: 'yarn', prefixArgs: [] }
  const dirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean)
  for (const dir of dirs) {
    for (const shimName of ['yarn.cmd', 'yarn']) {
      const shim = path.join(dir, shimName)
      if (!isFile(shim)) continue
      const script = findYarnScript(dir, shim)
      if (script) return { file: process.execPath, prefixArgs: [script] }
    }
  }
  return {
    error: '找不到可执行的 yarn（需要 PATH 上有 yarn.cmd 且能定位到它的 yarn.js）；请先安装 Yarn 或把它加进 PATH',
  }
}

/** 在 shim 同目录的常见布局里找 yarn.js；再不行就解析 shim 文本里的 %dp0% 路径。 */
function findYarnScript(dir, shim) {
  const candidates = [
    path.join(dir, 'node_modules', '@yarnpkg', 'cli-dist', 'bin', 'yarn.js'),
    path.join(dir, 'node_modules', 'yarn', 'bin', 'yarn.js'),
    path.join(dir, 'node_modules', 'corepack', 'dist', 'yarn.js'),
  ]
  for (const candidate of candidates) {
    if (isFile(candidate)) return candidate
  }
  try {
    const text = fs.readFileSync(shim, 'utf8')
    const matches = text.match(/%dp0%[\\/]([^"%\r\n]+\.js)/gi) || []
    for (const match of matches) {
      const relative = match.replace(/%dp0%[\\/]/i, '').trim()
      const candidate = path.join(dir, relative)
      if (isFile(candidate)) return candidate
    }
  } catch {
    // 读不了 shim 就只剩常见布局
  }
  return null
}

function isFile(target) {
  try {
    return fs.statSync(target).isFile()
  } catch {
    return false
  }
}

/** 终止 yarn 及其所有子进程（Windows 上用 taskkill /T，避免留下安装进程）。 */
function killProcessTree(child) {
  if (!child || !child.pid) return
  if (process.platform === 'win32') {
    try {
      execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {})
    } catch {
      // 继续尝试 child.kill
    }
  }
  try {
    child.kill('SIGKILL')
  } catch {
    // 已经退了
  }
}

// ---- 工具 ----

/** 把 h.Fragment 拍平成纯文本：优先 h.stringify（当前 @satorijs/element 没有），否则逐元素 strip。 */
function stringifyContent(content) {
  if (typeof h.stringify === 'function') {
    try {
      const value = h.stringify(content)
      if (typeof value === 'string') return value
    } catch {
      // 落到下面的兜底
    }
  }
  return h.toElementArray(content).map((element) => element.toString(true)).join('')
}

/**
 * 只保留 text 元素；image 忽略并交给 onImage 记日志；quote/at 等拍平成其中的 text。
 * 返回可直接 JSON 序列化的 Element[]。
 */
function flattenElements(content, onImage) {
  const output = []
  const walk = (element) => {
    if (!element) return
    if (element.type === 'text') {
      const value = element.attrs?.content
      if (value !== undefined && value !== null && value !== '') {
        output.push({ type: 'text', attrs: { content: String(value) }, children: [] })
      }
      return
    }
    if (element.type === 'image' || element.type === 'img') {
      onImage?.(element)
      return
    }
    for (const child of element.children ?? []) walk(child)
  }
  for (const element of h.toElementArray(content)) walk(element)
  return output
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function on(socket, event, handler) {
  if (typeof socket?.on === 'function') socket.on(event, handler)
  else if (typeof socket?.addEventListener === 'function') socket.addEventListener(event, handler)
}

/** 常量时间比较：先各自 sha256，长度恒等，不用提前返回。 */
function verifyToken(provided, expected) {
  if (typeof expected !== 'string' || !expected) return false
  const left = createHash('sha256').update(String(provided ?? '')).digest()
  const right = createHash('sha256').update(expected).digest()
  return timingSafeEqual(left, right)
}

/** 127.0.0.0/8、::1，以及 IPv4-mapped 形式（::ffff:127.0.0.1 / ::ffff:7f00:1）。 */
function isLoopback(address) {
  if (!address) return false
  if (address === '::1') return true
  const mapped = /^::ffff:(.+)$/i.exec(address)
  const ipv4 = mapped ? mapped[1] : address
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(ipv4)) return true
  if (mapped && /^[0-9a-f]{1,4}:[0-9a-f]{1,4}$/i.test(ipv4)) {
    const hi = Number.parseInt(ipv4.split(':')[0], 16)
    return (hi & 0xff00) === 0x7f00
  }
  return false
}

// isLoopback / verifyToken 作为纯函数一并导出，方便单测；插件加载只用前四个字段。
module.exports = { name, inject, Config, apply, isLoopback, verifyToken }
