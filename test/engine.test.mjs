import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createEngine } from '../lib/engine.mjs'
import { normalizeSettings } from '../lib/config.mjs'
import { emptyState } from '../lib/state.mjs'

const NOW = Date.parse('2026-12-03T12:00:00.000Z')
const HOUR = 3600_000
const DAY = 24 * HOUR
const CONFIG = { intervalHours: 6, dailyLimit: 3, lookbackHours: 72, autoEnabled: true }

function resultOf(overrides = {}) {
  return {
    mode: 'readonly',
    startedAt: NOW,
    finishedAt: NOW + 1000,
    outcome: 'would',
    examined: { videos: 1, roots: 1, threads: 1, candidates: 1 },
    chosen: { bvid: 'BV1test', rootId: '1', link: 'https://example.invalid/#1', text: '原句' },
    modelSkipped: [],
    reason: '只读试跑：选中',
    error: null,
    send: null,
    nextDueAt: null,
    ...overrides,
  }
}

/** 假 runRound：记录入参，按脚本返回结果或等待 deferred。 */
function fakeRunRound(script = () => resultOf()) {
  const calls = []
  const runRound = async (args) => {
    calls.push(args)
    return script(args)
  }
  runRound.calls = calls
  return runRound
}

function harness({ config = CONFIG, state = emptyState(), runRound = fakeRunRound(), deps = {}, now = () => NOW } = {}) {
  const persisted = []
  const engine = createEngine({
    getConfig: () => config,
    state,
    persist: async (snapshot) => { persisted.push(snapshot) },
    makeDeps: async ({ mode, signal }) => ({ mode, signal, ...deps }),
    runRound,
    now,
  })
  return { engine, state, persisted, runRound, config }
}

async function until(predicate, label = '条件', timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    assert.ok(Date.now() < deadline, `等待超时：${label}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

test('只读轮：写 results.lastTrial，不碰自动计划与发送记录，完成后清 running 并落盘', async () => {
  const { engine, state, persisted, runRound } = harness()
  const result = await engine.start('readonly', { wait: true })

  assert.equal(result.mode, 'readonly')
  assert.equal(result.nextDueAt, null)
  assert.equal(state.results.lastTrial.outcome, 'would')
  assert.equal('nextDueAt' in state.results.lastTrial, false)
  assert.equal(state.results.lastAuto, null)
  assert.equal(state.results.lastSuccess, null)
  assert.deepEqual(state.successes, [])
  assert.deepEqual(state.pending, [])
  assert.deepEqual(state.attempted, [])
  assert.equal(state.auto.lastCheckStartedAt, null)
  assert.equal(state.auto.nextDueAt, null)
  assert.equal(state.auto.paused, null)
  assert.equal(state.running, null)
  assert.equal(engine.status(), null)

  // runRound 拿到固定 now、配置读取函数、工作 state、persist 与注入依赖。
  assert.equal(runRound.calls.length, 1)
  const args = runRound.calls[0]
  assert.equal(args.now, NOW)
  assert.deepEqual(args.getConfig(), normalizeSettings({ ...CONFIG, dshHome: '' }))
  assert.equal(args.state, state)
  assert.equal(typeof args.persist, 'function')
  assert.equal(args.signal instanceof AbortSignal, true)
  await args.persist(state)
  assert.ok(persisted.length >= 1)
  // 落盘快照不包含只在内存里有效的 running。
  assert.equal('running' in persisted[0], false)
})

test('auto 未启用时拒绝启动，不调用 runRound', async () => {
  const runRound = fakeRunRound()
  const { engine, state } = harness({ config: { ...CONFIG, autoEnabled: false }, runRound })
  const result = engine.start('auto')
  assert.deepEqual(result, { started: false, error: '请先启用自动跟楼' })
  assert.equal(runRound.calls.length, 0)
  assert.equal(state.running, undefined)
})

test('非法 mode 被拒绝', async () => {
  const { engine } = harness()
  assert.equal(engine.start('bogus').started, false)
})

test('人工触发 auto 也遵守平台等待：未到 notBefore 拒绝，只读试跑不受影响', async () => {
  const clock = { current: NOW }
  const state = emptyState()
  state.auto.notBefore = NOW + 60_000
  const { engine, runRound } = harness({ state, now: () => clock.current })

  const blocked = engine.start('auto')
  assert.equal(blocked.started, false)
  assert.match(blocked.error, /平台要求等待至/)
  assert.equal(blocked.running, undefined)
  assert.equal(runRound.calls.length, 0)

  // 只读试跑不受平台等待影响（等待只约束自动发送）。
  const trial = await engine.start('readonly', { wait: true })
  assert.equal(trial.mode, 'readonly')
  assert.equal(runRound.calls.length, 1)

  // 等待期结束（含边界）后人工 auto 恢复。
  clock.current = NOW + 60_000
  const allowed = await engine.start('auto', { wait: true })
  assert.equal(allowed.mode, 'auto')
  assert.equal(runRound.calls.length, 2)
})

test('syncConfig：关闭→开启只写 enabledAt 与计划时间，不启动一轮；手动 auto 仍可立即运行', async () => {
  const config = { ...CONFIG, autoEnabled: false }
  const { engine, state, persisted, runRound } = harness({ config })

  const synced = await engine.syncConfig({
    before: { ...CONFIG, autoEnabled: false },
    after: CONFIG,
  })
  assert.equal(synced.ok, true)
  // 保存成功后 DSH 的配置引用已经生效；同步入口本身不改配置，只改调度状态。
  Object.assign(config, CONFIG)
  assert.equal(state.auto.enabledAt, NOW)
  assert.equal(state.auto.nextDueAt, NOW + 6 * HOUR)
  assert.equal(state.auto.lastCheckStartedAt, null)
  assert.equal(state.results.lastAuto, null)
  assert.equal(runRound.calls.length, 0, '保存配置不能启动任何一轮')
  assert.ok(persisted.length >= 1, '计划时间要立即落盘，重启后才能按原计划运行')

  // 手动入口仍是「立即运行并跟楼」的唯一实现：开启后不受计划时间限制。
  const started = engine.start('auto')
  assert.equal(started.started, true)
  await until(() => state.running === null, '手动 auto 结束')
  assert.equal(runRound.calls.length, 1)
  assert.equal(state.auto.lastCheckStartedAt, NOW)
})

test('停用很久后再开启：计划锚定 enabledAt，+5 分钟的 tick 不启动、到点才启动', async () => {
  const clock = { current: NOW }
  const config = { ...CONFIG, autoEnabled: false }
  const state = emptyState()
  state.auto.enabledAt = NOW - 30 * DAY
  state.auto.lastCheckStartedAt = NOW - 30 * DAY
  state.auto.nextDueAt = null
  const runRound = fakeRunRound(() => resultOf({ mode: 'auto', outcome: 'none' }))
  const { engine } = harness({ config, state, runRound, now: () => clock.current })

  // 关闭 → 开启：nextDueAt 只能从 enabledAt 起算；旧检查时间 + 间隔早已是过去。
  await engine.syncConfig({ before: { ...CONFIG, autoEnabled: false }, after: CONFIG })
  Object.assign(config, CONFIG)
  assert.equal(state.auto.enabledAt, NOW)
  assert.equal(state.auto.nextDueAt, NOW + 6 * HOUR)

  // 开启 5 分钟后 tick：不能因为旧检查时间立刻开跑。
  clock.current = NOW + 5 * 60_000
  assert.equal(engine.checkDue(clock.current).started, false)
  assert.equal(runRound.calls.length, 0)

  // 到 enabledAt + 间隔 才启动第一轮。
  clock.current = NOW + 6 * HOUR
  assert.equal(engine.checkDue(clock.current).started, true)
  await until(() => state.running === null, '开启后的第一轮')
  assert.equal(runRound.calls.length, 1)
  assert.equal(state.auto.lastCheckStartedAt, NOW + 6 * HOUR)
})

test('syncConfig：改间隔按新间隔重算；关闭清 nextDueAt 但保留 enabledAt；无关字段不动计划', async () => {
  const state = emptyState()
  state.auto.enabledAt = NOW - 3 * HOUR
  state.auto.lastCheckStartedAt = NOW - HOUR
  state.auto.nextDueAt = NOW + 5 * HOUR
  const { engine, persisted } = harness({ state })

  // 只改每轮上限：不动自动计划，也不产生多余的落盘。
  const untouched = await engine.syncConfig({
    before: CONFIG,
    after: { ...CONFIG, roundLimit: 3 },
  })
  assert.equal(untouched.changed, false)
  assert.equal(state.auto.nextDueAt, NOW + 5 * HOUR)
  assert.equal(persisted.length, 0)

  // 改间隔：从「上次检查开始时间」按新间隔重算。
  await engine.syncConfig({ before: CONFIG, after: { ...CONFIG, intervalHours: 2 } })
  assert.equal(state.auto.nextDueAt, NOW + HOUR)
  assert.equal(persisted.length, 1)

  // 关闭：计划时间清空，开启时间保留，供下次开启与展示使用。
  await engine.syncConfig({ before: { ...CONFIG, intervalHours: 2 }, after: { ...CONFIG, intervalHours: 2, autoEnabled: false } })
  assert.equal(state.auto.nextDueAt, null)
  assert.equal(state.auto.enabledAt, NOW - 3 * HOUR)
  assert.equal(persisted.length, 2)
})

test('只读试跑：runRound 收到 readonly，发送依赖零调用，只写 lastTrial', async () => {
  let sends = 0
  const runRound = fakeRunRound((args) => {
    assert.equal(args.mode, 'readonly')
    return resultOf({ mode: 'readonly', outcome: 'would', send: null })
  })
  const { engine, state } = harness({
    runRound,
    deps: { send: async () => { sends += 1; return { status: 'sent', rpid: '1', at: NOW } } },
  })

  const result = await engine.start('readonly', { wait: true })
  assert.equal(result.mode, 'readonly')
  assert.equal(result.send, null)
  assert.equal(sends, 0, '只读试跑绝不能发送公开评论')
  assert.equal(state.results.lastTrial.outcome, 'would')
  assert.equal(state.results.lastAuto, null)
  assert.equal(state.auto.lastCheckStartedAt, null)
})


test('自动轮：按开始时间写入 lastCheckStartedAt/nextDueAt/lastOutcome，结果视图带 send', async () => {
  const runRound = fakeRunRound(() => resultOf({
    mode: 'auto',
    outcome: 'chosen',
    reason: '已跟楼',
    send: { status: 'sent', rpid: '999', at: NOW + 500 },
  }))
  const { engine, state } = harness({ runRound })
  const result = await engine.start('auto', { wait: true })

  assert.equal(result.nextDueAt, NOW + 6 * HOUR)
  assert.equal(state.results.lastAuto.outcome, 'chosen')
  assert.deepEqual(state.results.lastAuto.send, { status: 'sent', rpid: '999', at: NOW + 500 })
  assert.equal(state.results.lastAuto.nextDueAt, NOW + 6 * HOUR)
  assert.equal(state.auto.lastCheckStartedAt, NOW)
  assert.equal(state.auto.nextDueAt, NOW + 6 * HOUR)
  assert.equal(state.auto.lastOutcome, 'chosen')
  assert.equal(state.results.lastTrial, null)
  // 发送相关的持久记录由 round 自己写（#6），engine 不越权。
  assert.deepEqual(state.successes, [])
  assert.deepEqual(state.pending, [])
  assert.deepEqual(state.attempted, [])
})

test('nextDueAt 用完成时读到的最新间隔，支持运行中修改设置', async () => {
  const config = { ...CONFIG }
  const runRound = fakeRunRound(() => {
    config.intervalHours = 2 // 模拟设置页在本轮进行中收紧间隔
    return resultOf({ mode: 'auto', outcome: 'none' })
  })
  const { engine, state } = harness({ config, runRound })
  const result = await engine.start('auto', { wait: true })
  assert.equal(result.nextDueAt, NOW + 2 * HOUR)
  assert.equal(state.auto.nextDueAt, NOW + 2 * HOUR)
})

test('自动轮运行中关闭自动跟楼：轮次结束后计划保持为空', async () => {
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const config = { ...CONFIG }
  const state = emptyState()
  state.auto.enabledAt = NOW - HOUR
  const runRound = fakeRunRound(async () => {
    await gate
    return resultOf({ mode: 'auto', outcome: 'none' })
  })
  const { engine } = harness({ config, state, runRound })

  assert.equal(engine.start('auto').started, true)
  config.autoEnabled = false
  await engine.syncConfig({ before: CONFIG, after: config })
  assert.equal(state.auto.nextDueAt, null)

  release()
  await until(() => state.running === null, '自动轮结束')
  // 轮次收尾不能把用户在运行中关闭的计划又写回来。
  assert.equal(state.auto.nextDueAt, null)
  assert.equal(state.auto.lastCheckStartedAt, NOW)
})

test('单飞：运行中再启动任何模式都只返回运行快照，不并发第二轮', async () => {
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const runRound = fakeRunRound(async () => {
    await gate
    return resultOf()
  })
  const { engine, state } = harness({ runRound })

  const first = engine.start('readonly')
  assert.equal(first.started, true)
  const second = engine.start('auto')
  assert.equal(second.started, false)
  assert.equal(second.running.mode, 'readonly')
  assert.equal(second.running.maySend, false)
  assert.match(second.error, /正在运行/)

  // 运行态快照含 mode/startedAt/progress/maySend，写的是内存 state 而非盘上文件。
  assert.equal(state.running.mode, 'readonly')
  assert.equal(state.running.startedAt, NOW)
  assert.equal(state.running.progress, null)

  release()
  await until(() => state.running === null, '第一轮结束')
  assert.equal(runRound.calls.length, 1)
})

test('进度回调写进 running.progress；自动轮 maySend 为 true', async () => {
  let release
  const gate = new Promise((resolve) => { release = resolve })
  let seen = null
  const runRound = fakeRunRound(async (args) => {
    args.onProgress({ phase: 'threads', videos: 1, videosTotal: 3, roots: 2, threads: 1, candidates: 0, message: '读楼尾' })
    seen = args
    await gate
    return resultOf({ mode: 'auto' })
  })
  const { engine, state } = harness({ runRound })
  const started = engine.start('auto')
  assert.equal(started.started, true)
  assert.equal(state.running.maySend, true)
  await until(() => state.running?.progress !== null && state.running?.progress !== undefined, '进度写入')
  assert.equal(state.running.progress.phase, 'threads')
  assert.equal(state.running.progress.threads, 1)
  assert.equal(seen.mode, 'auto')
  release()
  await until(() => state.running === null, '自动轮结束')
})

test('账号核验失败（auth/verification）暂停自动跟楼，失败轮仍记录结果；resume 清除并落盘', async () => {
  const runRound = fakeRunRound(() => resultOf({
    mode: 'auto',
    outcome: 'error',
    reason: '账号核验失败',
    chosen: null,
    error: { kind: 'auth', code: -101, message: '账号未登录', at: NOW + 1000 },
  }))
  const { engine, state, persisted } = harness({ runRound })
  await engine.start('auto', { wait: true })

  assert.deepEqual(state.auto.paused, { kind: 'login-expired', reason: '账号未登录', at: NOW + 1000 })
  assert.equal(state.results.lastAuto.outcome, 'error')
  assert.equal(state.auto.lastOutcome, 'error')

  const resumed = await engine.resume()
  assert.equal(resumed.ok, true)
  assert.equal(state.auto.paused, null)
  assert.ok(persisted.length >= 2)
})

test('需要人工验证的错误映射为 verification 暂停', async () => {
  const runRound = fakeRunRound(() => resultOf({
    mode: 'auto',
    outcome: 'error',
    error: { kind: 'verification', code: -352, message: '需要人工验证', at: NOW },
  }))
  const { engine, state } = harness({ runRound })
  await engine.start('auto', { wait: true })
  assert.equal(state.auto.paused.kind, 'verification')
})

test('未知错误不暂停，只记录 lastAuto.lastOutcome=error', async () => {
  const runRound = fakeRunRound(() => resultOf({
    mode: 'auto',
    outcome: 'error',
    error: { kind: 'rate-limit', code: -509, message: '请求过于频繁', at: NOW },
  }))
  const { engine, state } = harness({ runRound })
  await engine.start('auto', { wait: true })
  assert.equal(state.auto.paused, null)
  assert.equal(state.auto.lastOutcome, 'error')
})

test('依赖构造抛错时兜底成错误结果并落盘，不让异常穿透后台轮', async () => {
  const engine = createEngine({
    getConfig: () => CONFIG,
    state: emptyState(),
    persist: async () => {},
    makeDeps: async () => { throw new Error('cookie 读取失败') },
    runRound: fakeRunRound(),
    now: () => NOW,
  })
  const result = await engine.start('readonly', { wait: true })
  assert.equal(result.outcome, 'error')
  assert.match(result.reason, /cookie/)
  assert.equal(result.error.code, 'ENGINE_FAILURE')
})

test('persist 抛错时记录一次 warn 日志，异常不穿透到调用方', async () => {
  const logs = []
  const engine = createEngine({
    getConfig: () => CONFIG,
    state: emptyState(),
    persist: async () => { throw new Error('磁盘已满') },
    makeDeps: async () => ({}),
    runRound: fakeRunRound(() => resultOf({ mode: 'auto', outcome: 'none' })),
    now: () => NOW,
    log: (level, message) => logs.push({ level, message }),
  })
  const result = await engine.start('auto', { wait: true })

  assert.equal(result.outcome, 'none')
  assert.equal(logs.length, 1)
  assert.equal(logs[0].level, 'warn')
  assert.match(logs[0].message, /状态落盘失败/)
  assert.match(logs[0].message, /磁盘已满/)
})

test('stop 中止当前轮：signal 进入 aborted，running 清空，结果不写展示槽', async () => {
  let aborted = false
  let markStarted
  const roundStarted = new Promise((resolve) => { markStarted = resolve })
  const runRound = async (args) => {
    markStarted()
    await new Promise((resolve) => {
      args.signal.addEventListener('abort', () => { aborted = true; resolve() }, { once: true })
    })
    const error = new Error('aborted')
    error.name = 'AbortError'
    throw error
  }
  const { engine, state, persisted } = harness({ runRound })
  const pending = engine.start('readonly', { wait: true })
  await roundStarted
  assert.equal(state.running.mode, 'readonly')
  engine.stop()
  const result = await pending
  assert.equal(aborted, true)
  assert.equal(result.aborted, true)
  assert.equal(state.running, null)
  assert.equal(state.results.lastTrial, null)
  assert.ok(persisted.length >= 1)
})

test('checkDue 到点时用 auto 模式启动；后台轮不返回 Promise', async () => {
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const runRound = fakeRunRound(async () => { await gate; return resultOf({ mode: 'auto', outcome: 'none' }) })
  const { engine, state } = harness({ runRound })
  const due = engine.checkDue(NOW)
  assert.equal(due.started, true)
  assert.equal(due.mode, 'auto')
  assert.equal(typeof due.then, 'undefined')
  release()
  await until(() => state.running === null, 'checkDue 轮结束')
  assert.equal(state.auto.lastCheckStartedAt, NOW)
})
