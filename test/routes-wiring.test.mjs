// 真装配冒烟：用假 ctx 调 apply()，验证 Config → 家目录 → state → login → engine →
// 工具 → 路由 → settings.configure 这条链。路由处理器本身的测试在 routes.test.mjs。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { apply, Config } from '../index.js'
import { emptyState } from '../lib/state.mjs'

const API = 'http://127.0.0.1:53416/api/6657-repeat'

async function until(predicate, label = '条件', timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    assert.ok(Date.now() < deadline, `等待超时：${label}`)
    await new Promise((resolveWait) => setTimeout(resolveWait, 5))
  }
}

/**
 * 真装配冒烟：用只有 get/inject/effect/tools 的假 ctx 调 apply()，验证
 * 「Config → 家目录 → state → login → engine → 工具 → 路由 → settings.configure」
 * 这条链在最小组合下也能起来，且状态路由能读到刚装配好的配置。
 */
test('apply：没有 settings/configEditor 时仍加载，status 标记不可写、/config 返回明确错误', async (t) => {
  const homeRoot = mkdtempSync(join(tmpdir(), 'repeat-apply-nosettings-'))
  t.after(() => rmSync(homeRoot, { recursive: true, force: true }))
  const tools = []
  const registered = []
  const disposers = []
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
      if (name === 'dshHomePath') return () => homeRoot
      // 工作区服务：跟楼记录标签靠它判断会话所属工作区（#20）。
      if (name === 'workspaceRegistry') {
        return { list: () => [{ path: 'D:\\WorkSpace\\', title: '工作区甲', sessionIds: ['S-1'] }] }
      }
      return undefined
    },
    inject(deps, callback) {
      for (const dep of deps) {
        if (dep === 'connection') callback({ connection, effect: (fn) => { disposers.push(fn()) } })
      }
    },
    effect(fn) {
      disposers.push(fn())
    },
    tools: { register: (tool) => tools.push(tool) },
    logger: { info() {}, warn() {} },
    fiber: {},
  }

  assert.doesNotThrow(() => apply(ctx, Config({ recordsWorkspace: 'd:/workspace' })))
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(tools.length, 2)
  assert.equal(registered.length, 11)

  const findRoute = (path) => registered.find((route) => route.path === path)
  // 跟楼记录/工作区/会话范围三条路由在最小组合下也要可用。
  const recordsView = await (await findRoute('/api/6657-repeat/records').fetch(new Request(`${API}/records`))).json()
  assert.deepEqual(recordsView, { ok: true, total: 0, rounds: [] })
  const workspacesView = await (await findRoute('/api/6657-repeat/workspaces').fetch(new Request(`${API}/workspaces`))).json()
  assert.deepEqual(workspacesView, { ok: true, workspaces: [{ path: 'D:\\WorkSpace\\', name: '工作区甲' }] })
  // 配置的工作区路径与宿主路径大小写/斜杠不同也算同一工作区：只有该工作区的会话 match=true。
  const scopeRoute = findRoute('/api/6657-repeat/session-scope')
  const scoped = await (await scopeRoute.fetch(new Request(`${API}/session-scope?session=S-1`))).json()
  assert.equal(scoped.match, true)
  assert.deepEqual(scoped.workspace, { path: 'D:\\WorkSpace\\', name: '工作区甲' })
  assert.equal(scoped.scope, 'd:/workspace')
  const outside = await (await scopeRoute.fetch(new Request(`${API}/session-scope?session=S-2`))).json()
  assert.equal(outside.match, false)

  const statusRoute = findRoute('/api/6657-repeat/status')
  const view = await (await statusRoute.fetch(new Request(`${API}/status`))).json()
  assert.equal(view.ok, true)
  assert.equal(view.settingsWritable, false)
  assert.ok(view.errors.some((line) => /设置服务不可用/.test(line)))

  const configRoute = registered.find((route) => route.path === '/api/6657-repeat/config')
  const saved = await (await configRoute.fetch(new Request(`${API}/config`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ intervalHours: 12 }),
  }))).json()
  assert.equal(saved.ok, false)
  assert.match(saved.error, /设置服务不可用/)

  for (const dispose of disposers) {
    const cleanup = dispose()
    if (cleanup && typeof cleanup.then === 'function') await cleanup
  }
})

test('apply 装配：最小假 ctx 下注册工具/路由/自带设置页，状态与保存走通', async (t) => {
  const homeRoot = mkdtempSync(join(tmpdir(), 'repeat-apply-'))
  t.after(() => rmSync(homeRoot, { recursive: true, force: true }))
  const stateDir = join(homeRoot, '6657-repeat')
  mkdirSync(stateDir, { recursive: true })
  writeFileSync(join(stateDir, 'state.json'), JSON.stringify({
    ...emptyState(),
    login: { boundUid: '10001', nickname: '测试专用号', lastVerifiedAt: Date.now(), status: 'ok' },
  }), 'utf8')

  const tools = []
  const registered = []
  const configureCalls = []
  const updates = []
  const disposers = []
  let revision = 0
  const settings = {
    describe: () => [{ ns: 'repeat-review', revision }],
    async update(ns, patch, expectedRevision) {
      updates.push({ ns, patch, expectedRevision })
      revision += 1
    },
    configure(options, fiber) {
      configureCalls.push({ options, fiber })
      return () => {}
    },
  }
  const configEditor = {
    entries: () => [{ options: { id: 'repeat-review', name: 'dsh-6657-repeat' } }],
  }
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
      if (name === 'dshHomePath') return () => homeRoot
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
    effect(fn) {
      disposers.push(fn())
    },
    tools: { register: (tool) => tools.push(tool) },
    logger: { info() {}, warn() {} },
    fiber: { id: 'test-fiber' },
  }

  assert.doesNotThrow(() => apply(ctx, Config({})))
  await new Promise((resolve) => setTimeout(resolve, 0))

  assert.deepEqual(tools.map((tool) => tool.name).sort(), ['repeat_review_sample', 'repeat_run'])
  assert.deepEqual(registered.map((route) => route.path).sort(), [
    '/api/6657-repeat/config',
    '/api/6657-repeat/diagnostics',
    '/api/6657-repeat/judge/sample',
    '/api/6657-repeat/login/poll',
    '/api/6657-repeat/login/start',
    '/api/6657-repeat/records',
    '/api/6657-repeat/resume',
    '/api/6657-repeat/run',
    '/api/6657-repeat/session-scope',
    '/api/6657-repeat/status',
    '/api/6657-repeat/workspaces',
  ])
  assert.equal(configureCalls.length, 1)
  assert.deepEqual(configureCalls[0].options, { auto: false })
  assert.equal(configureCalls[0].fiber, ctx.fiber)

  const statusRoute = registered.find((route) => route.path === '/api/6657-repeat/status')
  const statusResponse = await statusRoute.fetch(new Request(`${API}/status`))
  const view = await statusResponse.json()
  assert.equal(view.ok, true)
  assert.equal(view.settingsWritable, true)
  assert.equal(view.config.revision, 0)
  assert.equal(view.config.intervalHours, 6)
  assert.equal(view.plugin.dshHome, resolve(homeRoot))
  assert.equal(view.plugin.stateDir, resolve(stateDir))
  assert.equal(view.plugin.version, '0.2.0')
  assert.equal(view.account.bound.uid, '10001')

  // 保存配置：走 ctx.settings.update + revision 校验，之后 status 能立即回读。
  const configRoute = registered.find((route) => route.path === '/api/6657-repeat/config')
  const saveResponse = await configRoute.fetch(new Request(`${API}/config`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ intervalHours: 12, dailyLimit: 2 }),
  }))
  const saved = await saveResponse.json()
  assert.equal(saved.ok, true)
  assert.equal(saved.config.intervalHours, 12)
  assert.equal(saved.config.dailyLimit, 2)
  assert.equal(saved.revision, 1)
  assert.deepEqual(updates, [
    { ns: 'repeat-review', patch: { intervalHours: 12, dailyLimit: 2 }, expectedRevision: 0 },
  ])

  const afterResponse = await statusRoute.fetch(new Request(`${API}/status`))
  const after = await afterResponse.json()
  assert.equal(after.config.intervalHours, 12)
  assert.equal(after.config.revision, 1)

  // 无效 patch 不会调用 settings.update。
  const invalidResponse = await configRoute.fetch(new Request(`${API}/config`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ intervalHours: 0 }),
  }))
  const invalid = await invalidResponse.json()
  assert.equal(invalid.ok, false)
  assert.match(invalid.error, /intervalHours/)
  assert.equal(updates.length, 1)

  // 工具：未提供 sample 之前的格式错误路径；已绑定账号时不会返回“未绑定”。
  const review = tools.find((tool) => tool.name === 'repeat_review_sample')
  assert.equal(await review.execute({ sample: 'not json' }), '样本 JSON 无法解析')
  const run = tools.find((tool) => tool.name === 'repeat_run')
  assert.equal(typeof run.execute, 'function')

  // 卸载清理不抛错；路由 disposer 是异步函数也应被安全调用。
  assert.ok(disposers.length >= 2)
  for (const dispose of disposers) {
    const cleanup = dispose()
    if (cleanup && typeof cleanup.then === 'function') await cleanup
  }
  assert.ok(existsSync(join(stateDir, 'state.json')))
})

test('apply 装配：登录轮询成功（同 UID）回调 engine.onLoginVerified，解除暂停与平台等待', async (t) => {
  const homeRoot = mkdtempSync(join(tmpdir(), 'repeat-login-resume-'))
  const stateDir = join(homeRoot, '6657-repeat')
  const UID = '10001'
  const NICK = '测试专用号'
  mkdirSync(stateDir, { recursive: true })
  const stateFile = join(stateDir, 'state.json')
  const readState = () => {
    try {
      return JSON.parse(readFileSync(stateFile, 'utf8'))
    } catch {
      return null
    }
  }
  writeFileSync(stateFile, JSON.stringify({
    ...emptyState(),
    login: { boundUid: UID, nickname: NICK, lastVerifiedAt: Date.now() - 10 * 60_000, status: 'ok' },
    auto: {
      lastCheckStartedAt: null,
      nextDueAt: null,
      paused: { kind: 'login-expired', reason: '登录已过期，请重新扫码', at: Date.now() - 1000 },
      notBefore: Date.now() + 3600_000,
      lastOutcome: 'error',
    },
  }), 'utf8')

  // 假 fetch：只覆盖扫码三步（generate → poll[Set-Cookie] → nav），全程不联网。
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    const target = String(url)
    if (target.includes('/qrcode/generate')) {
      return Response.json({
        code: 0,
        data: {
          url: 'https://account.bilibili.com/h5/account-h5/auth/scan-web?qrcode_key=KEY',
          qrcode_key: 'KEY',
        },
      })
    }
    if (target.includes('/qrcode/poll')) {
      const headers = new Headers({ 'content-type': 'application/json' })
      headers.append('set-cookie', 'SESSDATA=SESS-LOGIN; Path=/; Domain=bilibili.com; HttpOnly; Secure')
      headers.append('set-cookie', 'bili_jct=JCT-LOGIN; Path=/; Domain=bilibili.com')
      headers.append('set-cookie', `DedeUserID=${UID}; Path=/; Domain=bilibili.com`)
      return new Response(JSON.stringify({ code: 0, data: { code: 0 } }), { status: 200, headers })
    }
    if (target.includes('/x/web-interface/nav')) {
      return Response.json({ code: 0, data: { isLogin: true, mid: UID, uname: NICK } })
    }
    throw new Error(`测试不该请求这个地址：${target}`)
  }
  t.after(() => {
    globalThis.fetch = originalFetch
    rmSync(homeRoot, { recursive: true, force: true })
  })

  const registered = []
  const disposers = []
  let revision = 0
  const credentials = {
    record: undefined,
    async readRecord() { return credentials.record },
    async modifyRecord(key, change) {
      const next = await change(credentials.record)
      credentials.record = next
      credentials.key = key
      return next
    },
  }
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
      if (name === 'dshHomePath') return () => homeRoot
      if (name === 'settings') return settings
      if (name === 'configEditor') return configEditor
      if (name === 'connection') return connection
      if (name === 'credentials') return credentials
      return undefined
    },
    inject(deps, callback) {
      for (const dep of deps) {
        if (dep === 'connection') callback({ connection, effect: (fn) => { disposers.push(fn()) } })
        if (dep === 'settings') callback({ settings, effect: (fn) => { disposers.push(fn()) } })
      }
    },
    effect: (fn) => { disposers.push(fn()) },
    interval: () => () => {},
    tools: { register: () => {} },
    logger: { info() {}, warn() {} },
    fiber: {},
  }
  t.after(() => {
    for (const dispose of disposers) {
      const cleanup = dispose()
      if (cleanup && typeof cleanup.then === 'function') cleanup.catch(() => {})
    }
  })

  apply(ctx, Config({ dshHome: homeRoot, autoEnabled: true }))
  assert.ok(readState()?.auto?.paused, '启动后保持登录过期暂停')

  const startRoute = registered.find((route) => route.path === '/api/6657-repeat/login/start')
  const started = await (await startRoute.fetch(new Request(`${API}/login/start`, { method: 'POST' }))).json()
  assert.equal(started.ok, true)
  assert.equal(started.key, 'KEY')

  const pollRoute = registered.find((route) => route.path === '/api/6657-repeat/login/poll')
  const polled = await (await pollRoute.fetch(new Request(`${API}/login/poll?key=KEY`))).json()
  assert.equal(polled.ok, true)
  assert.equal(polled.state, 'ok')
  assert.deepEqual(polled.account, { uid: UID, nickname: NICK })

  // 扫码成功后路由回调 engine.onLoginVerified：同 UID 解除暂停，同时清掉平台等待。
  await until(() => readState()?.auto?.paused === null, '解除暂停')
  const saved = readState()
  assert.equal(saved.auto.notBefore, null)
  assert.equal(saved.login.boundUid, UID)
  assert.equal(saved.login.status, 'ok')
  assert.equal(credentials.key, 'dsh-6657-repeat/bilibili')
  assert.equal(credentials.record.kind, 'grant')
  assert.equal(credentials.record.payload.sessdata, 'SESS-LOGIN')
  assert.equal(existsSync(join(stateDir, 'credential.json')), false, '凭证只进凭据服务，不写明文文件')

  const statusRoute = registered.find((route) => route.path === '/api/6657-repeat/status')
  const view = await (await statusRoute.fetch(new Request(`${API}/status`))).json()
  assert.deepEqual(view.account.bound, { uid: UID, nickname: NICK })
  assert.equal(view.account.status, 'ok')
  assert.deepEqual(view.credentials, { service: 'ok', recordPresent: true, legacyFilePresent: false })

  // 脱敏诊断走真实装配：能复制文本与自检，且不包含刚保存的 SESSDATA。
  const diagnosticsRoute = registered.find((route) => route.path === '/api/6657-repeat/diagnostics')
  const report = await (await diagnosticsRoute.fetch(new Request(`${API}/diagnostics`))).json()
  assert.equal(report.ok, true)
  assert.match(report.text, /插件版本：0\.2\.0/)
  assert.match(report.text, new RegExp(`UID ${UID.slice(0, 3)}\\*\\*\\*${UID.slice(-3)}`))
  assert.deepEqual(report.checks.map((check) => check.id), ['credentials', 'settings', 'state-dir', 'llm', 'account', 'node'])
  assert.equal(JSON.stringify(report).includes('SESS-LOGIN'), false, '诊断不能带出凭证值')
  assert.equal(JSON.stringify(report).includes('JCT-LOGIN'), false, '诊断不能带出 csrf 值')
})

test('apply：没有凭据服务时拒绝扫码绑定，自动轮暂停为 credentials 且全程不联网', async (t) => {
  const homeRoot = mkdtempSync(join(tmpdir(), 'repeat-no-credentials-'))
  const stateFile = join(homeRoot, '6657-repeat', 'state.json')
  const readState = () => {
    try {
      return JSON.parse(readFileSync(stateFile, 'utf8'))
    } catch {
      return null
    }
  }
  const registered = []
  const disposers = []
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
      if (name === 'dshHomePath') return () => homeRoot
      if (name === 'connection') return connection
      return undefined
    },
    inject(deps, callback) {
      for (const dep of deps) {
        if (dep === 'connection') callback({ connection, effect: (fn) => { disposers.push(fn()) } })
      }
    },
    effect: (fn) => { disposers.push(fn()) },
    interval: () => () => {},
    tools: { register: () => {} },
    logger: { info() {}, warn() {} },
    fiber: {},
  }

  const offline = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    offline.push(String(url))
    throw new Error('测试不该联网')
  }
  t.after(() => {
    globalThis.fetch = originalFetch
    for (const dispose of disposers) {
      try {
        const cleanup = typeof dispose === 'function' ? dispose() : null
        if (cleanup && typeof cleanup.then === 'function') cleanup.catch(() => {})
      } catch {
        // 已移除的路由在清理时可能重复 dispose。
      }
    }
    rmSync(homeRoot, { recursive: true, force: true })
  })

  apply(ctx, Config({ autoEnabled: true, dshHome: homeRoot }))

  const startRoute = registered.find((route) => route.path === '/api/6657-repeat/login/start')
  const started = await (await startRoute.fetch(new Request(`${API}/login/start`, { method: 'POST' }))).json()
  assert.deepEqual(started, {
    ok: false,
    error: 'DSH 缺少凭据服务，无法保存登录凭证；请在带凭据服务的桌面 profile 中使用',
  })

  // 启动 tick 到期即跑一轮：账号核验先失败，不访问网络、不发送，然后按 credentials 暂停。
  await until(() => readState()?.auto?.paused?.kind === 'credentials', '凭据暂停')
  const saved = readState()
  assert.match(saved.auto.paused.reason, /缺少凭据服务/)
  assert.equal(saved.results.lastAuto.outcome, 'error')
  assert.equal(saved.results.lastAuto.send, null, '没有发送任何内容')

  // 登录失败轮次也要留下可追溯的跟楼记录（#20）：engine 在状态落盘后追加 records.json。
  const recordsPath = join(homeRoot, '6657-repeat', 'records.json')
  await until(() => existsSync(recordsPath), '跟楼记录落盘')
  const records = JSON.parse(readFileSync(recordsPath, 'utf8'))
  assert.equal(records.rounds.length, 1)
  assert.equal(records.rounds[0].mode, 'auto')
  assert.equal(records.rounds[0].outcome, 'error')
  assert.deepEqual(records.rounds[0].sends, [])

  const runRoute = registered.find((route) => route.path === '/api/6657-repeat/run')
  const denied = await (await runRoute.fetch(new Request(`${API}/run`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mode: 'auto' }),
  }))).json()
  assert.equal(denied.ok, false)
  assert.match(denied.error, /缺少凭据服务/)
  assert.deepEqual(offline, [], '缺少凭据服务时不得发起任何网络请求')
})
