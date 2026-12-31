/**
 * dsh-auto-continue — 核心状态机（纯 Node ESM，无第三方依赖，无 DSH 包导入）。
 *
 * 每个会话独立维护 phase / attempts / 退避定时器；失败回合按指数退避排程，
 * 调用注入的 `continueSession(sessionId, { attempt, failure, text })` 续跑。
 * 所有对外回调（onChange / logger / continueSession）都被隔离，异常不会冒泡到宿主。
 */

export const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  retryDelayMs: 1500,
  maxRetries: 8,
  backoffFactor: 2,
  maxRetryDelayMs: 30000,
  continueText: '',
  continueMode: 'auto', // 'auto' | 'retry' | 'message'
  autoMonitor: false, // v1.1：monitor 核心默认保持旧行为（手动开启）；宿主入口默认传 true
})

const CONTINUE_MODES = new Set(['auto', 'retry', 'message'])
const EXHAUSTED_MESSAGE = '已达到最大自动重试次数'
const BLOCKED_MESSAGE = '自动续跑被阻止'
const INTERRUPTED_MESSAGE = 'The DSH process exited before this turn finished.'
const DEFAULT_ERROR_MESSAGE = '本轮运行失败'
const DEFAULT_SIMULATED_MESSAGE = 'DeepSeek Messages transport failed'
const DEFAULT_SIMULATED_CODE = 'TRANSPORT'

/** 非法值回退默认值；maxRetryDelayMs 不得小于 retryDelayMs。 */
function normalizeConfig(input) {
  const raw = input && typeof input === 'object' && !Array.isArray(input) ? input : {}
  const merged = { ...DEFAULT_CONFIG }
  for (const key of Object.keys(DEFAULT_CONFIG)) {
    if (raw[key] !== undefined && raw[key] !== null) merged[key] = raw[key]
  }

  const numeric = (value, min, fallback) => {
    const n = typeof value === 'number' ? value : Number(value)
    return Number.isFinite(n) && n >= min ? n : fallback
  }

  const retryDelayMs = numeric(merged.retryDelayMs, 1, DEFAULT_CONFIG.retryDelayMs)
  const maxRetries = Math.floor(numeric(merged.maxRetries, 0, DEFAULT_CONFIG.maxRetries))
  const backoffFactor = numeric(merged.backoffFactor, 1, DEFAULT_CONFIG.backoffFactor)
  const maxRetryDelayMsRaw = numeric(merged.maxRetryDelayMs, retryDelayMs, NaN)
  const maxRetryDelayMs = Number.isNaN(maxRetryDelayMsRaw)
    ? Math.max(DEFAULT_CONFIG.maxRetryDelayMs, retryDelayMs)
    : maxRetryDelayMsRaw

  return {
    enabled: merged.enabled !== false,
    autoMonitor: merged.autoMonitor === true,
    retryDelayMs,
    maxRetries,
    backoffFactor,
    maxRetryDelayMs,
    continueText: typeof merged.continueText === 'string' ? merged.continueText : DEFAULT_CONFIG.continueText,
    continueMode: CONTINUE_MODES.has(merged.continueMode) ? merged.continueMode : DEFAULT_CONFIG.continueMode,
  }
}

function sessionIdOf(session) {
  if (!session || typeof session !== 'object') return ''
  const id = session.id ?? session.header?.id
  return typeof id === 'string' && id !== '' ? id : ''
}

function isSubagent(session) {
  return session?.header?.origin === 'subagent'
}

function errorText(error) {
  if (error === undefined || error === null) return String(error)
  if (typeof error === 'object' && typeof error.message === 'string' && error.message !== '') return error.message
  return typeof error === 'string' ? error : String(error)
}

function sanitizeFailure(failure) {
  if (!failure || typeof failure !== 'object') return null
  const kind = typeof failure.kind === 'string' && failure.kind !== '' ? failure.kind : 'error'
  const message = typeof failure.message === 'string' ? failure.message : DEFAULT_ERROR_MESSAGE
  const out = { kind, message }
  if (typeof failure.code === 'string' && failure.code !== '') out.code = failure.code
  else if (failure.code !== undefined && failure.code !== null) out.code = String(failure.code)
  out.at = Number.isFinite(failure.at) ? failure.at : 0
  return out
}

function toCount(value) {
  const n = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
}

/** 标题规范化：非字符串或全空白 → ''。 */
function normalizeTitle(value) {
  return typeof value === 'string' ? value.trim() : ''
}

export class AutoContinueMonitor {
  constructor(options = {}) {
    const opts = options && typeof options === 'object' ? options : {}
    this.config = normalizeConfig(opts.config)
    this.logger = opts.logger
    this.now = typeof opts.now === 'function' ? opts.now : Date.now
    this.usingDefaultTimers = typeof opts.setTimer !== 'function' && typeof opts.clearTimer !== 'function'
    this.setTimer = typeof opts.setTimer === 'function'
      ? opts.setTimer
      : (fn, ms) => setTimeout(fn, ms)
    this.clearTimer = typeof opts.clearTimer === 'function'
      ? opts.clearTimer
      : (handle) => clearTimeout(handle)
    if (typeof opts.continueSession !== 'function') {
      throw new TypeError('AutoContinueMonitor requires a continueSession(sessionId, ctx) function')
    }
    this.continueSession = opts.continueSession
    this.onChange = typeof opts.onChange === 'function' ? opts.onChange : undefined
    /** @type {Map<string, object>} */
    this.sessions = new Map()
    /** @type {Map<string, any>} */
    this.timers = new Map()
    this.disposed = false
  }

  /* ── 配置 ─────────────────────────────────────────────────────────── */

  updateConfig(partial) {
    this.config = normalizeConfig({ ...this.config, ...(partial && typeof partial === 'object' ? partial : {}) })
    this.notify()
    return this.getConfig()
  }

  getConfig() {
    return { ...this.config }
  }

  /* ── 持久化 ───────────────────────────────────────────────────────── */

  loadState(state) {
    if (this.disposed) return
    if (!state || typeof state !== 'object') return
    const sessions = state.sessions
    if (!sessions || typeof sessions !== 'object' || Array.isArray(sessions)) return

    let changed = false
    for (const [sessionId, entry] of Object.entries(sessions)) {
      if (typeof sessionId !== 'string' || sessionId === '') continue
      if (!entry || typeof entry !== 'object') continue
      const wantsEnabled = entry.enabled === true
      const wantsOptOut = entry.enabled === false || entry.optedOut === true
      if (!wantsEnabled && !wantsOptOut) continue
      const record = this.ensure(sessionId)
      this.cancelTimer(sessionId)
      record.phase = 'idle'
      record.nextRetryAt = null
      record.lastError = null
      record.simulated = false
      const title = normalizeTitle(entry.title)
      if (title !== '') record.title = title
      if (wantsEnabled) {
        record.enabled = true
        record.optedOut = false
        record.attempts = toCount(entry.attempts)
        record.restartCount = toCount(entry.restartCount)
        record.lastFailure = sanitizeFailure(entry.lastFailure)
      } else {
        // v1.1：显式关闭（optedOut）的会话恢复为 disabled，后续事件不会重新启用
        record.enabled = false
        record.optedOut = true
      }
      record.updatedAt = this.now()
      changed = true
    }
    if (changed) this.notify()
  }

  exportState() {
    const sessions = {}
    for (const [sessionId, record] of this.sessions) {
      if (record.enabled !== true && record.optedOut !== true) continue
      sessions[sessionId] = {
        enabled: record.enabled === true,
        optedOut: record.optedOut === true,
        attempts: record.attempts,
        restartCount: record.restartCount,
        lastFailure: record.lastFailure ? { ...record.lastFailure } : null,
        title: record.title ?? '',
      }
    }
    return { version: 1, sessions }
  }

  /* ── 查询 ─────────────────────────────────────────────────────────── */

  getSession(sessionId) {
    const record = typeof sessionId === 'string' ? this.sessions.get(sessionId) : undefined
    return record ? this.toPublic(record) : undefined
  }

  listSessions() {
    const list = []
    for (const record of this.sessions.values()) {
      if (record.enabled) list.push(this.toPublic(record))
    }
    list.sort((a, b) => b.updatedAt - a.updatedAt)
    return list
  }

  isEnabled(sessionId) {
    const record = typeof sessionId === 'string' ? this.sessions.get(sessionId) : undefined
    return record ? record.enabled === true : false
  }

  /* ── 开关 ─────────────────────────────────────────────────────────── */

  setEnabled(sessionId, enabled) {
    if (typeof sessionId !== 'string' || sessionId === '') {
      throw new TypeError('sessionId must be a non-empty string')
    }
    if (typeof enabled !== 'boolean') throw new TypeError('enabled must be a boolean')
    return this.applyEnabled(sessionId, enabled)
  }

  toggle(sessionId, enabled) {
    if (typeof sessionId !== 'string' || sessionId === '') {
      throw new TypeError('sessionId must be a non-empty string')
    }
    const record = this.sessions.get(sessionId)
    const next = enabled === undefined || enabled === null
      ? !(record ? record.enabled : false)
      : Boolean(enabled)
    return this.applyEnabled(sessionId, next)
  }

  applyEnabled(sessionId, enabled) {
    const record = this.ensure(sessionId)
    record.revision = (record.revision ?? 0) + 1
    if (enabled) {
      record.optedOut = false
      const needsFreshCycle = record.enabled !== true || record.phase === 'exhausted' || record.phase === 'blocked'
      record.enabled = true
      record.lastError = null
      record.simulated = false
      if (needsFreshCycle) {
        // 从关闭状态重新开启，或从 exhausted/blocked 显式恢复：开始一个新的失败周期。
        record.phase = 'idle'
        record.attempts = 0
        record.lastFailure = null
        record.nextRetryAt = null
      }
    } else {
      this.cancelTimer(sessionId)
      record.enabled = false
      record.phase = 'idle'
      record.nextRetryAt = null
      record.optedOut = true
    }
    record.updatedAt = this.now()
    this.notify()
    return this.toPublic(record)
  }

  /* ── 自动监控（v1.1） ─────────────────────────────────────────────── */

  /** 保存会话标题：trim 后非空才生效；空标题/非字符串忽略。 */
  setSessionTitle(sessionId, title) {
    if (this.disposed) return undefined
    if (typeof sessionId !== 'string' || sessionId === '') return undefined
    const next = normalizeTitle(title)
    if (next === '') return this.getSession(sessionId)
    const existing = this.sessions.get(sessionId)
    if (!existing) {
      // autoMonitor 开启时等同 autoEnable；关闭时不凭空创建记录
      if (this.config.autoMonitor) return this.autoEnable(sessionId, next)
      return undefined
    }
    if (existing.title === next) return this.toPublic(existing)
    existing.title = next
    existing.updatedAt = this.now()
    this.notify()
    return this.toPublic(existing)
  }

  /**
   * 自动启用（v1.1 autoMonitor 的扫描与事件入口）：
   * - autoMonitor 关闭 → 只读查询，不启用；
   * - 记录 optedOut → 用户显式关闭过，只同步标题，不启用；
   * - 其余 → 确保启用；此前未启用时开始新的失败周期；
   *   已启用时只同步标题，不碰 phase/定时器。
   */
  autoEnable(sessionId, title) {
    if (this.disposed) return undefined
    if (typeof sessionId !== 'string' || sessionId === '') return undefined
    if (!this.config.autoMonitor) return this.getSession(sessionId)
    const next = normalizeTitle(title)
    const existing = this.sessions.get(sessionId)
    if (existing && existing.optedOut === true) {
      if (next !== '' && existing.title !== next) {
        existing.title = next
        existing.updatedAt = this.now()
        this.notify()
      }
      return this.toPublic(existing)
    }
    const record = this.ensure(sessionId)
    const willEnable = record.enabled !== true
    const titleChanged = next !== '' && record.title !== next
    if (!willEnable && !titleChanged) return this.toPublic(record)
    if (willEnable) {
      this.cancelTimer(sessionId)
      record.phase = 'idle'
      record.attempts = 0
      record.lastFailure = null
      record.nextRetryAt = null
      record.lastError = null
      record.simulated = false
    }
    record.enabled = true
    record.optedOut = false
    if (next !== '') record.title = next
    record.updatedAt = this.now()
    this.notify()
    return this.toPublic(record)
  }

  /* ── 事件观察 ─────────────────────────────────────────────────────── */

  observeSessionEvent(session, event) {
    if (this.disposed) return
    if (!event || typeof event !== 'object') return
    if (isSubagent(session)) return
    const sessionId = sessionIdOf(session)
    if (sessionId === '') return
    const type = event.type

    // v1.1：会话标题事件只同步 title，不改变 phase/lastTurn/定时器。
    if (type === 'session/title') {
      const data = event.data !== undefined && event.data !== null ? event.data : event
      const title = typeof data?.title === 'string' ? data.title : ''
      if (this.config.autoMonitor) {
        this.autoEnable(sessionId, title)
      } else {
        this.setSessionTitle(sessionId, title)
      }
      return
    }

    let record = this.sessions.get(sessionId)
    if (record && record.optedOut === true) return // 用户显式关闭：其余事件全部忽略
    if (this.config.autoMonitor) {
      // 自动监控：事件先确保会话已启用（optedOut 不会被重新启用）。
      this.autoEnable(sessionId)
      record = this.sessions.get(sessionId)
    }
    if (!record) return
    if (!record.enabled) return

    const data = event.data !== undefined && event.data !== null ? event.data : event
    // 每次会话事件推进 revision；runRestart 用它识别 await 期间发生的新事件。
    record.revision = (record.revision ?? 0) + 1

    if (type === 'turn/start') {
      this.cancelTimer(sessionId)
      record.phase = 'running'
      record.lastTurn = data?.turn ?? null
      record.lastEventAt = this.now()
      record.nextRetryAt = null
      record.simulated = false
      record.updatedAt = this.now()
      this.notify()
      return
    }

    if (type === 'turn/end') {
      const reason = data?.reason
      const kind = reason?.kind
      record.lastEventAt = this.now()
      if (kind === 'error') {
        const failure = {
          kind: 'error',
          message: typeof reason.error?.message === 'string' && reason.error.message !== ''
            ? reason.error.message
            : DEFAULT_ERROR_MESSAGE,
        }
        if (reason.error?.code !== undefined && reason.error?.code !== null) failure.code = reason.error.code
        this.planRetry(sessionId, failure, false)
        return
      }
      if (kind === 'interrupted') {
        this.planRetry(sessionId, { kind: 'interrupted', message: INTERRUPTED_MESSAGE, code: 'INTERRUPTED' }, false)
        return
      }
      // completed / aborted / blocked / max-tokens / forked …：一律不自动重启
      this.cancelTimer(sessionId)
      record.phase = 'idle'
      record.nextRetryAt = null
      record.simulated = false
      if (kind === 'completed') {
        record.attempts = 0
        record.lastFailure = null
        record.lastError = null
      }
      record.updatedAt = this.now()
      this.notify()
    }
  }

  observeAgentStatus(agentId, status) {
    if (this.disposed) return
    if (typeof agentId !== 'string' || agentId === '') return
    const record = this.sessions.get(agentId)
    if (!record || !record.enabled) return
    if (status === 'running' && record.phase === 'waiting') {
      this.cancelTimer(agentId)
      record.phase = 'running'
      record.nextRetryAt = null
      record.updatedAt = this.now()
      this.notify()
      return
    }
    if (status === 'idle' && record.phase === 'waiting' && !this.timers.has(agentId)) {
      // 定时器丢失兜底：立即续跑一次
      void this.runRestart(agentId)
    }
  }

  simulateFailure(sessionId, failure = {}) {
    if (this.disposed) return null
    const record = typeof sessionId === 'string' ? this.sessions.get(sessionId) : undefined
    if (!record || !record.enabled) return null
    const input = failure && typeof failure === 'object' ? failure : {}
    this.planRetry(sessionId, {
      kind: typeof input.kind === 'string' && input.kind !== '' ? input.kind : 'error',
      message: typeof input.message === 'string' && input.message !== '' ? input.message : DEFAULT_SIMULATED_MESSAGE,
      code: input.code ?? DEFAULT_SIMULATED_CODE,
    }, true)
    return this.toPublic(record)
  }

  async restartNow(sessionId) {
    if (this.disposed || typeof sessionId !== 'string') return { ok: false, error: 'monitor disabled' }
    const record = this.sessions.get(sessionId)
    if (!record || !record.enabled) return { ok: false, error: 'monitor disabled' }
    this.cancelTimer(sessionId)
    record.nextRetryAt = null
    return this.runRestart(sessionId)
  }

  /* ── 失败排程与重启 ───────────────────────────────────────────────── */

  delayFor(attempts) {
    const { retryDelayMs, backoffFactor, maxRetryDelayMs } = this.config
    const raw = retryDelayMs * backoffFactor ** attempts
    return Math.min(maxRetryDelayMs, Number.isFinite(raw) ? raw : maxRetryDelayMs)
  }

  planRetry(sessionId, failure, simulated) {
    const record = this.sessions.get(sessionId)
    if (!record || !record.enabled || this.disposed) return
    const now = this.now()
    record.revision = (record.revision ?? 0) + 1
    const normalized = sanitizeFailure({ ...failure, at: now })
    record.lastFailure = normalized
    record.lastEventAt = now
    record.simulated = simulated === true
    this.cancelTimer(sessionId)

    if (record.attempts >= this.config.maxRetries) {
      record.phase = 'exhausted'
      record.nextRetryAt = null
      record.lastError = EXHAUSTED_MESSAGE
      record.updatedAt = now
      this.notify()
      return
    }

    const delay = this.delayFor(record.attempts)
    record.phase = 'waiting'
    record.nextRetryAt = now + delay
    record.updatedAt = now
    const handle = this.setTimer(() => { void this.runRestart(sessionId) }, delay)
    this.timers.set(sessionId, handle)
    this.armDefaultTimer(handle)
    this.notify()
  }

  async runRestart(sessionId) {
    if (this.disposed || typeof sessionId !== 'string') {
      return { ok: false, skipped: true, error: 'monitor disposed' }
    }
    const record = this.sessions.get(sessionId)
    this.cancelTimer(sessionId)
    if (!record || !record.enabled) return { ok: false, skipped: true, error: 'monitor disabled' }
    if (record.phase === 'restarting') return { ok: false, skipped: true, error: 'restart already in progress' }

    record.phase = 'restarting'
    record.nextRetryAt = null
    record.updatedAt = this.now()
    this.notify()

    const attempt = record.attempts + 1
    const ctx = { attempt, failure: record.lastFailure ? { ...record.lastFailure } : null, text: this.config.continueText }
    const revisionAtStart = record.revision ?? 0
    let result
    let thrown
    try {
      result = await this.continueSession(sessionId, ctx)
    } catch (error) {
      thrown = error
      result = undefined
    }
    if (!result || typeof result !== 'object') result = {}
    // await 期间若已收到新的会话事件（turn/start 进入 running、快速 turn/end 进入
    // waiting、completed/关闭回到 idle 等），保留新事件建立的状态与定时器，不回退/覆盖。
    const stateChangedDuringRestart = (record.revision ?? 0) !== revisionAtStart

    let outcome
    if (result.ok === true) {
      record.attempts += 1
      record.restartCount += 1
      record.lastRestartAt = this.now()
      record.lastError = null
      record.phase = stateChangedDuringRestart ? record.phase : 'restarting'
      outcome = { ok: true, via: result.via }
    } else if (result.skipped === true) {
      if (!stateChangedDuringRestart) record.phase = 'idle'
      record.lastError = result.error !== undefined && result.error !== null ? String(result.error) : null
      outcome = { ok: false, skipped: true, error: record.lastError ?? 'restart skipped' }
    } else if (result.blocked === true) {
      if (!stateChangedDuringRestart) record.phase = 'blocked'
      record.lastError = result.error !== undefined && result.error !== null ? String(result.error) : BLOCKED_MESSAGE
      outcome = { ok: false, blocked: true, error: record.lastError }
    } else {
      const message = result.error !== undefined && result.error !== null
        ? String(result.error)
        : errorText(thrown)
      record.attempts += 1
      record.lastError = message
      outcome = { ok: false, error: message }
      if (stateChangedDuringRestart) {
        // 新事件已接管状态机（例如新回合正在运行，或已按新失败重新排程）。
      } else if (!this.disposed && record.attempts < this.config.maxRetries) {
        // 继续退避排程（沿用最近一次失败）
        const now = this.now()
        const delay = this.delayFor(record.attempts)
        record.phase = 'waiting'
        record.nextRetryAt = now + delay
        const handle = this.setTimer(() => { void this.runRestart(sessionId) }, delay)
        this.timers.set(sessionId, handle)
        this.armDefaultTimer(handle)
      } else {
        record.phase = 'exhausted'
        record.nextRetryAt = null
        record.lastError = message || EXHAUSTED_MESSAGE
      }
    }
    record.updatedAt = this.now()
    this.notify()
    return outcome
  }

  armDefaultTimer(handle) {
    if (this.usingDefaultTimers && handle && typeof handle.unref === 'function') {
      try { handle.unref() } catch { /* unref is best-effort */ }
    }
  }

  /* ── 生命周期 ─────────────────────────────────────────────────────── */

  dispose() {
    if (this.disposed) return
    for (const sessionId of [...this.timers.keys()]) this.cancelTimer(sessionId)
    this.disposed = true
  }

  /* ── 内部工具 ─────────────────────────────────────────────────────── */

  ensure(sessionId) {
    let record = this.sessions.get(sessionId)
    if (!record) {
      const now = this.now()
      record = {
        sessionId,
        enabled: false,
        phase: 'idle',
        attempts: 0,
        lastTurn: null,
        lastEventAt: null,
        lastFailure: null,
        lastRestartAt: null,
        nextRetryAt: null,
        lastError: null,
        restartCount: 0,
        simulated: false,
        revision: 0,
        updatedAt: now,
        title: '',
        optedOut: false,
      }
      this.sessions.set(sessionId, record)
    }
    return record
  }

  cancelTimer(sessionId) {
    const handle = this.timers.get(sessionId)
    if (handle === undefined) return
    this.timers.delete(sessionId)
    try { this.clearTimer(handle) } catch (error) { this.logger?.warn?.(`dsh-auto-continue: clearTimer failed: ${errorText(error)}`) }
  }

  toPublic(record) {
    return {
      sessionId: record.sessionId,
      enabled: record.enabled,
      phase: record.phase,
      attempts: record.attempts,
      maxRetries: this.config.maxRetries,
      lastTurn: record.lastTurn,
      lastEventAt: record.lastEventAt,
      lastFailure: record.lastFailure ? { ...record.lastFailure } : null,
      lastRestartAt: record.lastRestartAt,
      nextRetryAt: record.nextRetryAt,
      lastError: record.lastError,
      restartCount: record.restartCount,
      simulated: record.simulated,
      title: record.title ?? '',
      updatedAt: record.updatedAt,
    }
  }

  notify() {
    if (typeof this.onChange !== 'function') return
    let snapshot
    try {
      snapshot = { generatedAt: this.now(), sessions: this.listSessions() }
    } catch { return }
    try {
      this.onChange(snapshot)
    } catch (error) {
      this.logger?.warn?.(`dsh-auto-continue: onChange failed: ${errorText(error)}`)
    }
  }
}

export default AutoContinueMonitor
