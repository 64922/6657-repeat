import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createEngine } from '../lib/engine.mjs'
import { writeJsonAtomic } from '../lib/home.mjs'
import { isDue, nextDueAt, nextWakeAt, pauseFromResult } from '../lib/scheduler.mjs'
import { emptyState, normalizeState } from '../lib/state.mjs'
import { apply, Config } from '../index.js'

const NOW = Date.parse('2026-12-03T12:00:00.000Z')
const HOUR = 3600_000
const CONFIG = { autoEnabled: true, intervalHours: 6, dailyLimit: 3, lookbackHours: 72, dshHome: '' }

/** 只改 auto 字段的 state 副本；其余形状与真实状态一致。 */
function autoState(patch = {}) {
  const state = emptyState()
  Object.assign(state.auto, patch)
  return state
}

function resultOf(overrides = {}) {
  return {
    mode: 'auto',
    startedAt: NOW,
    finishedAt: NOW,
    outcome: 'none',
    examined: { videos: 0, roots: 0, threads: 0, candidates: 0 },
    chosen: null,
    modelSkipped: [],
    reason: '没有合格楼',
    error: null,
    send: null,
    nextDueAt: null,
    ...overrides,
  }
}

/** 假 engine 依赖：runRound 立即返回脚本结果，persist 只记录快照。 */
function harness({ config = { ...CONFIG }, state = emptyState(), script = () => resultOf(), getConfig, now = () => NOW } = {}) {
  const calls = { runs: 0 }
  const persisted = []
  const runRound = async () => {
    calls.runs += 1
    return script()
  }
  const engine = createEngine({
    getConfig: getConfig ?? (() => config),
    state,
    persist: async (snapshot) => { persisted.push(snapshot) },
    makeDeps: async () => ({}),
    runRound,
    maintainPending: async () => ({ confirmed: [], released: [], errors: [] }),
    now,
  })
  return { engine, state, config, calls, persisted }
}

async function until(predicate, label = '条件', timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    assert.ok(Date.now() < deadline, `等待超时：${label}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

test('nextDueAt：基准是「上次检查开始时间 ?? 开启时间」+ 间隔；都没有时返回 null', () => {
  assert.equal(nextDueAt({ lastCheckStartedAt: null, intervalHours: 6 }), null)
  assert.equal(nextDueAt({ lastCheckStartedAt: undefined, intervalHours: 6 }), null)
  assert.equal(nextDueAt({ lastCheckStartedAt: NOW, intervalHours: 6 }), NOW + 6 * HOUR)
  // 修改间隔后由派生计算自动生效，不需要写回 state。
  assert.equal(nextDueAt({ lastCheckStartedAt: NOW, intervalHours: 2 }), NOW + 2 * HOUR)
  // 首次开启还没有上次检查：基准是开启时间，不是「立即」。
  assert.equal(nextDueAt({ enabledAt: NOW, intervalHours: 6 }), NOW + 6 * HOUR)
  assert.equal(nextDueAt({ lastCheckStartedAt: null, enabledAt: NOW, intervalHours: 2 }), NOW + 2 * HOUR)
  // 有上次检查时开启时间只作历史记录，不再参与到期计算。
  assert.equal(nextDueAt({ lastCheckStartedAt: NOW, enabledAt: NOW - 10 * HOUR, intervalHours: 6 }), NOW + 6 * HOUR)
  // 非法间隔没有到期时间；配置层会保证正整数，这里只防御坏值。
  assert.equal(nextDueAt({ lastCheckStartedAt: NOW, intervalHours: 0 }), null)
  assert.equal(nextDueAt({ lastCheckStartedAt: NOW, intervalHours: 'x' }), null)
})

test('isDue：未到点/恰好到点/过期；改小间隔立即到期', () => {
  // 没有开启时间也没有检查时间的历史状态（v1 之前）才退回「立即到期」。
  assert.equal(isDue({ state: autoState(), config: CONFIG, now: NOW }), true)

  // 上次开始于 1 小时前、间隔 6 小时：还差 5 小时。
  assert.equal(isDue({ state: autoState({ lastCheckStartedAt: NOW - HOUR }), config: CONFIG, now: NOW }), false)
  // 恰好到点也算到期。
  assert.equal(isDue({ state: autoState({ lastCheckStartedAt: NOW - 6 * HOUR }), config: CONFIG, now: NOW }), true)
  // 休眠/重启后已过期多个周期：一样只算一次到期。
  assert.equal(isDue({ state: autoState({ lastCheckStartedAt: NOW - 48 * HOUR }), config: CONFIG, now: NOW }), true)
  // 间隔从 6 改成 1：1 小时前的检查立即到期。
  assert.equal(isDue({
    state: autoState({ lastCheckStartedAt: NOW - HOUR }),
    config: { ...CONFIG, intervalHours: 1 },
    now: NOW,
  }), true)
})

test('首次开启：按开启时间 + 间隔到期，不在开启瞬间到期；重启后仍按原计划', () => {
  const firstEnabled = autoState({ enabledAt: NOW })
  assert.equal(isDue({ state: firstEnabled, config: CONFIG, now: NOW }), false)
  assert.equal(isDue({ state: firstEnabled, config: CONFIG, now: NOW + 6 * HOUR - 1 }), false)
  assert.equal(isDue({ state: firstEnabled, config: CONFIG, now: NOW + 6 * HOUR }), true)
  assert.equal(nextWakeAt({ state: firstEnabled, config: CONFIG }), NOW + 6 * HOUR)

  // 重启后只剩已落盘的 enabledAt：计划时间不变，不会因为重启提前跑。
  const restarted = autoState({ enabledAt: NOW - 5 * HOUR, nextDueAt: null })
  assert.equal(isDue({ state: restarted, config: CONFIG, now: NOW }), false)
  assert.equal(nextWakeAt({ state: restarted, config: CONFIG }), NOW + HOUR)
  assert.equal(isDue({ state: restarted, config: CONFIG, now: NOW + HOUR }), true)

  // 上次检查开始时间优先于开启时间。
  assert.equal(isDue({
    state: autoState({ enabledAt: NOW - 10 * HOUR, lastCheckStartedAt: NOW - HOUR }),
    config: CONFIG,
    now: NOW,
  }), false)
})

test('首次开启的计划时刻到达后，checkDue 才启动第一轮', async () => {
  const clock = { current: NOW }
  const h = harness({ state: autoState(), now: () => clock.current })
  await h.engine.syncConfig({
    before: { ...CONFIG, autoEnabled: false },
    after: CONFIG,
  })
  assert.equal(h.state.auto.enabledAt, NOW)
  assert.equal(h.state.auto.nextDueAt, NOW + 6 * HOUR)

  assert.equal(h.engine.checkDue(NOW + HOUR).started, false)
  assert.equal(h.calls.runs, 0)

  clock.current = NOW + 6 * HOUR
  assert.equal(h.engine.checkDue(clock.current).started, true)
  await until(() => h.state.running === null, '计划时刻的第一轮')
  assert.equal(h.calls.runs, 1)
  assert.equal(h.state.auto.lastCheckStartedAt, NOW + 6 * HOUR)
  assert.equal(h.state.auto.nextDueAt, NOW + 12 * HOUR)
})

test('isDue：暂停或平台等待未到时都不到期（哪怕已经错过多个周期）', () => {
  const paused = autoState({
    lastCheckStartedAt: NOW - 48 * HOUR,
    paused: { kind: 'login-expired', reason: '登录已过期，请重新扫码', at: NOW - HOUR },
  })
  assert.equal(isDue({ state: paused, config: CONFIG, now: NOW }), false)

  assert.equal(isDue({
    state: autoState({ lastCheckStartedAt: NOW - 48 * HOUR, notBefore: NOW + HOUR }),
    config: CONFIG,
    now: NOW,
  }), false)
  // 等待时间恰好到了就可以跑。
  assert.equal(isDue({
    state: autoState({ lastCheckStartedAt: NOW - 48 * HOUR, notBefore: NOW }),
    config: CONFIG,
    now: NOW,
  }), true)
  // 过去的 notBefore 不挡路。
  assert.equal(isDue({
    state: autoState({ lastCheckStartedAt: NOW - 7 * HOUR, notBefore: NOW - HOUR }),
    config: CONFIG,
    now: NOW,
  }), true)
})

test('nextWakeAt：取 nextDue 与 notBefore 的较晚者；从未检查且无等待时为 null', () => {
  assert.equal(nextWakeAt({ state: autoState(), config: CONFIG, now: NOW }), null)
  // 到期 NOW+1h，等待只到 NOW-2h：下次唤醒仍是到期时间。
  assert.equal(nextWakeAt({
    state: autoState({ lastCheckStartedAt: NOW - 5 * HOUR, notBefore: NOW - 2 * HOUR }),
    config: CONFIG,
    now: NOW,
  }), NOW + HOUR)
  // 平台要求等待更久：以等待时间为准。
  assert.equal(nextWakeAt({
    state: autoState({ lastCheckStartedAt: NOW - 7 * HOUR, notBefore: NOW + 30 * 60_000 }),
    config: CONFIG,
    now: NOW,
  }), NOW + 30 * 60_000)
})

test('pauseFromResult：auth / verification 暂停，rate-limit 与 unknown 不暂停', () => {
  const paused = (error) => pauseFromResult({ mode: 'auto', outcome: 'error', error }, NOW)

  assert.deepEqual(
    paused({ kind: 'auth', code: -101, message: '登录已过期，请重新扫码', at: NOW - 1 }),
    { kind: 'login-expired', reason: '登录已过期，请重新扫码', at: NOW - 1 },
  )
  // 账号不一致（运行中换号 / 扫码错号）不能按「登录过期」处理，恢复条件不同。
  assert.deepEqual(
    paused({ kind: 'auth', code: 'ACCOUNT_MISMATCH', message: '登录账号与绑定账号不一致', at: NOW }),
    { kind: 'wrong-account', reason: '登录账号与绑定账号不一致', at: NOW },
  )
  assert.equal(paused({ kind: 'auth', code: 'ACCOUNT_CHANGED', message: '账号变了' }).kind, 'wrong-account')
  assert.deepEqual(
    paused({ kind: 'verification', code: -352, message: '需要人工验证', at: NOW }),
    { kind: 'verification', reason: '需要人工验证', at: NOW },
  )
  // 缺 at 时用调用方的 now。
  assert.equal(paused({ kind: 'auth', code: -101, message: '未登录' }).at, NOW)

  assert.equal(paused({ kind: 'rate-limit', code: -412, message: '请求被拦截', retryAfterMs: 60_000 }), null)
  assert.equal(paused({ kind: 'unknown', code: 'TIMEOUT', message: '请求超时' }), null)
  // 只读轮的 error 同样可映射（暂停属于 engine 的自动调度状态，与轮次模式无关）。
  assert.equal(pauseFromResult({ outcome: 'error', error: { kind: 'auth', code: -101, message: 'x', at: NOW } }, NOW).kind, 'login-expired')
  // 无错误 / 空结果 / 直接把 RoundError 传进来都能处理。
  assert.equal(pauseFromResult({ outcome: 'none', error: null }, NOW), null)
  assert.equal(pauseFromResult(null, NOW), null)
  assert.equal(pauseFromResult({ kind: 'auth', code: -101, message: 'x', at: NOW }, NOW).kind, 'login-expired')
})

test('engine.checkDue：未启用 / 未到期 / 暂停 / 到期启动，运行中只返回快照', async () => {
  const off = harness({ config: { ...CONFIG, autoEnabled: false } })
  assert.deepEqual(off.engine.checkDue(NOW), { started: false, reason: '未启用' })
  assert.equal(off.calls.runs, 0)

  // 首次开启：只给出计划时间，不在开启瞬间跑第一轮。
  const firstEnabled = harness({ state: autoState({ enabledAt: NOW }) })
  const planned = firstEnabled.engine.checkDue(NOW)
  assert.equal(planned.started, false)
  assert.equal(planned.nextDueAt, NOW + 6 * HOUR)
  assert.equal(firstEnabled.calls.runs, 0)

  const notYet = harness({ state: autoState({ lastCheckStartedAt: NOW - HOUR }) })
  const waiting = notYet.engine.checkDue(NOW)
  assert.equal(waiting.started, false)
  assert.equal(waiting.nextDueAt, NOW + 5 * HOUR)
  assert.equal(notYet.calls.runs, 0)

  const pausedState = autoState({ paused: { kind: 'login-expired', reason: '登录已过期，请重新扫码', at: NOW - HOUR } })
  const paused = harness({ state: pausedState })
  const blocked = paused.engine.checkDue(NOW)
  assert.equal(blocked.started, false)
  assert.deepEqual(blocked.paused, pausedState.auto.paused)
  assert.equal(paused.calls.runs, 0)

  // 到期：启动一轮 auto，不等它结束；同一时刻再 checkDue 只能拿到运行快照。
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const running = harness({ script: async () => { await gate; return resultOf() } })
  assert.deepEqual(running.engine.checkDue(NOW), { started: true, mode: 'auto' })
  assert.equal(running.state.running.mode, 'auto')
  assert.equal(running.engine.checkDue(NOW).started, false)
  assert.equal(running.engine.checkDue(NOW).running.mode, 'auto')
  release()
  await until(() => running.state.running === null, '自动轮结束')
  assert.equal(running.calls.runs, 1)
})

test('错过多个周期只补一次：过期多轮只启动一轮，结束后的 nextDueAt 在未来', async () => {
  const h = harness({ state: autoState({ lastCheckStartedAt: NOW - 48 * HOUR }) })
  assert.equal(h.engine.checkDue(NOW).started, true)
  await until(() => h.state.running === null, '自动轮结束')

  assert.equal(h.calls.runs, 1)
  assert.equal(h.state.auto.lastCheckStartedAt, NOW)
  assert.equal(h.state.auto.nextDueAt, NOW + 6 * HOUR)

  const again = h.engine.checkDue(NOW)
  assert.equal(again.started, false)
  assert.equal(again.nextDueAt, NOW + 6 * HOUR)
  assert.equal(h.calls.runs, 1)
})

test('checkDue 启动失败不抛错，把错误放进返回值', () => {
  // 配置在「到期判断」与「真正启动」之间被关闭：start('auto') 的门禁拒绝，checkDue 不能抛。
  let reads = 0
  const getConfig = () => {
    reads += 1
    return { ...CONFIG, autoEnabled: reads <= 1 }
  }
  const h = harness({ getConfig })
  const result = h.engine.checkDue(NOW)
  assert.equal(result.started, false)
  assert.match(result.error, /请先启用自动跟楼/)
  assert.equal(h.calls.runs, 0)
})

test('自动轮错误映射：auth→登录过期、错号→账号不一致、需验证→人工验证；限流+等待只设 notBefore', async () => {
  const cases = [
    // [错误, 期望 paused.kind, 期望 notBefore]
    [{ kind: 'auth', code: -101, message: '登录已过期，请重新扫码', at: NOW }, 'login-expired', null],
    [{ kind: 'auth', code: 'ACCOUNT_MISMATCH', message: '登录账号与绑定账号不一致', at: NOW }, 'wrong-account', null],
    [{ kind: 'verification', code: -352, message: '需要人工验证', at: NOW }, 'verification', null],
    [{ kind: 'rate-limit', code: -412, message: '请求被拦截', retryAfterMs: 90_000, at: NOW }, null, NOW + 90_000],
    [{ kind: 'rate-limit', code: -509, message: '请求过于频繁', at: NOW }, null, null],
    [{ kind: 'unknown', code: 'TIMEOUT', message: '请求超时', at: NOW }, null, null],
  ]
  for (const [error, kind, notBefore] of cases) {
    const h = harness({ script: () => resultOf({ outcome: 'error', reason: error.message, error }) })
    await h.engine.start('auto', { wait: true })
    assert.equal(h.state.auto.paused === null ? null : h.state.auto.paused.kind, kind, `暂停映射：${error.code}`)
    if (kind) assert.equal(h.state.auto.paused.reason, error.message)
    assert.equal(h.state.auto.notBefore, notBefore, `平台等待：${error.code}`)
    assert.equal(h.state.auto.lastCheckStartedAt, NOW)
  }
})

test('只读试跑不影响自动计划：不改 lastCheckStartedAt/nextDueAt，也不设 notBefore', async () => {
  const state = autoState({ lastCheckStartedAt: NOW - 7 * HOUR, nextDueAt: NOW - HOUR })
  const h = harness({
    state,
    script: () => resultOf({
      mode: 'readonly',
      outcome: 'error',
      error: { kind: 'rate-limit', code: -412, message: '请求被拦截', retryAfterMs: 60_000, at: NOW },
    }),
  })
  await h.engine.start('readonly', { wait: true })

  assert.equal(state.auto.lastCheckStartedAt, NOW - 7 * HOUR)
  assert.equal(state.auto.nextDueAt, NOW - HOUR)
  assert.equal(state.auto.notBefore, null)
  assert.equal(state.results.lastTrial.error.kind, 'rate-limit')
  assert.equal(state.results.lastAuto, null)
})

test('onLoginVerified：同 UID 清除暂停与等待，不同 UID 保持账号不一致暂停', async () => {
  const state = autoState({
    paused: { kind: 'login-expired', reason: '登录已过期，请重新扫码', at: NOW - 1000 },
    notBefore: NOW + HOUR,
  })
  state.login = { boundUid: '42', nickname: '专用号', lastVerifiedAt: NOW - 1000, status: 'expired' }
  const h = harness({ state })

  assert.deepEqual(await h.engine.onLoginVerified({ uid: '42', nickname: '专用号' }), { resumed: true })
  assert.equal(state.auto.paused, null)
  assert.equal(state.auto.notBefore, null)

  // 错号暂停也要能被同一 UID 的重新登录解除；数字 UID 按字符串比较。
  state.auto.paused = { kind: 'wrong-account', reason: '扫码账号与绑定账号不一致', at: NOW }
  assert.deepEqual(await h.engine.onLoginVerified({ uid: 42, nickname: '专用号' }), { resumed: true })
  assert.equal(state.auto.paused, null)

  const mismatch = await h.engine.onLoginVerified({ uid: '99', nickname: '别的号' })
  assert.equal(mismatch.resumed, false)
  assert.equal(state.auto.paused.kind, 'wrong-account')
  assert.equal(state.auto.paused.reason, '扫码账号与绑定账号不一致')
  assert.ok(h.persisted.length >= 3)

  // 平台要求的人工验证不能靠重新扫码绕过：同 UID 登录也不清这个暂停，仍需 /resume。
  state.auto.paused = { kind: 'verification', reason: '需要人工验证', at: NOW }
  state.auto.notBefore = NOW + HOUR
  const blocked = await h.engine.onLoginVerified({ uid: '42', nickname: '专用号' })
  assert.equal(blocked.resumed, false)
  assert.equal(state.auto.paused.kind, 'verification')
  assert.equal(state.auto.notBefore, NOW + HOUR)
})

test('resume：只清 paused（保留平台等待 notBefore）', async () => {
  const state = autoState({
    paused: { kind: 'verification', reason: '需要人工验证', at: NOW },
    notBefore: NOW + HOUR,
  })
  const h = harness({ state })
  assert.equal((await h.engine.resume()).ok, true)
  assert.equal(state.auto.paused, null)
  assert.equal(state.auto.notBefore, NOW + HOUR)
})

test('engine.start：暂停时 auto 被拒绝，错误里带暂停原因（/run 直接显示）', async () => {
  const state = autoState({ paused: { kind: 'verification', reason: '需要人工验证', at: NOW } })
  const h = harness({ state })
  const result = h.engine.start('auto')
  assert.equal(result.started, false)
  assert.match(result.error, /需要人工验证/)
  // 只读试跑不受暂停影响。
  assert.equal(h.engine.start('readonly').started, true)
  await until(() => state.running === null, '只读试跑结束')
  assert.equal(h.calls.runs, 1)
})

test('state.normalizeState 容错读取 auto.notBefore：缺字段/坏值回 null，旧 state 可读', () => {
  assert.equal(emptyState().auto.notBefore, null)
  assert.equal(normalizeState({}).auto.notBefore, null)
  assert.equal(normalizeState({ auto: { lastCheckStartedAt: NOW } }).auto.notBefore, null)
  assert.equal(normalizeState({ auto: { notBefore: NOW + HOUR } }).auto.notBefore, NOW + HOUR)
  assert.equal(normalizeState({ auto: { notBefore: 'nope' } }).auto.notBefore, null)
  assert.equal(normalizeState({ auto: { notBefore: '' } }).auto.notBefore, null)
  // 旧 state 的其余字段照旧可读。
  assert.equal(normalizeState({ auto: { lastCheckStartedAt: NOW, paused: { kind: 'login-expired', reason: 'x', at: 1 } } }).auto.paused.kind, 'login-expired')
})

test('/config 首次开启：只写计划时间，不立即检查；改间隔重算、关闭清计划保留开启时间', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'repeat-first-enable-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const timers = []
  const registered = []
  const disposers = []
  let revision = 0
  const settings = {
    describe: () => [{ ns: 'repeat-review', revision }],
    async update() { revision += 1 },
    configure: () => () => {},
  }
  const configEditor = { entries: () => [{ options: { id: 'repeat-review', name: 'dsh-6657-repeat' } }] }
  const connection = {
    fetch: {
      register(route) {
        registered.push(route)
        return async () => {}
      },
    },
  }
  const ctx = {
    get(name) {
      if (name === 'dshHomePath') return () => root
      if (name === 'settings') return settings
      if (name === 'configEditor') return configEditor
      if (name === 'connection') return connection
      return undefined
    },
    inject(deps, callback) {
      for (const dep of deps) {
        if (dep === 'connection') callback({ connection, effect: (fn) => { disposers.push(fn()) } })
        if (dep === 'settings') callback({ settings, effect: (fn) => { disposers.push(fn()) } })
      }
    },
    effect: (fn) => { disposers.push(fn()) },
    interval: (callback, ms) => {
      timers.push({ callback, ms })
      return () => {}
    },
    tools: { register: () => {} },
    logger: { info() {}, warn() {} },
    fiber: {},
  }
  t.after(() => {
    for (const dispose of disposers) {
      const cleanup = typeof dispose === 'function' ? dispose() : null
      if (cleanup && typeof cleanup.then === 'function') cleanup.catch(() => {})
    }
  })

  // 初始关闭：启动 tick 不会起自动轮。
  apply(ctx, Config({ dshHome: root, autoEnabled: false }))
  assert.deepEqual(timers.map((timer) => timer.ms), [60_000])
  const file = join(root, '6657-repeat', 'state.json')
  const readState = () => {
    try {
      return JSON.parse(readFileSync(file, 'utf8'))
    } catch {
      return null
    }
  }
  const post = async (body) => {
    const route = registered.find((item) => item.path === '/api/6657-repeat/config')
    assert.ok(route, '缺少 /config 路由')
    const response = await route.fetch(new Request('http://127.0.0.1/api/6657-repeat/config', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }))
    return response.json()
  }

  // 首次开启：写 enabledAt = now 与 enabledAt + 6 小时的计划；不启动任何一轮。
  const saved = await post({ autoEnabled: true })
  assert.equal(saved.ok, true)
  assert.equal(saved.config.autoEnabled, true)
  let state = readState()
  const enabledAt = state.auto.enabledAt
  assert.ok(Math.abs(Date.now() - enabledAt) < 10_000, '开启时间应写进状态')
  assert.equal(state.auto.nextDueAt, enabledAt + 6 * HOUR)
  assert.equal(state.auto.lastCheckStartedAt, null)
  assert.equal(state.auto.lastOutcome, null)
  assert.equal(state.results.lastAuto, null, '首次开启不能立即跑一轮')

  // 定时 tick 到点前不启动；保存配置本身也不启动。
  timers[0].callback()
  await new Promise((resolve) => setTimeout(resolve, 30))
  state = readState()
  assert.equal(state.auto.lastCheckStartedAt, null)
  assert.equal(state.results.lastAuto, null)
  // 全程没有依赖 60 秒定时器起跑，也没有额外注册别的定时器。
  assert.equal(timers.length, 1)

  // 改间隔：计划按新间隔从「上次检查 ?? 开启时间」重算。
  const shorter = await post({ intervalHours: 2 })
  assert.equal(shorter.ok, true)
  state = readState()
  assert.equal(state.auto.nextDueAt, enabledAt + 2 * HOUR)
  assert.equal(state.auto.enabledAt, enabledAt)

  // 关闭：清空计划时间，保留开启时间，之后可再次开启。
  const closed = await post({ autoEnabled: false })
  assert.equal(closed.ok, true)
  state = readState()
  assert.equal(state.auto.nextDueAt, null)
  assert.equal(state.auto.enabledAt, enabledAt)
  assert.equal(state.results.lastAuto, null)
})

test('index 装配：没有开启时间的历史状态在启动 tick 立即补跑；无凭证时暂停登录过期', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'repeat-tick-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const timers = []
  const ctx = {
    get: (key) => (key === 'dshHomePath' ? () => root : undefined),
    inject: () => {},
    effect: (fn) => { fn() },
    interval: (callback, ms) => {
      timers.push({ callback, ms })
      return () => {}
    },
    tools: { register: () => {} },
    logger: { info() {}, warn() {} },
    fiber: {},
  }

  // 历史状态没有 enabledAt（v1 之前）⇒ 启动那次 tick 立即到期；这是唯一保留
  // 「立即检查」的退路，新建/首次开启的状态走 enabledAt + 间隔。
  apply(ctx, Config({ autoEnabled: true, dshHome: root }))
  assert.deepEqual(timers.map((timer) => timer.ms), [60_000])

  const file = join(root, '6657-repeat', 'state.json')
  const readState = () => {
    try {
      return JSON.parse(readFileSync(file, 'utf8'))
    } catch {
      return null
    }
  }
  await until(() => readState()?.auto?.lastOutcome != null, '启动 tick 自动检查')
  const saved = readState()
  assert.equal(saved.auto.lastOutcome, 'error')
  assert.equal(saved.auto.paused.kind, 'login-expired')
  assert.ok(Math.abs(Date.now() - saved.auto.lastCheckStartedAt) < 10_000)
  assert.equal(saved.results.lastAuto.mode, 'auto')

  // 暂停中再次 tick：checkDue 被暂停挡住，不会再写 lastCheckStartedAt。
  timers[0].callback()
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(readState().auto.lastCheckStartedAt, saved.auto.lastCheckStartedAt)
})

test('重启后按已落盘的计划运行：v1 状态迁移出 enabledAt，计划未到不补跑', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'repeat-restart-plan-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const timers = []
  const ctx = {
    get: (key) => (key === 'dshHomePath' ? () => root : undefined),
    inject: () => {},
    effect: (fn) => { fn() },
    interval: (callback, ms) => {
      timers.push({ callback, ms })
      return () => {}
    },
    tools: { register: () => {} },
    logger: { info() {}, warn() {} },
    fiber: {},
  }

  // 上次自动检查在 1 小时前、间隔 6 小时：重启时计划还在 5 小时后。
  const lastCheckStartedAt = Date.now() - HOUR
  const seeded = emptyState()
  seeded.version = 1
  seeded.auto = { lastCheckStartedAt, nextDueAt: null, paused: null, notBefore: null, lastOutcome: 'chosen' }
  writeJsonAtomic(join(root, '6657-repeat', 'state.json'), seeded)

  apply(ctx, Config({ autoEnabled: true, dshHome: root }))
  assert.deepEqual(timers.map((timer) => timer.ms), [60_000])
  // 启动那次 tick 只核实待确认（无绑定账号时跳过），不会补跑自动检查。
  await new Promise((resolve) => setTimeout(resolve, 50))
  const saved = JSON.parse(readFileSync(join(root, '6657-repeat', 'state.json'), 'utf8'))
  assert.equal(saved.version, 2)
  assert.equal(saved.auto.enabledAt, lastCheckStartedAt, 'v1 状态应用上次检查时间迁移出开启时间')
  assert.equal(saved.auto.lastCheckStartedAt, lastCheckStartedAt)
  assert.equal(saved.results.lastAuto, null)

  // 下一次 tick 仍未到点：不启动第一轮。
  timers[0].callback()
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(JSON.parse(readFileSync(join(root, '6657-repeat', 'state.json'), 'utf8')).results.lastAuto, null)
})
