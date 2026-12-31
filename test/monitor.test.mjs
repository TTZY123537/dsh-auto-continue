// 单元测试：lib/monitor.js（AutoContinueMonitor）
// 严格依据 plugins/auto-continue/CONTRACT.md 第 2 节与第 6 节，
// 只断言契约中承诺的公开 API 与公开状态字段。
import test from 'node:test'
import assert from 'node:assert/strict'
import { AutoContinueMonitor, DEFAULT_CONFIG } from '../lib/monitor.js'

/* ---------------- helpers ---------------- */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** 轮询等待 predicate 为真，最多 timeoutMs（默认 300ms） */
async function waitFor(predicate, timeoutMs = 300) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await sleep(5)
  }
  return predicate()
}

/** 让出微任务/宏任务，让 `void this.runRestart()` 这类未 await 的异步链跑完 */
async function flush(times = 3) {
  for (let i = 0; i < times; i += 1) {
    await new Promise((r) => setImmediate(r))
  }
}

/** 可注入的 fake 定时器：同步捕获 delay 序列，可手动触发 */
function createFakeTimers() {
  const pending = new Map()
  const delays = []
  let seq = 0
  return {
    delays,
    get size() {
      return pending.size
    },
    setTimer(fn, delay) {
      seq += 1
      pending.set(seq, { fn, delay })
      delays.push(delay)
      return seq
    },
    clearTimer(handle) {
      pending.delete(handle)
    },
    /** 触发全部待定定时器（先清空再调用，避免回调里再排程被同批触发） */
    fireAll() {
      const list = [...pending.values()]
      pending.clear()
      for (const t of list) t.fn()
      return list.length
    },
    /** 触发最早的一个定时器 */
    fireNext() {
      const first = [...pending.entries()][0]
      if (!first) return false
      pending.delete(first[0])
      first[1].fn()
      return true
    },
    /** 模拟“定时器丢失”：丢弃待定回调但不执行 */
    dropAll() {
      const n = pending.size
      pending.clear()
      return n
    },
  }
}

/** 可注入时钟 */
function createClock(start = 1_000_000) {
  const clock = { value: start }
  clock.now = () => clock.value
  clock.advance = (ms) => {
    clock.value += ms
    return clock.value
  }
  return clock
}

/** 记录调用的 continueSession fake */
function createContinue(result = { ok: true, via: 'fake' }) {
  const calls = []
  const fn = async (sessionId, ctx) => {
    calls.push({ sessionId, ctx })
    const value = typeof result === 'function' ? await result(sessionId, ctx, calls.length) : result
    return value
  }
  fn.calls = calls
  return fn
}

const session = (id = 's1', origin = 'user') => ({ id, header: { id, origin } })
const turnStart = (turn = 1) => ({ type: 'turn/start', data: { turn } })
const turnEndError = (
  turn = 1,
  message = 'DeepSeek Messages transport failed',
  code = 'TRANSPORT',
) => ({
  type: 'turn/end',
  data: { turn, reason: { kind: 'error', error: { message, code } } },
})
const turnEndCompleted = (turn = 1) => ({ type: 'turn/end', data: { turn, reason: { kind: 'completed' } } })
const turnEndAborted = (turn = 1) => ({
  type: 'turn/end',
  data: { turn, reason: { kind: 'aborted', reason: { kind: 'user' } } },
})
const turnEndInterrupted = (turn = 1) => ({ type: 'turn/end', data: { turn, reason: { kind: 'interrupted' } } })
const turnEndOther = (turn = 1, kind = 'max-tokens') => ({ type: 'turn/end', data: { turn, reason: { kind } } })

/** 构造一个全部依赖注入的 monitor */
function createMonitor(t, overrides = {}) {
  const timers = overrides.timers ?? createFakeTimers()
  const clock = overrides.clock ?? createClock()
  const continueSession = overrides.continueSession ?? createContinue()
  const changes = []
  const monitor = new AutoContinueMonitor({
    config: {
      enabled: true,
      retryDelayMs: 5,
      maxRetries: 3,
      backoffFactor: 1,
      maxRetryDelayMs: 5,
      continueText: '',
      continueMode: 'auto',
      ...(overrides.config ?? {}),
    },
    logger: overrides.logger,
    now: clock.now,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    continueSession,
    onChange: overrides.onChange ?? ((snapshot) => changes.push(snapshot)),
  })
  t.after(() => {
    try {
      monitor.dispose()
    } catch {
      /* ignore */
    }
  })
  return { monitor, timers, clock, continueSession, changes }
}

/* ---------------- 0. 导出与默认配置 ---------------- */

test('DEFAULT_CONFIG 与契约一致且被冻结', () => {
  assert.equal(typeof AutoContinueMonitor, 'function')
  assert.equal(typeof DEFAULT_CONFIG, 'object')
  assert.ok(Object.isFrozen(DEFAULT_CONFIG), 'DEFAULT_CONFIG 应为 Object.freeze')
  assert.equal(DEFAULT_CONFIG.enabled, true)
  assert.equal(DEFAULT_CONFIG.retryDelayMs, 1500)
  assert.equal(DEFAULT_CONFIG.maxRetries, 8)
  assert.equal(DEFAULT_CONFIG.backoffFactor, 2)
  assert.equal(DEFAULT_CONFIG.maxRetryDelayMs, 30000)
  assert.equal(DEFAULT_CONFIG.continueText, '')
  assert.equal(DEFAULT_CONFIG.continueMode, 'auto')
})

test('非法 config 值回退默认值；updateConfig 局部合并', (t) => {
  const { monitor } = createMonitor(t, {
    config: { retryDelayMs: 0, maxRetries: -1, backoffFactor: 0, maxRetryDelayMs: 1 },
  })
  const cfg = monitor.getConfig()
  assert.equal(cfg.retryDelayMs, DEFAULT_CONFIG.retryDelayMs)
  assert.equal(cfg.maxRetries, DEFAULT_CONFIG.maxRetries)
  assert.equal(cfg.backoffFactor, DEFAULT_CONFIG.backoffFactor)
  assert.equal(cfg.maxRetryDelayMs, DEFAULT_CONFIG.maxRetryDelayMs)

  monitor.updateConfig({ maxRetries: 2, continueText: '继续' })
  const cfg2 = monitor.getConfig()
  assert.equal(cfg2.maxRetries, 2)
  assert.equal(cfg2.continueText, '继续')
  assert.equal(cfg2.retryDelayMs, DEFAULT_CONFIG.retryDelayMs)
})

/* ---------------- 1. turn/end error 自动重启一次 ---------------- */

test('1. turn/end error → 自动调用 continueSession 一次（attempt=1），attempts=1/restartCount=1，lastFailure.message 正确', async (t) => {
  const continueSession = createContinue({ ok: true, via: 'controller-retry' })
  // 真实短延迟 + 轮询等待
  const real = new AutoContinueMonitor({
    config: { retryDelayMs: 5, maxRetries: 3, backoffFactor: 1, maxRetryDelayMs: 5 },
    continueSession,
  })
  t.after(() => {
    try {
      real.dispose()
    } catch {
      /* ignore */
    }
  })

  real.toggle('s1', true)
  real.observeSessionEvent(session('s1'), turnStart(1))
  assert.equal(real.getSession('s1').phase, 'running')
  assert.equal(real.getSession('s1').lastTurn, 1)

  real.observeSessionEvent(session('s1'), turnEndError(1))

  const waiting = real.getSession('s1')
  assert.equal(waiting.phase, 'waiting')
  assert.equal(waiting.nextRetryAt !== null, true)
  assert.equal(waiting.lastFailure.kind, 'error')
  assert.equal(waiting.lastFailure.message, 'DeepSeek Messages transport failed')
  assert.equal(waiting.lastFailure.code, 'TRANSPORT')
  assert.equal(typeof waiting.lastFailure.at, 'number')
  assert.equal(waiting.simulated, false)

  assert.ok(await waitFor(() => continueSession.calls.length === 1, 300), '应在短延迟后自动重启一次')

  const status = real.getSession('s1')
  assert.equal(continueSession.calls.length, 1)
  assert.equal(continueSession.calls[0].sessionId, 's1')
  assert.equal(continueSession.calls[0].ctx.attempt, 1)
  assert.equal(continueSession.calls[0].ctx.failure.kind, 'error')
  assert.equal(continueSession.calls[0].ctx.failure.message, 'DeepSeek Messages transport failed')
  assert.equal(continueSession.calls[0].ctx.failure.code, 'TRANSPORT')
  assert.equal(continueSession.calls[0].ctx.text, '')
  assert.equal(status.attempts, 1)
  assert.equal(status.restartCount, 1)
  assert.equal(status.phase, 'restarting')
  assert.equal(status.lastError, null)
  assert.equal(status.nextRetryAt, null)
  assert.equal(typeof status.lastRestartAt, 'number')
  assert.equal(status.maxRetries, 3)
})

/* ---------------- 2. completed 重置 attempts 并取消定时器 ---------------- */

test('2. completed 回合重置 attempts 并取消等待中的定时器', async (t) => {
  const { monitor, timers, continueSession } = createMonitor(t, {
    config: { retryDelayMs: 5, backoffFactor: 1, maxRetries: 5 },
  })
  monitor.toggle('s1', true)

  monitor.observeSessionEvent(session('s1'), turnEndError(1))
  assert.equal(timers.size, 1)
  timers.fireAll()
  await flush()
  assert.equal(continueSession.calls.length, 1)
  assert.equal(monitor.getSession('s1').attempts, 1)

  // 再次失败进入 waiting，随后 completed 必须取消定时器并归零
  monitor.observeSessionEvent(session('s1'), turnEndError(2))
  assert.equal(timers.size, 1)
  assert.equal(monitor.getSession('s1').phase, 'waiting')

  monitor.observeSessionEvent(session('s1'), turnEndCompleted(2))
  assert.equal(timers.size, 0, 'completed 应取消等待中的定时器')
  const status = monitor.getSession('s1')
  assert.equal(status.attempts, 0)
  assert.equal(status.phase, 'idle')
  assert.equal(status.lastFailure, null)
  assert.equal(status.lastError, null)
  assert.equal(status.nextRetryAt, null)
  assert.equal(typeof status.lastEventAt, 'number')

  // 定时器确实不会再触发
  timers.fireAll()
  await flush()
  assert.equal(continueSession.calls.length, 1, 'completed 后不应再自动重启')
  assert.equal(monitor.getSession('s1').attempts, 0)
})

/* ---------------- 3. aborted / 其他原因不自动重启 ---------------- */

test('3. 用户 aborted 不触发自动重启', async (t) => {
  const { monitor, timers, continueSession } = createMonitor(t)
  monitor.toggle('s1', true)

  monitor.observeSessionEvent(session('s1'), turnStart(1))
  monitor.observeSessionEvent(session('s1'), turnEndAborted(1))

  assert.equal(timers.size, 0, 'aborted 不应排程')
  const status = monitor.getSession('s1')
  assert.equal(status.phase, 'idle')
  assert.equal(status.nextRetryAt, null)
  assert.equal(status.attempts, 0)

  timers.fireAll()
  await flush()
  assert.equal(continueSession.calls.length, 0, 'aborted 不得调用 continueSession')
})

test('3b. 其他结束原因（max-tokens/blocked/forked）不自动重启；aborted 会取消已有定时器', async (t) => {
  const { monitor, timers, continueSession } = createMonitor(t)
  monitor.toggle('s1', true)

  for (const kind of ['blocked', 'max-tokens', 'forked']) {
    monitor.observeSessionEvent(session('s1'), turnStart(1))
    monitor.observeSessionEvent(session('s1'), turnEndOther(1, kind))
    assert.equal(timers.size, 0, `${kind} 不应排程`)
    assert.equal(monitor.getSession('s1').phase, 'idle')
  }

  // 已有等待定时器时收到 aborted → 取消
  monitor.observeSessionEvent(session('s1'), turnEndError(1))
  assert.equal(timers.size, 1)
  monitor.observeSessionEvent(session('s1'), turnEndAborted(1))
  assert.equal(timers.size, 0)
  assert.equal(monitor.getSession('s1').phase, 'idle')

  timers.fireAll()
  await flush()
  assert.equal(continueSession.calls.length, 0)
})

test('3c. interrupted 进入失败排程（code=INTERRUPTED，固定 message）', async (t) => {
  const { monitor, timers, continueSession } = createMonitor(t)
  monitor.toggle('s1', true)

  monitor.observeSessionEvent(session('s1'), turnEndInterrupted(1))
  assert.equal(timers.size, 1)
  const waiting = monitor.getSession('s1')
  assert.equal(waiting.phase, 'waiting')
  assert.equal(waiting.lastFailure.kind, 'interrupted')
  assert.equal(waiting.lastFailure.message, 'The DSH process exited before this turn finished.')
  assert.equal(waiting.lastFailure.code, 'INTERRUPTED')

  timers.fireAll()
  await flush()
  assert.equal(continueSession.calls.length, 1)
  assert.equal(continueSession.calls[0].ctx.failure.code, 'INTERRUPTED')
})

test('3d. subagent 会话（header.origin === "subagent"）被忽略', async (t) => {
  const { monitor, timers, continueSession } = createMonitor(t)
  const sub = session('sub1', 'subagent')

  monitor.observeSessionEvent(sub, turnStart(1))
  monitor.observeSessionEvent(sub, turnEndError(1))
  assert.equal(timers.size, 0, 'subagent 不应排程')
  assert.equal(monitor.getSession('sub1'), undefined)
  assert.equal(monitor.isEnabled('sub1'), false)

  timers.fireAll()
  await flush()
  assert.equal(continueSession.calls.length, 0)
})

/* ---------------- 4. 未开启监控忽略失败事件；toggle 生效并取消定时器 ---------------- */

test('4. 未开启监控的会话忽略失败事件；toggle 开关生效并取消定时器', async (t) => {
  const { monitor, timers, continueSession } = createMonitor(t)

  monitor.toggle('s1', false)
  assert.equal(monitor.isEnabled('s1'), false)
  assert.equal(monitor.getSession('s1').enabled, false)

  monitor.observeSessionEvent(session('s1'), turnEndError(1))
  assert.equal(timers.size, 0, 'disabled 会话不排程')
  assert.equal(monitor.getSession('s1').nextRetryAt, null)
  assert.notEqual(monitor.getSession('s1').phase, 'waiting')

  timers.fireAll()
  await flush()
  assert.equal(continueSession.calls.length, 0, 'disabled 会话不重启')

  // 开启后恢复排程
  const on = monitor.toggle('s1', true)
  assert.equal(on.enabled, true)
  assert.equal(monitor.isEnabled('s1'), true)
  monitor.observeSessionEvent(session('s1'), turnEndError(1))
  assert.equal(timers.size, 1)
  assert.equal(monitor.getSession('s1').phase, 'waiting')

  // 关闭 → 取消定时器、phase=idle、nextRetryAt=null
  const off = monitor.toggle('s1', false)
  assert.equal(off.enabled, false)
  assert.equal(off.phase, 'idle')
  assert.equal(off.nextRetryAt, null)
  assert.equal(timers.size, 0, 'toggle 关闭应取消定时器')

  timers.fireAll()
  await flush()
  assert.equal(continueSession.calls.length, 0)

  // 省略 enabled 时翻转
  monitor.toggle('s1')
  assert.equal(monitor.isEnabled('s1'), true)
  monitor.toggle('s1')
  assert.equal(monitor.isEnabled('s1'), false)

  // 从未出现过的会话也允许开启
  const fresh = monitor.toggle('brand-new', true)
  assert.equal(fresh.sessionId, 'brand-new')
  assert.equal(fresh.enabled, true)
  assert.equal(fresh.phase, 'idle')
})

/* ---------------- 5. 连续失败达到 maxRetries → exhausted ---------------- */

test('5. 连续失败达到 maxRetries → phase=exhausted，不再调用 continueSession', async (t) => {
  const continueSession = createContinue({ ok: false, error: 'boom' })
  const { monitor, timers } = createMonitor(t, {
    config: { retryDelayMs: 5, backoffFactor: 1, maxRetries: 2 },
    continueSession,
  })
  monitor.toggle('s1', true)

  monitor.observeSessionEvent(session('s1'), turnEndError(1))
  assert.equal(timers.size, 1)

  timers.fireNext()
  await flush()
  assert.equal(continueSession.calls.length, 1)
  assert.equal(monitor.getSession('s1').attempts, 1)
  assert.equal(monitor.getSession('s1').lastError, 'boom')
  assert.equal(monitor.getSession('s1').phase, 'waiting')
  assert.equal(timers.size, 1, '未达上限应再排程')

  timers.fireNext()
  await flush()
  assert.equal(continueSession.calls.length, 2)
  const status = monitor.getSession('s1')
  assert.equal(status.attempts, 2)
  assert.equal(status.phase, 'exhausted')
  assert.equal(status.nextRetryAt, null)
  assert.equal(timers.size, 0, 'exhausted 后不再排程')

  // 再来一次失败事件也不应排程/调用
  monitor.observeSessionEvent(session('s1'), turnEndError(2))
  assert.equal(timers.size, 0)
  timers.fireAll()
  await flush()
  assert.equal(continueSession.calls.length, 2, 'exhausted 后不再调用 continueSession')

  // 排程阶段即已达上限：attempts >= maxRetries 时直接 exhausted
  const exhausted = monitor.getSession('s1')
  assert.equal(exhausted.phase, 'exhausted')
})

test('5b. 排程时 attempts 已达 maxRetries → 直接 exhausted 且不排程', async (t) => {
  const { monitor, timers, continueSession } = createMonitor(t, {
    config: { retryDelayMs: 5, backoffFactor: 1, maxRetries: 1 },
    continueSession: createContinue({ ok: false, error: 'nope' }),
  })
  monitor.toggle('s1', true)

  monitor.observeSessionEvent(session('s1'), turnEndError(1))
  timers.fireNext()
  await flush()
  assert.equal(continueSession.calls.length, 1)
  assert.equal(monitor.getSession('s1').attempts, 1)

  monitor.observeSessionEvent(session('s1'), turnEndError(2))
  const status = monitor.getSession('s1')
  assert.equal(status.phase, 'exhausted')
  assert.equal(status.nextRetryAt, null)
  assert.equal(status.lastError, '已达到最大自动重试次数')
  assert.equal(timers.size, 0)

  timers.fireAll()
  await flush()
  assert.equal(continueSession.calls.length, 1)
})

/* ---------------- 6. 退避延迟序列 ---------------- */

test('6. 退避延迟序列：retryDelayMs=100、backoffFactor=2、maxRetryDelayMs=250 → [100,200,250]', async (t) => {
  const { monitor, timers, clock, continueSession } = createMonitor(t, {
    config: { retryDelayMs: 100, backoffFactor: 2, maxRetryDelayMs: 250, maxRetries: 8 },
    continueSession: createContinue({ ok: false, error: 'boom' }),
  })
  monitor.toggle('s1', true)

  monitor.observeSessionEvent(session('s1'), turnEndError(1))
  assert.deepEqual(timers.delays, [100])
  assert.equal(monitor.getSession('s1').nextRetryAt, clock.value + 100)

  timers.fireNext()
  await flush()
  assert.equal(continueSession.calls.length, 1)
  assert.equal(monitor.getSession('s1').attempts, 1)
  assert.equal(monitor.getSession('s1').nextRetryAt, clock.value + 200)

  timers.fireNext()
  await flush()
  assert.equal(continueSession.calls.length, 2)

  timers.fireNext()
  await flush()
  assert.equal(continueSession.calls.length, 3)

  assert.deepEqual(timers.delays.slice(0, 3), [100, 200, 250])
  assert.ok(timers.delays.slice(3).every((d) => d === 250), '封顶后延迟保持 maxRetryDelayMs')

  // attempt 依次为 1、2、3
  assert.deepEqual(
    continueSession.calls.map((c) => c.ctx.attempt),
    [1, 2, 3],
  )
})

/* ---------------- 7. ok:false 重试并累计 attempts；skipped 不加 attempts ---------------- */

test('7. continueSession 返回 {ok:false} 时会重试并累计 attempts', async (t) => {
  const { monitor, timers, continueSession } = createMonitor(t, {
    config: { retryDelayMs: 5, backoffFactor: 1, maxRetries: 5 },
    continueSession: createContinue({ ok: false, error: 'transport down' }),
  })
  monitor.toggle('s1', true)

  monitor.observeSessionEvent(session('s1'), turnEndError(1))
  timers.fireNext()
  await flush()

  let status = monitor.getSession('s1')
  assert.equal(continueSession.calls.length, 1)
  assert.equal(status.attempts, 1)
  assert.equal(status.restartCount, 0)
  assert.equal(status.lastError, 'transport down')
  assert.equal(status.phase, 'waiting')
  assert.equal(timers.size, 1, '失败后应再排程')

  timers.fireNext()
  await flush()
  status = monitor.getSession('s1')
  assert.equal(continueSession.calls.length, 2)
  assert.equal(status.attempts, 2)
  assert.equal(continueSession.calls[1].ctx.attempt, 2)
})

test('7b. continueSession 返回 {skipped:true} 不加 attempts，phase=idle，不再排程', async (t) => {
  const { monitor, timers, continueSession } = createMonitor(t, {
    continueSession: createContinue({ ok: false, skipped: true, error: 'agent is running' }),
  })
  monitor.toggle('s1', true)

  monitor.observeSessionEvent(session('s1'), turnEndError(1))
  timers.fireNext()
  await flush()

  const status = monitor.getSession('s1')
  assert.equal(continueSession.calls.length, 1)
  assert.equal(status.attempts, 0, 'skipped 不增加 attempts')
  assert.equal(status.restartCount, 0)
  assert.equal(status.phase, 'idle')
  assert.equal(status.lastError, 'agent is running')
  assert.equal(timers.size, 0, 'skipped 不再排程')
})

test('7c. continueSession 返回 {blocked:true} → phase=blocked 且不自动再排程', async (t) => {
  const { monitor, timers, continueSession } = createMonitor(t, {
    continueSession: createContinue({ ok: false, blocked: true, error: 'agent is busy' }),
  })
  monitor.toggle('s1', true)

  monitor.observeSessionEvent(session('s1'), turnEndError(1))
  timers.fireNext()
  await flush()

  const status = monitor.getSession('s1')
  assert.equal(status.phase, 'blocked')
  assert.equal(status.lastError, 'agent is busy')
  assert.equal(status.attempts, 0)
  assert.equal(timers.size, 0)

  // blocked 之后 toggle 开启回到 idle
  const after = monitor.toggle('s1', true)
  assert.equal(after.phase, 'idle')
  assert.equal(after.enabled, true)
})

test('7d. continueSession 抛异常被吞掉并按失败处理（attempts 累计、lastError 为字符串）', async (t) => {
  const { monitor, timers, continueSession } = createMonitor(t, {
    config: { retryDelayMs: 5, backoffFactor: 1, maxRetries: 1 },
    continueSession: createContinue(() => {
      throw new Error('kaboom')
    }),
  })
  monitor.toggle('s1', true)

  monitor.observeSessionEvent(session('s1'), turnEndError(1))
  timers.fireNext()
  await flush()

  const status = monitor.getSession('s1')
  assert.equal(continueSession.calls.length, 1)
  assert.equal(status.attempts, 1)
  assert.equal(typeof status.lastError, 'string')
  assert.match(status.lastError, /kaboom/)
  assert.equal(status.phase, 'exhausted')
  assert.equal(timers.size, 0)
})

/* ---------------- 8. simulateFailure ---------------- */

test('8. simulateFailure：未开启返回 null；开启后自动重启，状态 simulated=true', async (t) => {
  const { monitor, timers, continueSession } = createMonitor(t)

  // 未开启 → null，不排程
  monitor.toggle('s1', false)
  assert.equal(monitor.simulateFailure('s1'), null)
  assert.equal(timers.size, 0)

  // 从未出现的会话：显式关闭后仍为 null
  assert.equal(monitor.simulateFailure('unknown-session'), null)
  assert.equal(timers.size, 0)

  // 开启后模拟失败
  monitor.toggle('s1', true)
  const status = monitor.simulateFailure('s1')
  assert.ok(status, 'enabled 会话应返回 PublicStatus')
  assert.equal(status.sessionId, 's1')
  assert.equal(status.simulated, true)
  assert.equal(status.phase, 'waiting')
  assert.equal(status.lastFailure.kind, 'error')
  assert.equal(status.lastFailure.message, 'DeepSeek Messages transport failed')
  assert.equal(status.lastFailure.code, 'TRANSPORT')
  assert.equal(timers.size, 1)

  timers.fireNext()
  await flush()
  assert.equal(continueSession.calls.length, 1)
  const after = monitor.getSession('s1')
  assert.equal(after.simulated, true)
  assert.equal(after.attempts, 1)
  assert.equal(after.restartCount, 1)
  assert.equal(after.lastFailure.message, 'DeepSeek Messages transport failed')
})

test('8b. simulateFailure 支持自定义 kind/message/code；真实事件到来时 simulated=false', async (t) => {
  const { monitor, timers } = createMonitor(t)
  monitor.toggle('s1', true)

  const status = monitor.simulateFailure('s1', {
    kind: 'interrupted',
    message: 'custom message',
    code: 'CUSTOM',
  })
  assert.equal(status.lastFailure.kind, 'interrupted')
  assert.equal(status.lastFailure.message, 'custom message')
  assert.equal(status.lastFailure.code, 'CUSTOM')
  assert.equal(status.simulated, true)
  assert.equal(timers.size, 1)

  monitor.observeSessionEvent(session('s1'), turnEndError(2))
  const real = monitor.getSession('s1')
  assert.equal(real.simulated, false, '真实事件应清除 simulated 标记')
  assert.equal(real.lastFailure.code, 'TRANSPORT')
  assert.equal(timers.size, 1, '旧定时器应被取消后重新排程')
})

/* ---------------- 9. exportState / loadState 往返 ---------------- */

test('9. exportState/loadState 往返保留 enabled/attempts/restartCount', async (t) => {
  const a = createMonitor(t, {
    config: { retryDelayMs: 5, backoffFactor: 1, maxRetries: 5 },
    continueSession: createContinue({ ok: true }),
  })
  a.monitor.toggle('s1', true)
  a.monitor.observeSessionEvent(session('s1'), turnEndError(1))
  a.timers.fireNext()
  await flush()
  assert.equal(a.monitor.getSession('s1').attempts, 1)
  assert.equal(a.monitor.getSession('s1').restartCount, 1)

  // 显式关闭 → optedOut 条目（v1.1 起导出，用于跨重启记住用户的显式关闭）
  a.monitor.toggle('s2', false)

  const state = a.monitor.exportState()
  assert.equal(state.version, 1)
  assert.ok(state.sessions && typeof state.sessions === 'object')
  assert.deepEqual(Object.keys(state.sessions).sort(), ['s1', 's2'])
  const offEntry = state.sessions.s2
  assert.equal(offEntry.enabled, false)
  assert.equal(offEntry.optedOut, true)
  const entry = state.sessions.s1
  assert.equal(entry.enabled, true)
  assert.equal(entry.attempts, 1)
  assert.equal(entry.restartCount, 1)
  assert.ok(entry.lastFailure)
  assert.equal(entry.lastFailure.message, 'DeepSeek Messages transport failed')

  const b = createMonitor(t)
  b.monitor.loadState(state)
  const restored = b.monitor.getSession('s1')
  assert.ok(restored, 'loadState 应恢复会话记录')
  assert.equal(restored.enabled, true)
  assert.equal(restored.attempts, 1)
  assert.equal(restored.restartCount, 1)
  assert.equal(restored.phase, 'idle')
  assert.equal(restored.lastFailure.message, 'DeepSeek Messages transport failed')
  assert.equal(b.timers.size, 0, 'loadState 不自动排程')
  assert.equal(b.monitor.listSessions().length, 1)

  // loadState 只恢复 enabled 条目（用独立实例，避免与上一次 loadState 的合并语义耦合）
  const c = createMonitor(t)
  c.monitor.loadState({
    version: 1,
    sessions: {
      s3: { enabled: true, attempts: 2, restartCount: 2, lastFailure: null },
      s4: { enabled: false, attempts: 1, restartCount: 1, lastFailure: null },
    },
  })
  assert.equal(c.monitor.isEnabled('s3'), true)
  assert.equal(c.monitor.getSession('s3').attempts, 2)
  assert.equal(c.monitor.getSession('s3').restartCount, 2)
  assert.equal(c.monitor.isEnabled('s4'), false)
  const ids = c.monitor.listSessions().map((s) => s.sessionId)
  assert.deepEqual(ids, ['s3'])
  assert.equal(c.timers.size, 0, 'loadState 不自动排程')
})

test('9b. loadState 非法输入忽略不抛错', (t) => {
  const { monitor } = createMonitor(t)
  for (const bad of [null, undefined, 0, 'x', [], {}, { version: 2, sessions: null }, { sessions: 'nope' }, { sessions: { s1: null } }, { sessions: { s1: 'bad' } }]) {
    assert.doesNotThrow(() => monitor.loadState(bad))
  }
  assert.equal(monitor.listSessions().length, 0)
  assert.equal(monitor.getSession('s1'), undefined)
  assert.doesNotThrow(() => monitor.exportState())
})

/* ---------------- 10. dispose ---------------- */

test('10. dispose 后事件被忽略、定时器被清除', async (t) => {
  const { monitor, timers, continueSession } = createMonitor(t)
  monitor.toggle('s1', true)

  monitor.observeSessionEvent(session('s1'), turnEndError(1))
  assert.equal(timers.size, 1)

  monitor.dispose()
  assert.equal(timers.size, 0, 'dispose 应清除所有定时器')

  const before = JSON.stringify(monitor.getSession('s1'))

  monitor.observeSessionEvent(session('s1'), turnStart(2))
  monitor.observeSessionEvent(session('s1'), turnEndError(2))
  monitor.observeSessionEvent(session('s1'), turnEndCompleted(2))
  monitor.simulateFailure('s1')
  assert.equal(timers.size, 0, 'dispose 后不再排程')
  assert.equal(JSON.stringify(monitor.getSession('s1')), before, 'dispose 后事件被忽略')

  timers.fireAll()
  await flush()
  assert.equal(continueSession.calls.length, 0, 'dispose 后不再调用 continueSession')

  assert.doesNotThrow(() => monitor.dispose())
})

/* ---------------- 补充：restartNow / observeAgentStatus / listSessions / onChange ---------------- */

test('补充1. restartNow：未 enabled 返回 {ok:false,error:"monitor disabled"}；enabled 时忽略 exhausted 立即执行一次', async (t) => {
  const { monitor, timers, continueSession } = createMonitor(t, {
    config: { retryDelayMs: 5, backoffFactor: 1, maxRetries: 1 },
    continueSession: createContinue({ ok: false, error: 'boom' }),
  })

  monitor.toggle('s1', false)
  const disabled = await monitor.restartNow('s1')
  assert.equal(disabled.ok, false)
  assert.equal(disabled.error, 'monitor disabled')
  assert.equal(continueSession.calls.length, 0)

  monitor.toggle('s1', true)
  monitor.observeSessionEvent(session('s1'), turnEndError(1))
  timers.fireNext()
  await flush()
  assert.equal(monitor.getSession('s1').phase, 'exhausted')
  assert.equal(timers.size, 0)

  const result = await monitor.restartNow('s1')
  assert.equal(typeof result, 'object')
  assert.equal(continueSession.calls.length, 2, 'restartNow 忽略 exhausted 限制')
  assert.equal(monitor.getSession('s1').attempts, 2)
})

test('补充1b. restartNow 取消等待中的定时器后立即执行一次', async (t) => {
  const { monitor, timers, continueSession } = createMonitor(t, {
    config: { retryDelayMs: 5, backoffFactor: 1, maxRetries: 5 },
    continueSession: createContinue({ ok: true }),
  })
  monitor.toggle('s1', true)

  monitor.observeSessionEvent(session('s1'), turnEndError(1))
  assert.equal(timers.size, 1)
  assert.equal(monitor.getSession('s1').phase, 'waiting')

  const result = await monitor.restartNow('s1')
  assert.equal(result.ok, true)
  assert.equal(timers.size, 0, 'restartNow 应取消等待中的定时器')
  assert.equal(continueSession.calls.length, 1)
  assert.equal(continueSession.calls[0].ctx.attempt, 1)
  assert.equal(monitor.getSession('s1').attempts, 1)
  assert.equal(monitor.getSession('s1').restartCount, 1)
})

test('补充2. observeAgentStatus：running 取消等待定时器；idle 在仍有定时器时不重复重启', async (t) => {
  const { monitor, timers, continueSession } = createMonitor(t)
  monitor.toggle('s1', true)

  // running + waiting → 取消定时器，phase=running
  monitor.observeSessionEvent(session('s1'), turnEndError(1))
  assert.equal(timers.size, 1)
  assert.equal(monitor.getSession('s1').phase, 'waiting')
  monitor.observeAgentStatus('s1', 'running')
  assert.equal(timers.size, 0)
  assert.equal(monitor.getSession('s1').phase, 'running')
  assert.equal(monitor.getSession('s1').nextRetryAt, null)
  await flush()
  assert.equal(continueSession.calls.length, 0, 'running 状态下不重启')

  // idle + waiting 且定时器仍在 → 不立即重启（由定时器负责）
  monitor.observeSessionEvent(session('s1'), turnEndError(2))
  assert.equal(timers.size, 1)
  assert.equal(monitor.getSession('s1').phase, 'waiting')
  monitor.observeAgentStatus('s1', 'idle')
  await flush()
  assert.equal(continueSession.calls.length, 0, '仍有定时器时 idle 不应立即重启')

  // 定时器照常触发一次
  timers.fireNext()
  await flush()
  assert.equal(continueSession.calls.length, 1)
  assert.equal(monitor.getSession('s1').attempts, 1)

  // phase 非 waiting 时不动作
  monitor.observeAgentStatus('s1', 'idle')
  monitor.observeAgentStatus('s1', 'running')
  await flush()
  assert.equal(continueSession.calls.length, 1)

  // 未开启监控的会话不响应 agent status
  monitor.toggle('s2', false)
  monitor.observeSessionEvent(session('s2'), turnEndError(1))
  assert.equal(timers.size, 0)
  monitor.observeAgentStatus('s2', 'idle')
  await flush()
  assert.equal(continueSession.calls.length, 1)

  // 未知 agent 不抛错
  assert.doesNotThrow(() => monitor.observeAgentStatus('nope', 'idle'))
  assert.doesNotThrow(() => monitor.observeAgentStatus('nope', undefined))
})

test('补充3. listSessions 只返回 enabled 会话并按 updatedAt 降序；getSession 含 disabled', (t) => {
  const clock = createClock()
  const { monitor } = createMonitor(t, { clock })

  assert.deepEqual(monitor.listSessions(), [])
  assert.equal(monitor.getSession('nope'), undefined)

  clock.advance(10)
  monitor.toggle('s1', true)
  clock.advance(10)
  monitor.toggle('s2', true)
  clock.advance(10)
  monitor.toggle('s3', false)

  const list = monitor.listSessions()
  assert.deepEqual(
    list.map((s) => s.sessionId),
    ['s2', 's1'],
  )
  for (const s of list) {
    assert.equal(s.enabled, true)
    assert.equal(typeof s.updatedAt, 'number')
    assert.equal(s.maxRetries, monitor.getConfig().maxRetries)
  }
  assert.ok(list[0].updatedAt >= list[1].updatedAt)

  const disabled = monitor.getSession('s3')
  assert.ok(disabled)
  assert.equal(disabled.enabled, false)
  assert.equal(monitor.isEnabled('s3'), false)
})

test('补充4. onChange 在状态变化后被调用，snapshot 形如 { generatedAt, sessions }', async (t) => {
  const changes = []
  const { monitor, timers } = createMonitor(t, {
    onChange: (snapshot) => changes.push(snapshot),
    continueSession: createContinue({ ok: true }),
  })
  monitor.toggle('s1', true)
  monitor.observeSessionEvent(session('s1'), turnEndError(1))
  timers.fireNext()
  await flush()

  assert.ok(changes.length >= 1, 'onChange 应被调用')
  const snap = changes[changes.length - 1]
  assert.ok(snap && typeof snap === 'object')
  assert.equal(typeof snap.generatedAt, 'number')
  assert.ok('sessions' in snap)
  assert.ok(Array.isArray(snap.sessions), 'snapshot.sessions 应为数组')
  assert.deepEqual(
    snap.sessions.map((s) => s.sessionId),
    ['s1'],
    'snapshot.sessions 只含 enabled 会话',
  )
  assert.equal(snap.sessions[0].enabled, true)
})

test('补充5. turn/start 取消失败定时器并回到 running，nextRetryAt=null', (t) => {
  const { monitor, timers } = createMonitor(t)
  monitor.toggle('s1', true)

  monitor.observeSessionEvent(session('s1'), turnEndError(1))
  assert.equal(timers.size, 1)

  monitor.observeSessionEvent(session('s1'), turnStart(7))
  assert.equal(timers.size, 0, 'turn/start 应取消失败定时器')
  const status = monitor.getSession('s1')
  assert.equal(status.phase, 'running')
  assert.equal(status.lastTurn, 7)
  assert.equal(status.nextRetryAt, null)
  assert.equal(typeof status.lastEventAt, 'number')
})

test('补充6. sessionId 取 session.id ?? session.header.id', (t) => {
  const { monitor, timers } = createMonitor(t)
  monitor.toggle('from-header', true)
  monitor.observeSessionEvent({ header: { id: 'from-header', origin: 'user' } }, turnEndError(1))
  assert.equal(timers.size, 1)
  assert.equal(monitor.getSession('from-header').phase, 'waiting')
})

/* ---------------- 补充：契约细节缺口 ---------------- */

test('补充7. 达到 maxRetries 后 simulateFailure 仍不排程；toggle 关闭再开启会重置失败周期', async (t) => {
  const { monitor, timers, continueSession } = createMonitor(t, {
    config: { retryDelayMs: 5, backoffFactor: 1, maxRetries: 2 },
    continueSession: createContinue({ ok: false, error: 'boom' }),
  })
  monitor.toggle('s1', true)

  // 连续两次失败把 attempts 推到 maxRetries
  monitor.observeSessionEvent(session('s1'), turnEndError(1))
  timers.fireNext()
  await flush()
  monitor.observeSessionEvent(session('s1'), turnEndError(2))
  timers.fireNext()
  await flush()
  assert.equal(continueSession.calls.length, 2)
  assert.equal(monitor.getSession('s1').attempts, 2)
  assert.equal(monitor.getSession('s1').phase, 'exhausted')

  // 已达上限：simulateFailure 仍返回 PublicStatus，但走 exhausted 分支、不排程
  const simulated = monitor.simulateFailure('s1')
  assert.ok(simulated, 'enabled 会话应返回 PublicStatus')
  assert.equal(simulated.simulated, true)
  assert.equal(simulated.phase, 'exhausted')
  assert.equal(simulated.nextRetryAt, null)
  assert.equal(simulated.lastError, '已达到最大自动重试次数')
  assert.equal(timers.size, 0, '已达上限时 simulateFailure 不得排程')

  timers.fireAll()
  await flush()
  assert.equal(continueSession.calls.length, 2, '已达上限时不得再调用 continueSession')

  // toggle 关闭再开启：exhausted → idle，lastError/lastFailure/attempts 重置为新的失败周期
  const off = monitor.toggle('s1', false)
  assert.equal(off.enabled, false)
  assert.equal(off.phase, 'idle')
  const on = monitor.toggle('s1', true)
  assert.equal(on.enabled, true)
  assert.equal(on.phase, 'idle')
  assert.equal(on.lastError, null)
  assert.equal(on.attempts, 0, '重新开启监控应重置 attempts')
  assert.equal(on.lastFailure, null, '重新开启监控应清空上一次失败信息')

  // 因此新的失败事件重新排程，restartNow 可立即执行一次
  monitor.observeSessionEvent(session('s1'), turnEndError(3))
  assert.equal(timers.size, 1, '重新开启后新的失败应重新排程')

  const forced = await monitor.restartNow('s1')
  assert.equal(forced.ok, false)
  assert.equal(continueSession.calls.length, 3, 'restartNow 立即执行一次')
  assert.equal(monitor.getSession('s1').attempts, 1)
  // 再失败一次即达到 maxRetries=2
  timers.fireNext()
  await flush()
  assert.equal(continueSession.calls.length, 4)
  assert.equal(monitor.getSession('s1').phase, 'exhausted')
  assert.equal(timers.size, 0)

  // completed 回合把 attempts 归零后，新的失败重新排程
  monitor.observeSessionEvent(session('s1'), turnEndCompleted(4))
  assert.equal(monitor.getSession('s1').attempts, 0)
  monitor.observeSessionEvent(session('s1'), turnEndError(5))
  assert.equal(timers.size, 1, 'attempts 归零后应重新排程')
})

test('补充8. runRestart 并发保护：phase=restarting 时第二次调用返回 skipped 且不重复调用 continueSession', async (t) => {
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  const continueSession = createContinue(async () => {
    await gate
    return { ok: true, via: 'controller-retry' }
  })
  const { monitor, timers } = createMonitor(t, {
    config: { retryDelayMs: 5, backoffFactor: 1, maxRetries: 5 },
    continueSession,
  })
  monitor.toggle('s1', true)

  monitor.observeSessionEvent(session('s1'), turnEndError(1))
  timers.fireNext()
  await flush()

  assert.equal(continueSession.calls.length, 1)
  assert.equal(monitor.getSession('s1').phase, 'restarting')
  assert.equal(monitor.getSession('s1').nextRetryAt, null)

  const second = await monitor.restartNow('s1')
  assert.equal(second.ok, false)
  assert.equal(second.skipped, true)
  assert.equal(continueSession.calls.length, 1, '并发重启不得重复调用 continueSession')

  release()
  await flush(5)

  const status = monitor.getSession('s1')
  assert.equal(continueSession.calls.length, 1)
  assert.equal(status.attempts, 1)
  assert.equal(status.restartCount, 1)
  assert.equal(status.phase, 'restarting')
  assert.equal(status.lastError, null)
  assert.equal(timers.size, 0)
})

test('补充9. blocked/skipped 缺省 error：blocked → 「自动续跑被阻止」；skipped → lastError=null', async (t) => {
  const blocked = createMonitor(t, { continueSession: createContinue({ ok: false, blocked: true }) })
  blocked.monitor.toggle('s1', true)
  blocked.monitor.observeSessionEvent(session('s1'), turnEndError(1))
  blocked.timers.fireNext()
  await flush()
  const b = blocked.monitor.getSession('s1')
  assert.equal(b.phase, 'blocked')
  assert.equal(b.lastError, '自动续跑被阻止')
  assert.equal(b.attempts, 0)
  assert.equal(blocked.timers.size, 0, 'blocked 不自动再排程')

  const skipped = createMonitor(t, { continueSession: createContinue({ ok: false, skipped: true }) })
  skipped.monitor.toggle('s1', true)
  skipped.monitor.observeSessionEvent(session('s1'), turnEndError(1))
  skipped.timers.fireNext()
  await flush()
  const s = skipped.monitor.getSession('s1')
  assert.equal(s.phase, 'idle')
  assert.equal(s.lastError, null, 'skipped 无 error 时 lastError 为 null')
  assert.equal(s.attempts, 0)
  assert.equal(skipped.timers.size, 0, 'skipped 不再排程')
})

test('补充10. setEnabled 与 toggle 等价：开启返回 PublicStatus，关闭取消等待中的定时器', async (t) => {
  const { monitor, timers, continueSession } = createMonitor(t)

  const on = monitor.setEnabled('s1', true)
  assert.equal(on.sessionId, 's1')
  assert.equal(on.enabled, true)
  assert.equal(on.phase, 'idle')
  assert.equal(monitor.isEnabled('s1'), true)

  monitor.observeSessionEvent(session('s1'), turnEndError(1))
  assert.equal(timers.size, 1)

  const off = monitor.setEnabled('s1', false)
  assert.equal(off.enabled, false)
  assert.equal(off.phase, 'idle')
  assert.equal(off.nextRetryAt, null)
  assert.equal(timers.size, 0, 'setEnabled(false) 应取消定时器')

  timers.fireAll()
  await flush()
  assert.equal(continueSession.calls.length, 0)
})

test('补充11. maxRetries=0：首次失败直接 exhausted，不排程、不调用 continueSession', async (t) => {
  const { monitor, timers, continueSession } = createMonitor(t, {
    config: { retryDelayMs: 5, backoffFactor: 1, maxRetries: 0 },
  })
  assert.equal(monitor.getConfig().maxRetries, 0, 'maxRetries=0 为合法值')

  monitor.toggle('s1', true)
  monitor.observeSessionEvent(session('s1'), turnEndError(1))

  const status = monitor.getSession('s1')
  assert.equal(status.phase, 'exhausted')
  assert.equal(status.nextRetryAt, null)
  assert.equal(status.lastError, '已达到最大自动重试次数')
  assert.equal(status.maxRetries, 0)
  assert.equal(timers.size, 0, 'maxRetries=0 时不排程')

  timers.fireAll()
  await flush()
  assert.equal(continueSession.calls.length, 0)
})

test('补充12. continueSession await 期间收到 turn/start：保持 running、计数且不再排程', async (t) => {
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const continueSession = createContinue(async () => {
    await gate
    return { ok: true, via: 'controller-retry' }
  })
  const { monitor, timers } = createMonitor(t, {
    config: { retryDelayMs: 5, backoffFactor: 1, maxRetries: 3 },
    continueSession,
  })
  monitor.toggle('s1', true)
  monitor.observeSessionEvent(session('s1'), turnEndError(1))
  assert.equal(timers.size, 1)
  timers.fireNext()
  await flush(1)
  assert.equal(monitor.getSession('s1').phase, 'restarting')

  // 宿主接受续跑并立即开启新回合
  monitor.observeSessionEvent(session('s1'), turnStart(2))
  assert.equal(monitor.getSession('s1').phase, 'running')
  release()
  await flush(5)

  const status = monitor.getSession('s1')
  assert.equal(status.phase, 'running', 'await 期间的新回合状态不得被 restarting 覆盖')
  assert.equal(status.attempts, 1)
  assert.equal(status.restartCount, 1)
  assert.equal(timers.size, 0)
})

test('补充13. continueSession await 期间收到新的 turn/end error：保留新排程，不覆盖为 restarting', async (t) => {
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const continueSession = createContinue(async (_sessionId, _ctx, call) => {
    if (call === 1) await gate
    return { ok: true, via: 'controller-retry' }
  })
  const { monitor, timers } = createMonitor(t, {
    config: { retryDelayMs: 5, backoffFactor: 1, maxRetries: 3 },
    continueSession,
  })
  monitor.toggle('s1', true)
  monitor.observeSessionEvent(session('s1'), turnEndError(1))
  assert.equal(timers.size, 1)
  timers.fireNext()
  await flush(1)

  // 第一次续跑请求尚未 await 返回时，新回合已启动并快速失败
  monitor.observeSessionEvent(session('s1'), turnStart(2))
  monitor.observeSessionEvent(session('s1'), turnEndError(2))
  assert.equal(monitor.getSession('s1').phase, 'waiting')
  assert.equal(timers.size, 1)

  release()
  await flush(5)
  const status = monitor.getSession('s1')
  assert.equal(status.phase, 'waiting', '保留新事件建立的 waiting 状态')
  assert.equal(status.attempts, 1)
  assert.equal(status.restartCount, 1)
  assert.equal(timers.size, 1, '新事件排程的定时器不得被清除')

  // 新排程到点后仍能继续执行
  timers.fireNext()
  await flush(5)
  assert.equal(continueSession.calls.length, 2)
  assert.equal(monitor.getSession('s1').attempts, 2)
  assert.equal(monitor.getSession('s1').restartCount, 2)
})

/* ---------------- v1.1：自动监控 + 会话标题 ---------------- */

test('v1.1-1. autoMonitor:true：从未见过的会话收到 turn/end error 自动启用并排程，自动续跑成功', async (t) => {
  const continueSession = createContinue({ ok: true, via: 'controller-retry' })
  const { monitor, timers } = createMonitor(t, {
    config: { autoMonitor: true, retryDelayMs: 5, backoffFactor: 1, maxRetries: 3 },
    continueSession,
  })

  // 从未 toggle 过的会话直接收到失败事件
  monitor.observeSessionEvent(session('s-auto'), turnEndError(1))
  assert.equal(monitor.isEnabled('s-auto'), true, 'autoMonitor 应自动启用')
  assert.equal(timers.size, 1, '自动启用后应进入失败排程')
  const waiting = monitor.getSession('s-auto')
  assert.equal(waiting.phase, 'waiting')
  assert.equal(waiting.lastFailure.kind, 'error')

  timers.fireNext()
  await flush()
  assert.equal(continueSession.calls.length, 1)
  assert.equal(continueSession.calls[0].sessionId, 's-auto')
  assert.equal(continueSession.calls[0].ctx.attempt, 1)
  const status = monitor.getSession('s-auto')
  assert.equal(status.attempts, 1)
  assert.equal(status.restartCount, 1)
})

test('v1.1-2. autoEnable(id, title)：自动启用并保存 title；重复调用不重复排程/不重复通知', (t) => {
  const { monitor, timers, changes } = createMonitor(t, {
    config: { autoMonitor: true, retryDelayMs: 5, backoffFactor: 1, maxRetries: 3 },
  })

  const first = monitor.autoEnable('s1', '测试会话')
  assert.equal(first.enabled, true)
  assert.equal(first.title, '测试会话')
  assert.equal(first.phase, 'idle')
  assert.equal(timers.size, 0)

  // 失败排程后重复 autoEnable：不重置周期、不重复排程、无变化不通知
  monitor.observeSessionEvent(session('s1'), turnEndError(1))
  assert.equal(timers.size, 1)
  const notificationsBefore = changes.length
  const again = monitor.autoEnable('s1', '测试会话')
  assert.equal(again.enabled, true)
  assert.equal(again.title, '测试会话')
  assert.equal(again.phase, 'waiting', '已启用会话的 phase 不被 autoEnable 重置')
  assert.equal(timers.size, 1, '重复 autoEnable 不取消也不重复排程')
  assert.equal(changes.length, notificationsBefore, '无实际变化时不通知')

  // 标题变化会更新并通知，但不动定时器
  const renamed = monitor.autoEnable('s1', '新标题')
  assert.equal(renamed.title, '新标题')
  assert.ok(changes.length > notificationsBefore, 'title 变化应通知')
  assert.equal(timers.size, 1)
})

test('v1.1-3. session/title 事件更新 title 且不改变 phase/定时器；autoMonitor:false 时只更新已存在记录', (t) => {
  // autoMonitor: true
  {
    const { monitor, timers } = createMonitor(t, {
      config: { autoMonitor: true, retryDelayMs: 5, backoffFactor: 1, maxRetries: 3 },
    })
    monitor.autoEnable('s1')
    monitor.observeSessionEvent(session('s1'), turnEndError(1))
    assert.equal(timers.size, 1)
    assert.equal(monitor.getSession('s1').phase, 'waiting')

    monitor.observeSessionEvent(session('s1'), { type: 'session/title', data: { title: '  标题A  ' } })
    const status = monitor.getSession('s1')
    assert.equal(status.title, '标题A', 'title 应 trim')
    assert.equal(status.phase, 'waiting', 'title 事件不改变 phase')
    assert.equal(status.lastTurn, null, 'title 事件不改变 lastTurn')
    assert.equal(timers.size, 1, 'title 事件不取消定时器')

    monitor.observeSessionEvent(session('s1'), { type: 'session/title', data: { title: '   ' } })
    assert.equal(monitor.getSession('s1').title, '标题A', '空白标题忽略')

    monitor.observeSessionEvent(session('s-fresh'), { type: 'session/title', data: { title: '新会话' } })
    assert.equal(monitor.isEnabled('s-fresh'), true, 'autoMonitor 下 title 事件自动启用新会话')
    assert.equal(monitor.getSession('s-fresh').title, '新会话')
    assert.equal(monitor.getSession('s-fresh').phase, 'idle')
  }
  // autoMonitor: false（旧行为）：title 只更新已存在记录，不启用新会话
  {
    const { monitor } = createMonitor(t)
    monitor.toggle('s1', true)
    monitor.observeSessionEvent(session('s1'), { type: 'session/title', data: { title: '旧模式标题' } })
    assert.equal(monitor.getSession('s1').title, '旧模式标题')
    assert.equal(monitor.isEnabled('s1'), true)

    monitor.observeSessionEvent(session('s-unknown'), { type: 'session/title', data: { title: '不该出现' } })
    assert.equal(monitor.getSession('s-unknown'), undefined, 'autoMonitor:false 时未知会话不创建记录')
  }
})

test('v1.1-4. toggle(id,false) 置 optedOut：后续事件被忽略、autoEnable 不重新启用；toggle(id,true) 清除 optedOut 并重置失败周期', async (t) => {
  const { monitor, timers, continueSession } = createMonitor(t, {
    config: { autoMonitor: true, retryDelayMs: 5, backoffFactor: 1, maxRetries: 3 },
  })
  monitor.autoEnable('s1', '标题')
  monitor.observeSessionEvent(session('s1'), turnEndError(1))
  assert.equal(timers.size, 1)

  const off = monitor.toggle('s1', false)
  assert.equal(off.enabled, false)
  assert.equal(timers.size, 0, '关闭应取消定时器')

  // 后续事件全部被忽略（含失败事件）
  monitor.observeSessionEvent(session('s1'), turnStart(2))
  monitor.observeSessionEvent(session('s1'), turnEndError(2))
  assert.equal(timers.size, 0, 'optedOut 会话的失败事件不排程')
  const idle = monitor.getSession('s1')
  assert.equal(idle.enabled, false)
  assert.equal(idle.phase, 'idle')

  // autoEnable 不重新启用，但同步 title
  const notBack = monitor.autoEnable('s1', '标题2')
  assert.equal(notBack.enabled, false, 'optedOut 不被 autoEnable 重新启用')
  assert.equal(notBack.title, '标题2', '但 title 会同步')
  assert.equal(timers.size, 0)

  timers.fireAll()
  await flush()
  assert.equal(continueSession.calls.length, 0, 'optedOut 会话不重启')

  // toggle(true) 清除 optedOut 并重置失败周期
  const back = monitor.toggle('s1', true)
  assert.equal(back.enabled, true)
  assert.equal(back.phase, 'idle')
  assert.equal(back.attempts, 0)
  assert.equal(back.lastFailure, null)
  assert.equal(back.title, '标题2', 'toggle 不清除 title')

  // 重新开启后事件恢复正常处理
  monitor.observeSessionEvent(session('s1'), turnEndError(3))
  assert.equal(timers.size, 1, '重新开启后失败事件恢复排程')
})

test('v1.1-5. exportState/loadState 往返保留 title/optedOut；optedOut 会话加载后保持 disabled 且不被事件重新启用', async (t) => {
  const src = createMonitor(t, {
    config: { autoMonitor: true, retryDelayMs: 5, backoffFactor: 1, maxRetries: 3 },
    continueSession: createContinue({ ok: true }),
  })
  src.monitor.autoEnable('s1', '标题一')
  src.monitor.autoEnable('s2', '标题二')
  src.monitor.autoEnable('s3', '标题三')
  src.monitor.toggle('s2', false) // 显式关闭 → optedOut
  src.monitor.observeSessionEvent(session('s1'), turnEndError(1))
  src.timers.fireNext()
  await flush()
  assert.equal(src.monitor.getSession('s1').attempts, 1)

  const state = src.monitor.exportState()
  assert.equal(state.version, 1)
  assert.deepEqual(Object.keys(state.sessions).sort(), ['s1', 's2', 's3'])
  assert.equal(state.sessions.s1.enabled, true)
  assert.equal(state.sessions.s1.title, '标题一')
  assert.equal(state.sessions.s1.attempts, 1)
  assert.equal(state.sessions.s2.enabled, false)
  assert.equal(state.sessions.s2.optedOut, true)
  assert.equal(state.sessions.s2.title, '标题二')
  assert.equal(state.sessions.s3.enabled, true)
  assert.equal(state.sessions.s3.title, '标题三')

  const dst = createMonitor(t, {
    config: { autoMonitor: true, retryDelayMs: 5, backoffFactor: 1, maxRetries: 3 },
  })
  dst.monitor.loadState(state)
  assert.equal(dst.monitor.isEnabled('s1'), true)
  assert.equal(dst.monitor.getSession('s1').title, '标题一')
  assert.equal(dst.monitor.getSession('s1').attempts, 1)
  assert.equal(dst.monitor.isEnabled('s2'), false)
  assert.equal(dst.monitor.getSession('s2').title, '标题二')
  assert.equal(dst.monitor.isEnabled('s3'), true)
  assert.equal(dst.monitor.getSession('s3').title, '标题三')
  assert.equal(dst.timers.size, 0, 'loadState 不自动排程')

  // optedOut 会话在 autoMonitor 下不被事件重新启用
  dst.monitor.observeSessionEvent(session('s2'), turnEndError(9))
  assert.equal(dst.timers.size, 0, 'optedOut 会话不排程')
  assert.equal(dst.monitor.isEnabled('s2'), false)
  assert.equal(dst.monitor.getSession('s2').phase, 'idle')

  // 非 optedOut 的启用会话不受影响
  dst.monitor.observeSessionEvent(session('s1'), turnEndError(2))
  assert.equal(dst.timers.size, 1)
})

test('v1.1-6. autoMonitor:false：未开启会话不被事件自动启用（旧行为回归）', async (t) => {
  const { monitor, timers, continueSession } = createMonitor(t, {
    config: { retryDelayMs: 5, backoffFactor: 1, maxRetries: 3 },
  })
  assert.equal(monitor.getConfig().autoMonitor, false)

  monitor.observeSessionEvent(session('s1'), turnEndError(1))
  assert.equal(monitor.getSession('s1'), undefined, '未知会话不创建记录')
  assert.equal(timers.size, 0)

  timers.fireAll()
  await flush()
  assert.equal(continueSession.calls.length, 0)

  // 手动开启后一切照旧
  monitor.toggle('s1', true)
  monitor.observeSessionEvent(session('s1'), turnEndError(2))
  assert.equal(timers.size, 1)
  assert.equal(monitor.getSession('s1').phase, 'waiting')
})

test('v1.1-7. setSessionTitle：记录存在更新 title；autoMonitor:false 且记录不存在返回 undefined；autoMonitor:true 等同 autoEnable', (t) => {
  // autoMonitor: false
  {
    const { monitor } = createMonitor(t)
    assert.equal(monitor.setSessionTitle('s1', '标题'), undefined, '未知会话 + autoMonitor:false → undefined')
    assert.equal(monitor.getSession('s1'), undefined)
    monitor.toggle('s1', true)
    const updated = monitor.setSessionTitle('s1', '  新标题  ')
    assert.equal(updated.title, '新标题')
    assert.equal(monitor.setSessionTitle('s1', '   ').title, '新标题', '空白标题忽略')
    assert.equal(monitor.setSessionTitle('s1', 42).title, '新标题', '非字符串忽略')
  }
  // autoMonitor: true
  {
    const { monitor } = createMonitor(t, { config: { autoMonitor: true } })
    const created = monitor.setSessionTitle('s-new', '自动标题')
    assert.equal(created.enabled, true, 'autoMonitor:true 时未知会话等同 autoEnable')
    assert.equal(created.title, '自动标题')
    assert.equal(monitor.isEnabled('s-new'), true)
  }
})

test('v1.1-8. DEFAULT_CONFIG.autoMonitor 默认 false；非布尔 true 的配置值视为关闭', (t) => {
  assert.equal(DEFAULT_CONFIG.autoMonitor, false)
  const { monitor } = createMonitor(t, { config: { autoMonitor: 'yes' } })
  assert.equal(monitor.getConfig().autoMonitor, false, '非布尔 true 视为关闭')

  const enabled = createMonitor(t, { config: { autoMonitor: true } })
  assert.equal(enabled.monitor.getConfig().autoMonitor, true)
})
