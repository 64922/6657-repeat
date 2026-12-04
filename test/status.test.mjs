import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ruleLines } from '../lib/config.mjs'
import { SKIP_KEYS, SKIP_LABELS } from '../lib/coverage.mjs'
import { createStatus } from '../lib/status.mjs'
import { emptyState } from '../lib/state.mjs'

const NOW = Date.parse('2026-12-03T12:00:00.000Z')
const HOUR = 3600_000
const HOME = { base: 'C:\\Users\\tester\\.dsh', dir: 'C:\\Users\\tester\\.dsh\\6657-repeat', source: 'auto' }
const CONFIG = { autoEnabled: true, intervalHours: 6, dailyLimit: 3, lookbackHours: 72, dshHome: '' }
const HOST = { dsh: '0.2.2-rc.5', node: 'v24.15.0', electron: null, platform: 'win32' }
const CHECKS = [{ id: 'credentials', label: '凭据服务', ok: true, detail: '凭据服务可用' }]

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
  credentials = { service: 'ok', recordPresent: true, legacyFilePresent: false },
  diagnosticsChecks,
  recordsInfo = () => ({ total: 0, latestId: null, latestAt: null }),
} = {}) {
  const loginCalls = { verifyCached: 0, status: 0, credentialsInfo: 0 }
  const fakeLogin = login ?? {
    async verifyCached() { loginCalls.verifyCached += 1; return { ok: true, cached: true } },
    async credentialsInfo() { loginCalls.credentialsInfo += 1; return credentials },
    status() {
      loginCalls.status += 1
      return {
        bound: { uid: '10001', nickname: '专用号' },
        status: 'ok',
        checkedAt: NOW - HOUR,
      }
    },
  }
  const reportCalls = []
  const diagnostics = {
    host: HOST,
    async report(input) {
      reportCalls.push(input)
      return { text: '脱敏诊断文本', checks: diagnosticsChecks ?? CHECKS }
    },
  }
  const status = createStatus({
    ctx,
    getConfig: () => config,
    home,
    login: fakeLogin,
    engine,
    state,
    version: '1.0.1',
    settingsInfo: async () => settings,
    errors,
    now,
    diagnostics,
    recordsInfo,
  })
  return { status, loginCalls, state, reportCalls }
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
  state.auto.enabledAt = NOW - 10 * HOUR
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
    version: '1.0.1',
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
    enabledAt: NOW - 10 * HOUR,
    lastCheckStartedAt: NOW - 5 * HOUR,
    nextDueAt: NOW + HOUR,
    firstRun: false,
    paused: null,
    waitUntil: null,
  })
  // 客户端只显示宿主算好的本轮上限（ADR 0004）：quota 里直接给 roundCap。
  assert.deepEqual(view.quota, { limit: 3, used: 1, pending: 1, remaining: 1, roundCap: 1, windowHours: 24 })
  // 规则摘要由 host 单一来源生成：设置页优先渲染这个字段，不再自己拼一份文案。
  assert.deepEqual(view.rules, ruleLines(CONFIG))
  assert.equal(view.rules.length > 0, true)
  assert.equal(view.results.lastAuto.send.status, 'sent')
  assert.equal(view.results.lastTrial.outcome, 'would')
  assert.deepEqual(view.results.lastSuccess, state.results.lastSuccess)
  assert.deepEqual(view.errors, [])
  // 凭据服务与诊断（契约 §10）：设置页据此显示服务状态与自检清单。
  assert.deepEqual(view.credentials, { service: 'ok', recordPresent: true, legacyFilePresent: false })
  assert.deepEqual(view.diagnostics, { host: HOST, checks: CHECKS })
  // 跟楼记录摘要（契约 §10）：没有记录时给零值，页面不用判 undefined。
  assert.deepEqual(view.records, { total: 0, latestId: null, latestAt: null })
  assert.equal(loginCalls.verifyCached, 1)
  assert.equal(loginCalls.status, 1)
  assert.equal(loginCalls.credentialsInfo, 1)
})

test('/status.skipLabels 覆盖 13 个未命中键，客户端只按宿主标签渲染', async () => {
  const { status } = makeStatus()
  const view = await status()
  assert.equal(SKIP_KEYS.length, 13)
  assert.deepEqual(view.skipLabels, SKIP_KEYS.map((key) => ({ key, label: SKIP_LABELS[key] })))
  for (const item of view.skipLabels) assert.equal(typeof item.label === 'string' && item.label.length > 0, true)
})

test('诊断报告拿到与状态页相同的凭据/账号/模型快照，不重复请求模型', async () => {
  const { status, reportCalls } = makeStatus()
  await status()
  assert.equal(reportCalls.length, 1)
  assert.deepEqual(reportCalls[0].credentials, { service: 'ok', recordPresent: true, legacyFilePresent: false })
  assert.deepEqual(reportCalls[0].account.bound, { uid: '10001', nickname: '专用号' })
  assert.equal(reportCalls[0].model.provider, 'deepseek-account')
  assert.deepEqual(reportCalls[0].settings, { writable: true })
})

test('凭据服务缺失与旧版明文文件：/status 如实上报，自检清单原样透出', async () => {
  const checks = [{
    id: 'credentials',
    label: '凭据服务',
    ok: false,
    detail: '缺少凭据服务：已暂停绑定与发送；检测到旧版明文凭据文件，已停用，请删除后重新扫码',
  }]
  const { status, reportCalls } = makeStatus({
    credentials: { service: 'missing', recordPresent: false, legacyFilePresent: true },
    diagnosticsChecks: checks,
  })
  const view = await status()
  assert.deepEqual(view.credentials, { service: 'missing', recordPresent: false, legacyFilePresent: true })
  assert.deepEqual(view.diagnostics.checks, checks)
  assert.equal(reportCalls[0].credentials.service, 'missing')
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

test('首次开启：schedule 给出 enabledAt 与 firstRun，nextDueAt 按开启时间派生', async () => {
  const state = emptyState()
  state.auto.enabledAt = NOW
  state.auto.nextDueAt = NOW + 6 * HOUR
  const { status } = makeStatus({ state })
  const view = await status()

  assert.equal(view.schedule.enabled, true)
  assert.equal(view.schedule.enabledAt, NOW)
  assert.equal(view.schedule.lastCheckStartedAt, null)
  assert.equal(view.schedule.firstRun, true)
  assert.equal(view.schedule.nextDueAt, NOW + 6 * HOUR)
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
  assert.deepEqual(view.quota, { limit: 3, used: 3, pending: 0, remaining: 0, roundCap: 0, windowHours: 24 })
})

test('/status.quota.roundCap 由宿主按每轮上限与剩余额度取小，非负整数', async () => {
  const state = emptyState()
  state.successes = [{
    at: NOW - HOUR, bvid: 'BV1done', rootId: '1', rpid: '1', link: 'x',
  }]
  // dailyLimit 3、已成功 1 ⇒ remaining 2；roundLimit 2 ⇒ roundCap 2。
  const { status } = makeStatus({ state, config: { ...CONFIG, roundLimit: 2 } })
  const view = await status()
  assert.equal(view.quota.remaining, 2)
  assert.equal(view.quota.roundCap, 2)

  // 额度比每轮上限更紧：roundCap 跟剩余额度走。
  state.successes = [1, 2].map((hours) => ({
    at: NOW - hours * HOUR, bvid: 'BV1done', rootId: String(hours), rpid: String(hours), link: 'x',
  }))
  const tight = await status()
  assert.equal(tight.quota.remaining, 1)
  assert.equal(tight.quota.roundCap, 1)
  assert.equal(Number.isSafeInteger(view.quota.roundCap) && view.quota.roundCap >= 0, true)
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

test('跟楼记录摘要：/status 透出总数与最新一轮；读取失败不阻塞状态页', async () => {
  const recordsInfo = () => ({ total: 3, latestId: `${NOW}-auto`, latestAt: NOW - HOUR })
  const { status } = makeStatus({ recordsInfo })
  const view = await status()
  assert.deepEqual(view.records, { total: 3, latestId: `${NOW}-auto`, latestAt: NOW - HOUR })

  const broken = makeStatus({ recordsInfo: () => { throw new Error('records.json 读取失败') } })
  const fallback = await broken.status()
  assert.equal(fallback.ok, true)
  assert.deepEqual(fallback.records, { total: 0, latestId: null, latestAt: null })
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
