// 装配层的计划语义（工单 #15）：设置页保存、启动补跑与重启回读。
//
// 为什么从 scheduler.test.mjs 拆出来：这里走 index.js 的真实装配（设置服务、
// 路由、60 秒 tick），和 scheduler 的纯函数测试不是同一层；拆开后两个文件都
// 保持在契约 §1 的 500 行以内。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { writeJsonAtomic } from '../lib/home.mjs'
import { emptyState } from '../lib/state.mjs'
import { apply, Config } from '../index.js'

const HOUR = 3600_000

async function until(predicate, label = '条件', timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    assert.ok(Date.now() < deadline, `等待超时：${label}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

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

test('index 装配：没有开启时间的历史状态在启动 tick 立即补跑；无凭据服务时暂停凭据并停止后续轮次', async (t) => {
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
  // 假 ctx 没有凭据服务，verifyAccount 直接报 CREDENTIALS_UNAVAILABLE，不联网。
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
  assert.equal(saved.auto.paused.kind, 'credentials')
  assert.match(saved.auto.paused.reason, /缺少凭据服务/)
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
