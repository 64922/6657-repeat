import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createRoutes } from '../lib/routes.mjs'
import { apply, Config } from '../index.js'
import { emptyState } from '../lib/state.mjs'

const BASE = 'http://127.0.0.1:53416'
const API = `${BASE}/api/6657-repeat`

function makeDeps(overrides = {}) {
  const calls = {
    getStatus: 0,
    saveConfig: [],
    startRun: [],
    resume: 0,
    loginStart: 0,
    loginPoll: [],
  }
  const deps = {
    getStatus: async () => { calls.getStatus += 1; return { ok: true, now: 1, marker: 'status' } },
    saveConfig: async (body) => { calls.saveConfig.push(body); return { ok: true, config: { intervalHours: 12 }, revision: 3 } },
    startRun: async (mode) => { calls.startRun.push(mode); return { started: true, mode } },
    resume: async () => { calls.resume += 1; return { ok: true } },
    login: {
      async start() { calls.loginStart += 1; return { key: 'KEY', svg: '<svg/>', url: 'https://example.invalid', expiresAt: 123 } },
      async poll(key) { calls.loginPoll.push(key); return { state: 'waiting' } },
    },
    ...overrides,
  }
  return { routes: createRoutes(deps), calls }
}

function findRoute(routes, path, method) {
  const route = routes.find((item) => item.path === path && item.methods.includes(method))
  assert.ok(route, `缺少路由 ${method} ${path}`)
  return route
}

async function request(routes, path, { method = 'GET', body } = {}) {
  const pathname = path.split('?')[0]
  const route = findRoute(routes, pathname, method)
  const init = { method }
  if (body !== undefined) {
    init.body = typeof body === 'string' ? body : JSON.stringify(body)
    init.headers = { 'content-type': 'application/json' }
  }
  const response = await route.fetch(new Request(`${BASE}${path}`, init))
  return { response, body: await response.json() }
}

test('路由表形状：全部在 /api/6657-repeat 下，buffered，方法受限', () => {
  const { routes } = makeDeps()
  assert.ok(Array.isArray(routes))
  assert.equal(routes.length, 6)
  const expected = [
    ['/api/6657-repeat/status', ['GET']],
    ['/api/6657-repeat/config', ['POST']],
    ['/api/6657-repeat/run', ['POST']],
    ['/api/6657-repeat/resume', ['POST']],
    ['/api/6657-repeat/login/start', ['POST']],
    ['/api/6657-repeat/login/poll', ['GET']],
  ]
  for (const [path, methods] of expected) {
    const route = routes.find((item) => item.path === path)
    assert.ok(route, `缺少 ${path}`)
    assert.deepEqual(route.methods, methods)
    assert.equal(route.requestBody, 'buffered')
    assert.equal(typeof route.fetch, 'function')
  }
})

test('GET /status 原样返回状态视图', async () => {
  const { routes, calls } = makeDeps()
  const { response, body } = await request(routes, '/api/6657-repeat/status')
  assert.equal(response.status, 200)
  assert.deepEqual(body, { ok: true, now: 1, marker: 'status' })
  assert.equal(calls.getStatus, 1)
})

test('GET /status 内部异常折成 200 + {ok:false}，不冒泡成框架 400', async () => {
  const { routes } = makeDeps({ getStatus: async () => { throw new Error('状态读取失败') } })
  const { response, body } = await request(routes, '/api/6657-repeat/status')
  assert.equal(response.status, 200)
  assert.equal(body.ok, false)
  assert.match(body.error, /状态读取失败/)
})

test('POST /config 成功返回最新配置与 revision', async () => {
  const { routes, calls } = makeDeps()
  const { response, body } = await request(routes, '/api/6657-repeat/config', {
    method: 'POST',
    body: { intervalHours: 12 },
  })
  assert.equal(response.status, 200)
  assert.deepEqual(body, { ok: true, config: { intervalHours: 12 }, revision: 3 })
  assert.deepEqual(calls.saveConfig, [{ intervalHours: 12 }])
})

test('POST /config 非法 JSON 返回 400；业务校验失败返回 200 + {ok:false}', async () => {
  const { routes } = makeDeps({
    saveConfig: async () => ({ ok: false, error: 'intervalHours 必须是正整数' }),
  })
  const bad = await request(routes, '/api/6657-repeat/config', { method: 'POST', body: '{oops' })
  assert.equal(bad.response.status, 400)
  assert.equal(bad.body.ok, false)
  assert.equal(typeof bad.body.error, 'string')

  const rejected = await request(routes, '/api/6657-repeat/config', {
    method: 'POST',
    body: { intervalHours: 0 },
  })
  assert.equal(rejected.response.status, 200)
  assert.deepEqual(rejected.body, { ok: false, error: 'intervalHours 必须是正整数' })
})

test('POST /config 处理器自己抛错也折成业务错误', async () => {
  const { routes } = makeDeps({ saveConfig: async () => { throw new Error('设置服务不可用') } })
  const { response, body } = await request(routes, '/api/6657-repeat/config', {
    method: 'POST',
    body: { intervalHours: 5 },
  })
  assert.equal(response.status, 200)
  assert.equal(body.ok, false)
  assert.match(body.error, /设置服务不可用/)
})

test('POST /run 透传模式并返回 started；缺省为只读', async () => {
  const { routes, calls } = makeDeps()
  const explicit = await request(routes, '/api/6657-repeat/run', { method: 'POST', body: { mode: 'auto' } })
  assert.deepEqual(explicit.body, { ok: true, started: true, mode: 'auto' })
  const fallback = await request(routes, '/api/6657-repeat/run', { method: 'POST' })
  assert.deepEqual(fallback.body, { ok: true, started: true, mode: 'readonly' })
  assert.deepEqual(calls.startRun, ['auto', 'readonly'])
})

test('POST /run 被 engine 拒绝时带出 error 与运行快照', async () => {
  const running = { mode: 'readonly', startedAt: 1, maySend: false, progress: null }
  const { routes } = makeDeps({
    startRun: async (mode) => (mode === 'auto'
      ? { started: false, error: '请先启用自动跟楼' }
      : { started: false, error: '已有一轮正在运行', running }),
  })
  const denied = await request(routes, '/api/6657-repeat/run', { method: 'POST', body: { mode: 'auto' } })
  assert.equal(denied.response.status, 200)
  assert.deepEqual(denied.body, { ok: false, error: '请先启用自动跟楼' })

  const conflict = await request(routes, '/api/6657-repeat/run', { method: 'POST', body: { mode: 'readonly' } })
  assert.deepEqual(conflict.body, { ok: false, error: '已有一轮正在运行', running })
})

test('POST /run 空体或非法 JSON 都按只读处理，不返回 400', async () => {
  const { routes, calls } = makeDeps()
  const empty = await request(routes, '/api/6657-repeat/run', { method: 'POST' })
  assert.equal(empty.body.ok, true)
  const broken = await request(routes, '/api/6657-repeat/run', { method: 'POST', body: '{oops' })
  assert.equal(broken.response.status, 200)
  assert.equal(broken.body.mode, 'readonly')
  assert.deepEqual(calls.startRun, ['readonly', 'readonly'])
})

test('POST /resume 清暂停', async () => {
  const { routes, calls } = makeDeps()
  const { body } = await request(routes, '/api/6657-repeat/resume', { method: 'POST' })
  assert.deepEqual(body, { ok: true })
  assert.equal(calls.resume, 1)
})

test('POST /login/start 返回二维码信息', async () => {
  const { routes, calls } = makeDeps()
  const { body } = await request(routes, '/api/6657-repeat/login/start', { method: 'POST' })
  assert.deepEqual(body, { ok: true, key: 'KEY', svg: '<svg/>', url: 'https://example.invalid', expiresAt: 123 })
  assert.equal(calls.loginStart, 1)
})

test('GET /login/poll 缺 key 返回 400；有 key 透传状态（含 mismatch 业务态）', async () => {
  const { routes, calls } = makeDeps()
  const missing = await request(routes, '/api/6657-repeat/login/poll')
  assert.equal(missing.response.status, 400)
  assert.equal(missing.body.ok, false)

  const waiting = await request(routes, '/api/6657-repeat/login/poll?key=KEY')
  assert.deepEqual(waiting.body, { ok: true, state: 'waiting' })
  assert.deepEqual(calls.loginPoll, ['KEY'])

  const { routes: mismatchRoutes } = makeDeps({
    login: {
      async start() { return {} },
      async poll() { return { state: 'mismatch', error: '当前扫码账号与已绑定账号不一致' } },
    },
  })
  const mismatch = await request(mismatchRoutes, '/api/6657-repeat/login/poll?key=KEY')
  assert.equal(mismatch.response.status, 200)
  assert.deepEqual(mismatch.body, { ok: true, state: 'mismatch', error: '当前扫码账号与已绑定账号不一致' })
})

test('login/start 抛错折成业务错误；未知路径 404', async () => {
  const { routes } = makeDeps({
    login: {
      async start() { throw new Error('获取二维码失败：HTTP 502') },
      async poll() { return { state: 'waiting' } },
    },
  })
  const failed = await request(routes, '/api/6657-repeat/login/start', { method: 'POST' })
  assert.equal(failed.response.status, 200)
  assert.equal(failed.body.ok, false)
  assert.match(failed.body.error, /二维码/)

  // connection 只注册精确路径；每个处理器对不匹配的 path 兜底 404，避免误处理。
  const statusRoute = findRoute(routes, '/api/6657-repeat/status', 'GET')
  const response = await statusRoute.fetch(new Request(`${API}/unknown`))
  assert.equal(response.status, 404)
  const body = await response.json()
  assert.equal(body.ok, false)
  assert.match(body.error, /unknown/)
})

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

  assert.doesNotThrow(() => apply(ctx, Config({})))
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(tools.length, 2)
  assert.equal(registered.length, 6)

  const statusRoute = registered.find((route) => route.path === '/api/6657-repeat/status')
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
    login: { boundUid: '3747590598299555', nickname: '测试专用号', lastVerifiedAt: Date.now(), status: 'ok' },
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
    '/api/6657-repeat/login/poll',
    '/api/6657-repeat/login/start',
    '/api/6657-repeat/resume',
    '/api/6657-repeat/run',
    '/api/6657-repeat/status',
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
  assert.equal(view.account.bound.uid, '3747590598299555')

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
