/**
 * dsh-auto-continue — Host 侧插件入口（0.4.0-rc.1，纯 ESM JS，无第三方依赖）。
 *
 * 职责：
 *   1. 解析配置，创建 AutoContinueMonitor，并把 continueSession 适配到宿主的
 *      sessionController.prompt / agent.followup。
 *   2. 监听 `session/event`、`agent/status`，交给 monitor 状态机。
 *   3. 状态文件持久化（150ms 防抖，tmp + rename 原子写，dispose 时同步 flush）。
 *   4. 注册本机 HTTP 路由（health / status / toggle / retry-now / simulate）。
 *
 * 所有监听器、路由、持久化内部都 try/catch，只记录日志，不让异常破坏宿主。
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { randomUUID } from 'node:crypto'
import { AutoContinueMonitor } from './lib/monitor.js'

export const name = 'dsh-auto-continue'
export const inject = [] // 不强制静态依赖，服务用 ctx.get(...) 兜底
export { AutoContinueMonitor }

export const VERSION = '1.1.0'
const PLUGIN = 'dsh-auto-continue'
const PERSIST_DEBOUNCE_MS = 150
const BODY_LIMIT_BYTES = 64 * 1024
const DEFAULT_MESSAGE_TEXT = '请继续之前的工作，从中断处继续完成任务。'

const HOST_DEFAULTS = Object.freeze({
  enabled: true,
  retryDelayMs: 1500,
  maxRetries: 8,
  backoffFactor: 2,
  maxRetryDelayMs: 30000,
  continueText: '',
  continueMode: 'auto', // 'auto' | 'retry' | 'message'
  autoMonitor: true, // v1.1：自动监控所有非 subagent 用户会话
  scanIntervalMs: 500, // v1.1：会话扫描间隔（clamp [100, 10000]）
  testHooks: false, // 仅测试 profile 设 true，开放 /simulate
  persist: true,
  stateFile: '', // 默认 $DSH_HOME/storages/dsh-auto-continue/state.json
})

/* ── 工具函数 ───────────────────────────────────────────────────────── */

function warn(ctx, message, error) {
  try {
    ctx?.logger?.warn?.(`${PLUGIN}: ${message}${error === undefined ? '' : `: ${describeError(error)}`}`)
  } catch { /* logging must never break the host */ }
}

function info(ctx, message) {
  try { ctx?.logger?.info?.(`${PLUGIN}: ${message}`) } catch { /* ignore */ }
}

function describeError(error) {
  if (error instanceof Error) return error.stack || error.message || String(error)
  if (error && typeof error === 'object') {
    const message = typeof error.message === 'string' ? error.message : ''
    const code = typeof error.code === 'string' ? error.code : ''
    return [code, message].filter(Boolean).join(' ') || String(error)
  }
  return String(error)
}

function errorString(error) {
  if (error === undefined || error === null) return String(error)
  if (typeof error === 'object' && typeof error.message === 'string' && error.message !== '') return error.message
  return typeof error === 'string' ? error : String(error)
}

function getService(ctx, name) {
  try {
    if (!ctx || (typeof ctx !== 'object' && typeof ctx !== 'function')) return undefined
    if (typeof ctx.get === 'function') {
      const service = ctx.get(name)
      if (service !== undefined && service !== null) return service
    }
    // 兜底：部分宿主版本把服务直接挂在 ctx 上
    const direct = ctx[name]
    return direct === null ? undefined : direct
  } catch {
    return undefined
  }
}

function defaultStateFile() {
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  return path.join(home, 'storages', PLUGIN, 'state.json')
}

/** v1.1：会话扫描间隔解析，clamp 到 [100, 10000]ms，非法回退默认值。 */
function parseScanIntervalMs(value) {
  const n = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(n) || n <= 0) return HOST_DEFAULTS.scanIntervalMs
  return Math.min(10000, Math.max(100, Math.floor(n)))
}

/**
 * 「不可继续 / agent 忙 / 会话不存在」类错误：续跑被阻止，不应继续重试。
 * 宿主 RemoteError 形如 { code, message, details: { reason } }（dsh-typert-protocol）；
 * commands.ts 的 prompt 对空内容续跑失败统一抛 `session/agent-busy`。
 */
function isBlockedError(error) {
  if (!error || typeof error !== 'object') return false
  if (error.code === 'session/agent-busy' || error.code === 'session/not-found') return true
  const details = error.details ?? error.data
  const reason = details?.reason ?? error.reason
  if (typeof reason === 'string' && reason === 'NO_CONTINUABLE_FAILURE_OR_PENDING_INPUT') return true
  return /agent-busy|generation continuation is unavailable|continuation was not accepted|NO_CONTINUABLE_FAILURE|session\/not-found/i
    .test(errorString(error))
}

/** 抛错归类：明确「不可继续」→ blocked，其余 → 普通失败。 */
function blockedOrError(error) {
  const message = errorString(error)
  return isBlockedError(error) ? { ok: false, blocked: true, error: message } : { ok: false, error: message }
}

/* ── continueSession 适配器 ─────────────────────────────────────────── */

async function continueSession(ctx, hostConfig, sessionId, attemptCtx) {
  try {
    if (typeof sessionId !== 'string' || sessionId === '') {
      return { ok: false, error: 'sessionId is required' }
    }

    // 1. 解析 agent：优先 sessionController.resolveAgent → { agent } | { error }；否则 agents.get
    const controller = getService(ctx, 'sessionController')
    let agent
    if (controller && typeof controller.resolveAgent === 'function') {
      let resolved
      try {
        resolved = await controller.resolveAgent(sessionId)
      } catch (error) {
        return blockedOrError(error)
      }
      if (resolved && typeof resolved === 'object' && 'error' in resolved) {
        return blockedOrError(resolved.error)
      }
      agent = resolved?.agent ?? resolved
    } else {
      const agents = getService(ctx, 'agents')
      agent = agents && typeof agents.get === 'function' ? agents.get(sessionId) : undefined
    }
    if (!agent || typeof agent !== 'object') {
      return { ok: false, error: `agent not found for session "${sessionId}"` }
    }

    // 2. 正在运行则跳过
    let status
    try { status = agent.status } catch { status = undefined }
    if (status === 'running') return { ok: false, skipped: true, error: 'agent is running' }

    const text = typeof attemptCtx?.text === 'string' ? attemptCtx.text : hostConfig.continueText
    const followup = (message) => {
      if (typeof agent.followup !== 'function') throw new Error('agent.followup is unavailable')
      agent.followup(message)
    }

    // 3. message 模式：直接发送一条用户消息
    if (hostConfig.continueMode === 'message') {
      followup({
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text: text || DEFAULT_MESSAGE_TEXT }],
        source: { kind: 'retry', rpcId: randomUUID() },
      })
      return { ok: true, via: 'agent-followup-message' }
    }

    // 4. auto / retry：优先走 sessionController.prompt（与 UI「继续生成」同路径）
    if (controller && typeof controller.prompt === 'function') {
      const requestId = randomUUID()
      // 宿主 0.4.0-rc.1 的 SessionController.prompt(request, signal) 第二参是 AbortSignal
      // （dsh-api-session-controller lib/index.js: `async prompt(request, signal){ signal.throwIfAborted() … }`），
      // source 由宿主根据空 content 推导为 { kind:'retry', rpcId: requestId }，与 UI「继续生成」完全同路径。
      const signal = new AbortController().signal
      try {
        const result = await controller.prompt({ sessionId, requestId, content: [], mode: 'queue' }, signal)
        if (result && typeof result === 'object' && result.accepted === false) {
          return { ok: false, error: 'continuation request was not accepted' }
        }
        return { ok: true, via: 'controller-retry' }
      } catch (error) {
        return blockedOrError(error)
      }
    }

    if (hostConfig.continueMode === 'retry') {
      return { ok: false, error: 'sessionController.prompt is unavailable' }
    }

    // 5. auto 且 controller 不可用：降级为空内容 followup
    followup({
      id: randomUUID(),
      role: 'user',
      content: [],
      source: { kind: 'retry', rpcId: randomUUID() },
    })
    return { ok: true, via: 'agent-followup-retry' }
  } catch (error) {
    return { ok: false, error: errorString(error) }
  }
}

/* ── HTTP 工具 ──────────────────────────────────────────────────────── */

function sendJson(res, status, payload) {
  try {
    const body = JSON.stringify(payload)
    const headers = {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': Buffer.byteLength(body),
    }
    if (typeof res.writeHead === 'function') {
      res.writeHead(status, headers)
    } else {
      for (const [key, value] of Object.entries(headers)) res.setHeader?.(key, value)
      res.statusCode = status
    }
    res.end(body)
  } catch { /* response already closed */ }
}

class BodyError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let settled = false
    const fail = (status, message) => {
      if (settled) return
      settled = true
      reject(new BodyError(status, message))
    }
    const done = (value) => {
      if (settled) return
      settled = true
      resolve(value)
    }
    if (!req || typeof req.on !== 'function') return done({})

    req.on('data', (chunk) => {
      if (settled) return
      const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
      const length = buffer?.length ?? 0
      size += length
      if (size > BODY_LIMIT_BYTES) return fail(413, '请求体过大')
      chunks.push(buffer)
    })
    req.on('end', () => {
      if (settled) return
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (raw === '') return done({})
      try {
        const parsed = JSON.parse(raw)
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return fail(400, '请求体必须是 JSON 对象')
        }
        done(parsed)
      } catch {
        fail(400, '请求体不是合法的 JSON')
      }
    })
    req.on('error', (error) => fail(400, `读取请求体失败: ${errorString(error)}`))
    req.on('aborted', () => fail(400, '请求已中止'))
  })
}

/* ── 路由 ───────────────────────────────────────────────────────────── */

const ROUTES = [
  { method: 'GET', path: `/${PLUGIN}/health`, action: 'health' },
  { method: 'GET', path: `/${PLUGIN}/status`, action: 'status' },
  { method: 'POST', path: `/${PLUGIN}/toggle`, action: 'toggle' },
  { method: 'POST', path: `/${PLUGIN}/retry-now`, action: 'retry-now' },
  { method: 'POST', path: `/${PLUGIN}/simulate`, action: 'simulate' },
]

function requireSessionId(body) {
  const sessionId = typeof body?.sessionId === 'string' ? body.sessionId.trim() : ''
  if (sessionId === '') throw new BodyError(400, 'sessionId 必须是非空字符串')
  return sessionId
}

async function handleRoute(route, req, res, send, deps) {
  const { monitor, hostConfig } = deps
  const method = String(req?.method ?? 'GET').toUpperCase()

  if (route.action === 'simulate' && hostConfig.testHooks !== true) {
    return send(res, 404, { ok: false, error: 'test hooks are disabled' })
  }

  if (method !== route.method) {
    try { res.setHeader?.('allow', route.method) } catch { /* ignore */ }
    return send(res, 405, { ok: false, error: `该接口只接受 ${route.method} 请求` })
  }

  if (route.action === 'health') {
    return send(res, 200, { ok: true, plugin: PLUGIN, version: VERSION })
  }

  if (route.action === 'status') {
    const config = monitor.getConfig()
    return send(res, 200, {
      ok: true,
      generatedAt: Date.now(),
      config: {
        retryDelayMs: config.retryDelayMs,
        maxRetries: config.maxRetries,
        backoffFactor: config.backoffFactor,
        maxRetryDelayMs: config.maxRetryDelayMs,
        continueMode: config.continueMode,
        autoMonitor: hostConfig.autoMonitor === true,
        scanIntervalMs: hostConfig.scanIntervalMs,
        testHooks: hostConfig.testHooks === true,
      },
      sessions: monitor.listSessions(),
    })
  }

  const body = await readJsonBody(req)

  if (route.action === 'toggle') {
    const sessionId = requireSessionId(body)
    if (body.enabled !== undefined && body.enabled !== null && typeof body.enabled !== 'boolean') {
      throw new BodyError(400, 'enabled 必须是布尔值')
    }
    const session = monitor.toggle(sessionId, body.enabled === undefined || body.enabled === null ? undefined : body.enabled)
    return send(res, 200, { ok: true, session })
  }

  if (route.action === 'retry-now') {
    const sessionId = requireSessionId(body)
    const result = await monitor.restartNow(sessionId)
    return send(res, 200, { ok: true, result, session: monitor.getSession(sessionId) ?? null })
  }

  if (route.action === 'simulate') {
    const sessionId = requireSessionId(body)
    const session = monitor.simulateFailure(sessionId, {
      kind: typeof body.kind === 'string' ? body.kind : undefined,
      message: typeof body.message === 'string' ? body.message : undefined,
      code: typeof body.code === 'string' ? body.code : undefined,
    })
    if (!session) {
      return send(res, 409, { ok: false, error: 'monitor is not enabled for this session' })
    }
    return send(res, 200, { ok: true, session })
  }

  return send(res, 404, { ok: false, error: '接口不存在' })
}

async function dispatch(route, req, res, deps) {
  let finished = false
  const send = (target, status, payload) => {
    if (finished) return
    finished = true
    sendJson(target, status, payload)
  }
  try {
    const pathname = String(req?.url ?? '').split('?')[0]
    if (pathname !== '' && pathname !== route.path) {
      return send(res, 404, { ok: false, error: '接口不存在' })
    }
    await handleRoute(route, req, res, send, deps)
    if (!finished) send(res, 500, { ok: false, error: '接口未返回内容' })
  } catch (error) {
    const status = error instanceof BodyError ? error.status : 500
    if (status >= 500) warn(deps.ctx, `${route.path} failed`, error)
    send(res, status, { ok: false, error: errorString(error) })
  }
}

function registerRoutes(scope, web, deps) {
  for (const route of ROUTES) {
    scope.effect(() => web.register({
      kind: 'exact',
      path: route.path,
      auth: 'required',
      handler: (req, res) => dispatch(route, req, res, deps),
    }), `${PLUGIN}: route ${route.path}`)
  }
}

function mountRoutes(ctx, deps) {
  if (typeof ctx.inject === 'function') {
    try {
      ctx.inject(['webServer'], (webCtx) => {
        try {
          const web = webCtx?.webServer ?? getService(webCtx, 'webServer')
          if (!web || typeof web.register !== 'function') {
            warn(ctx, 'webServer is unavailable; HTTP routes were not registered')
            return
          }
          registerRoutes(webCtx, web, deps)
        } catch (error) {
          warn(ctx, 'route registration failed', error)
        }
      })
      return true
    } catch (error) {
      warn(ctx, 'ctx.inject failed', error)
      return false
    }
  }
  const web = getService(ctx, 'webServer')
  if (!web || typeof web.register !== 'function') return false
  try {
    registerRoutes(ctx, web, deps)
    return true
  } catch (error) {
    warn(ctx, 'route registration failed', error)
    return false
  }
}

/* ── 插件入口 ───────────────────────────────────────────────────────── */

export function apply(ctx, rawConfig = {}) {
  const input = rawConfig && typeof rawConfig === 'object' && !Array.isArray(rawConfig) ? rawConfig : {}
  let persistReady = false
  let persistTimer = null
  let stateFile = ''
  let persistEnabled = false
  let scanTimer = null

  const writeState = (monitor) => {
    if (!persistEnabled || stateFile === '') return false
    try {
      const tmp = `${stateFile}.tmp-${process.pid}`
      mkdirSync(path.dirname(stateFile), { recursive: true })
      writeFileSync(tmp, JSON.stringify(monitor.exportState(), null, 2), 'utf8')
      renameSync(tmp, stateFile)
      return true
    } catch (error) {
      warn(ctx, `failed to persist state to ${stateFile}`, error)
      return false
    }
  }

  const schedulePersist = (monitor) => {
    if (!persistEnabled || !persistReady) return
    if (persistTimer !== null) return
    persistTimer = setTimeout(() => {
      persistTimer = null
      try { writeState(monitor) } catch { /* already logged */ }
    }, PERSIST_DEBOUNCE_MS)
    if (typeof persistTimer?.unref === 'function') persistTimer.unref()
  }

  const flush = (monitor) => {
    if (persistTimer !== null) {
      clearTimeout(persistTimer)
      persistTimer = null
    }
    try { writeState(monitor) } catch { /* already logged */ }
  }

  const monitor = new AutoContinueMonitor({
    config: { ...input, autoMonitor: input.autoMonitor !== false },
    logger: ctx?.logger,
    continueSession: (sessionId, attemptCtx) => continueSession(ctx, hostConfig, sessionId, attemptCtx),
    onChange: () => schedulePersist(monitor),
  })

  const normalized = monitor.getConfig()
  const scanIntervalMs = parseScanIntervalMs(input.scanIntervalMs)
  const hostConfig = {
    ...normalized,
    autoMonitor: input.autoMonitor !== false,
    scanIntervalMs,
    testHooks: input.testHooks === true,
    persist: input.persist !== false,
    stateFile: typeof input.stateFile === 'string' ? input.stateFile : HOST_DEFAULTS.stateFile,
  }

  if (normalized.enabled === false) {
    info(ctx, 'disabled by config; nothing to monitor')
    return { monitor, config: publicHostConfig(hostConfig) }
  }

  persistEnabled = hostConfig.persist === true
  if (persistEnabled) {
    const custom = typeof hostConfig.stateFile === 'string' ? hostConfig.stateFile.trim() : ''
    let resolved = ''
    if (custom !== '') {
      try { resolved = path.resolve(custom) } catch (error) { warn(ctx, `invalid stateFile "${custom}"; using default`, error) }
    }
    if (resolved === '') {
      try { resolved = defaultStateFile() } catch (error) { warn(ctx, 'failed to resolve default stateFile; persistence disabled', error) }
    }
    stateFile = resolved // '' 时 writeState 直接跳过，不会让 apply 失败
  } else {
    stateFile = ''
  }

  // 启动时同步恢复状态（不存在忽略；非法内容只 warn）
  if (persistEnabled) {
    try {
      const raw = readFileSync(stateFile, 'utf8')
      monitor.loadState(JSON.parse(raw))
    } catch (error) {
      if (error?.code !== 'ENOENT') warn(ctx, `failed to load state from ${stateFile}`, error)
    }
  }
  persistReady = true

  // v1.1 自动监控：立即扫描一次 + 定时扫描（unref，不阻止宿主进程退出）
  const scanSessions = () => {
    try {
      const sessionsService = getService(ctx, 'sessions')
      if (!sessionsService || typeof sessionsService.list !== 'function') return
      const list = sessionsService.list()
      if (!Array.isArray(list)) return
      for (const session of list) {
        if (!session || session.header?.origin === 'subagent') continue
        const id = session.id ?? session.header?.id
        if (typeof id !== 'string' || id === '') continue
        let title = ''
        try { title = getService(ctx, 'sessionTitle')?.get?.(session)?.title ?? '' } catch { title = '' }
        monitor.autoEnable(id, typeof title === 'string' && title.trim() !== '' ? title.trim() : undefined)
      }
    } catch (error) { warn(ctx, 'session scan failed', error) }
  }

  try {
    scanSessions()
  } catch (error) {
    warn(ctx, 'session scan failed', error)
  }
  try {
    scanTimer = setInterval(() => scanSessions(), hostConfig.scanIntervalMs)
    if (typeof scanTimer?.unref === 'function') scanTimer.unref()
  } catch (error) {
    scanTimer = null
    warn(ctx, 'failed to start session scan interval', error)
  }

  // 事件监听
  try {
    ctx.on('session/event', (session, event) => {
      try {
        monitor.observeSessionEvent(session, event)
      } catch (error) {
        warn(ctx, 'session/event handler failed', error)
      }
    })
  } catch (error) {
    warn(ctx, "failed to listen to 'session/event'", error)
  }

  try {
    ctx.on('agent/status', (payload, statusArg) => {
      try {
        const agentId = payload?.agent?.session?.id ?? payload?.agent?.id ?? payload?.sessionId ?? payload?.agentId
        const status = statusArg ?? payload?.status
        monitor.observeAgentStatus(agentId, status)
      } catch (error) {
        warn(ctx, 'agent/status handler failed', error)
      }
    })
  } catch (error) {
    warn(ctx, "failed to listen to 'agent/status'", error)
  }

  try {
    ctx.effect(() => () => {
      if (scanTimer !== null) {
        try { clearInterval(scanTimer) } catch { /* ignore */ }
        scanTimer = null
      }
      try { flush(monitor) } catch { /* already logged */ }
      monitor.dispose()
    }, `${PLUGIN}: monitor`)
  } catch (error) {
    warn(ctx, 'failed to register dispose effect', error)
  }

  mountRoutes(ctx, { monitor, hostConfig, ctx })

  return { monitor, config: publicHostConfig(hostConfig) }
}

function publicHostConfig(hostConfig) {
  return { ...hostConfig }
}
