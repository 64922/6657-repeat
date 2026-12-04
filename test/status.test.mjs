import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ruleLines } from '../lib/config.mjs'
import { createStatus } from '../lib/status.mjs'
import { emptyState } from '../lib/state.mjs'

const NOW = Date.parse('2026-12-03T12:00:00.000Z')
const HOUR = 3600_000
const HOME = { base: 'C:\\Users\\tester\\.dsh', dir: 'C:\\Users\\tester\\.dsh\\6657-repeat', source: 'auto' }
const CONFIG = { autoEnabled: true, intervalHours: 6, dailyLimit: 3, lookbackHours: 72, dshHome: '' }

function fakeCtx() {
  return {
    get(name) {
      if (name === 'deepseekAccount') return { async getState() { return { status: 'credential-stored' } } }
      if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'deepseek-account', model: 'deepseek-flash' }) }
      return undefined
    },
    llm: {
      listProviders: () => [{ id: 'deepseek-account' }, { id: 'deepseek-official' }],
      listModels: async (provider) => [
        { provider, id: 'deepseek-flash' },
        { provider, id: 'deepseek-reasoner' },
      ],
    },
  }
}

function makeStatus({
  state = emptyState(),
  config = CONFIG,
  settings = { writable: true, revision: 7 },
  login,
  engine = { status: () => null },
  errors = [],
  ctx = fakeCtx(),
  home = HOME,
  now = () => NOW,
} = {}) {
  const loginCalls = { verifyCached: 0, status: 0 }
  const fakeLogin = login ?? {
    async verifyCached() { loginCalls.verifyCached += 1; return { ok: true, cached: true } },
    status() {
      loginCalls.status += 1
      return {
        bound: { uid: '10001', nickname: '专用号' },
        status: 'ok',
        checkedAt: NOW - HOUR,
      }
    },
  }
  const status = createStatus({
    ctx,
    getConfig: () => config,
    home,
    login: fakeLogin,
    engine,
    state,
    version: '0.2.0',
    settingsInfo: async () => settings,
    errors,
    now,
  })
  return { status, loginCalls, state }
}

test('/status 覆盖 ARCH §6 的全部字段并给出实际额度', async () => {
  const state = emptyState()
  state.successes = [{ at: NOW - HOUR, bvid: 'BV1a', rootId: '1', rpid: 'r1', link: 'https://example.invalid/1' }]
  state.pending = [{
    id: 'BV1b:2', bvid: 'BV1b', rootId: '2', link: 'https://example.invalid/2', text: '原句',
    attemptedAt: NOW - 2 * HOUR, expiresAt: NOW + 22 * HOUR,
  }]
  // 上次开始于 5 小时前、间隔 6 小时：到期 NOW+1h。nextDueAt 由 lastCheckStartedAt 派生，
  // 不再回读 state.auto.nextDueAt，避免重启/改间隔后展示旧值。
  state.auto.lastCheckStartedAt = NOW - 5 * HOUR
  state.auto.nextDueAt = NOW + 1 * HOUR
  state.auto.lastOutcome = 'chosen'
  state.results.lastAuto = { mode: 'auto', outcome: 'chosen', send: { status: 'sent', rpid: '9', at: NOW - 5 * HOUR }, nextDueAt: NOW + 1 * HOUR }
  state.results.lastTrial = { mode: 'readonly', outcome: 'would', send: null }
  state.results.lastSuccess = { at: NOW - 5 * HOUR, link: 'https://example.invalid/1', bvid: 'BV1a', rootId: '1' }

  const running = { mode: 'auto', startedAt: NOW - 1000, maySend: true, progress: { phase: 'threads', threads: 2 } }
  const { status, loginCalls } = makeStatus({ state, engine: { status: () => running } })
  const view = await status()

  assert.equal(view.ok, true)
  assert.equal(view.now, NOW)
  assert.deepEqual(view.plugin, {
    version: '0.2.0',
    node: process.version,
    dshHome: HOME.base,
    stateDir: HOME.dir,
    dshHomeSource: 'auto',
  })
  assert.deepEqual(view.config, {
    autoEnabled: true,
    intervalHours: 6,
    dailyLimit: 3,
    lookbackHours: 72,
    dshHome: '',
    roundLimit: 1,
    rootsTarget: 20,
    judgeModelMode: 'follow',
    judgeProvider: '',
    judgeModel: '',
    recordsWorkspace: '',
    revision: 7,
  })
  assert.equal(view.settingsWritable, true)
  assert.deepEqual(view.account, {
    bound: { uid: '10001', nickname: '专用号' },
    status: 'ok',
    checkedAt: NOW - HOUR,
  })
  assert.deepEqual(view.model, {
    provider: 'deepseek-account',
    model: 'deepseek-flash',
    source: 'follow',
    available: true,
    error: null,
    signedIn: true,
  })
  assert.deepEqual(view.running, running)
  assert.deepEqual(view.schedule, {
    enabled: true,
    lastCheckStartedAt: NOW - 5 * HOUR,
    nextDueAt: NOW + HOUR,
    paused: null,
    waitUntil: null,
  })
  assert.deepEqual(view.quota, { limit: 3, used: 1, pending: 1, remaining: 1, windowHours: 24 })
  // 规则摘要由 host 单一来源生成：设置页优先渲染这个字段，不再自己拼一份文案。
  assert.deepEqual(view.rules, ruleLines(CONFIG))
  assert.equal(view.rules.length > 0, true)
  assert.equal(view.results.lastAuto.send.status, 'sent')
  assert.equal(view.results.lastTrial.outcome, 'would')
  assert.deepEqual(view.results.lastSuccess, state.results.lastSuccess)
  assert.deepEqual(view.errors, [])
  assert.equal(loginCalls.verifyCached, 1)
  assert.equal(loginCalls.status, 1)
})

test('rules 随配置生成：改额度/间隔后文案同步，不需要设置页各写一份', async () => {
  const { status } = makeStatus({
    config: { ...CONFIG, intervalHours: 2, dailyLimit: 2, lookbackHours: 48 },
  })
  const view = await status()
  assert.deepEqual(view.rules, ruleLines({ intervalHours: 2, dailyLimit: 2, lookbackHours: 48 }))
  assert.match(view.rules[0], /每 2 小时/)
  assert.match(view.rules[1], /最多成功跟 2 栋/)
  assert.match(view.rules[2], /48 小时/)
})

test('设置服务不可用时 settingsWritable=false，诊断写进 errors，不崩', async () => {
  const errors = ['DSH 设置服务不可用，设置页只能查看状态']
  const { status } = makeStatus({
    settings: { writable: false, revision: null },
    errors,
  })
  const view = await status()
  assert.equal(view.settingsWritable, false)
  assert.equal(view.config.revision, null)
  assert.deepEqual(view.errors, errors)
})

test('平台要求等待时 nextDueAt 推迟到 notBefore，并单独给出 waitUntil', async () => {
  const state = emptyState()
  // 到期 NOW+1h，但平台要求等待到 NOW+2h：自动检查只能在两者之后。
  state.auto.lastCheckStartedAt = NOW - 5 * HOUR
  state.auto.notBefore = NOW + 2 * HOUR
  const { status } = makeStatus({ state })
  const view = await status()
  assert.equal(view.schedule.nextDueAt, NOW + 2 * HOUR)
  assert.equal(view.schedule.waitUntil, NOW + 2 * HOUR)
  assert.equal(view.schedule.paused, null)

  // 等待时间已过：回到正常到期时间。
  state.auto.notBefore = NOW - HOUR
  const later = await status()
  assert.equal(later.schedule.nextDueAt, NOW + HOUR)
})

test('暂停状态与额度用尽如实展示', async () => {
  const state = emptyState()
  state.auto.paused = { kind: 'login-expired', reason: '登录已过期', at: NOW - 2 * HOUR }
  state.successes = [1, 2, 3].map((hours) => ({
    at: NOW - hours * HOUR, bvid: 'BV1done', rootId: String(hours), rpid: String(hours), link: 'x',
  }))
  const { status } = makeStatus({ state })
  const view = await status()
  assert.deepEqual(view.schedule.paused, { kind: 'login-expired', reason: '登录已过期', at: NOW - 2 * HOUR })
  assert.deepEqual(view.quota, { limit: 3, used: 3, pending: 0, remaining: 0, windowHours: 24 })
})

test('login.verifyCached 抛错时状态页仍可用（不把网络故障当页面故障）', async () => {
  const login = {
    verifyCached: async () => { throw new Error('nav 网络错误') },
    status: () => ({ bound: null, status: 'unknown', checkedAt: null }),
  }
  const { status } = makeStatus({ login })
  const view = await status()
  assert.equal(view.ok, true)
  assert.deepEqual(view.account, { bound: null, status: 'unknown', checkedAt: null })
})

test('只读视图不发起额外请求：model/running/结果都来自注入对象', async () => {
  let calls = 0
  const ctx = fakeCtx()
  ctx.llm.listProviders = () => { calls += 1; return [{ id: 'deepseek-official' }] }
  const { status } = makeStatus({ ctx })
  await status()
  assert.equal(calls, 1)
})

test('engine.status 抛错时 running 退回 null，不影响其余字段', async () => {
  const { status } = makeStatus({ engine: { status: () => { throw new Error('boom') } } })
  const view = await status()
  assert.equal(view.running, null)
  assert.equal(view.ok, true)
})

test('固定模式：status.model 用解析结果（source=fixed），不写配置字面值冒充可用', async () => {
  const { status } = makeStatus({
    config: {
      ...CONFIG,
      judgeModelMode: 'fixed',
      judgeProvider: 'deepseek-official',
      judgeModel: 'deepseek-reasoner',
    },
  })
  const view = await status()
  assert.deepEqual(view.model, {
    provider: 'deepseek-official',
    model: 'deepseek-reasoner',
    source: 'fixed',
    available: true,
    error: null,
    signedIn: true,
  })
  assert.equal(view.config.judgeModelMode, 'fixed')
})

test('固定模型解析不到时 status.model 不可用并带原因，供设置页展示', async () => {
  const { status } = makeStatus({
    config: {
      ...CONFIG,
      judgeModelMode: 'fixed',
      judgeProvider: 'deepseek-extra',
      judgeModel: 'deepseek-reasoner',
    },
  })
  const view = await status()
  assert.equal(view.model.available, false)
  assert.equal(view.model.source, 'fixed')
  assert.equal(view.model.provider, 'deepseek-extra')
  assert.equal(view.model.error.code, 'MODEL_UNAVAILABLE')
  assert.match(view.model.error.message, /deepseek-extra/)
  // 配置仍是用户选的那份：页面据此显示「固定」与实际组合。
  assert.equal(view.config.judgeProvider, 'deepseek-extra')
})
