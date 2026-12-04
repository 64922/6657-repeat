// `/api/6657-repeat/*` 路由处理器测试（假 deps + 假 Request/Response，不联网）。
// 真正装配 apply 的接线测试在 routes-wiring.test.mjs。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { appendRoundRecord, readRecords, sessionScope } from '../lib/records.mjs'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRoutes } from '../lib/routes.mjs'

const BASE = 'http://127.0.0.1:53416'
const API = `${BASE}/api/6657-repeat`
const NOW = Date.parse('2026-12-04T12:00:00.000Z')
const HOUR = 3600_000

function roundOf(startedAt) {
  return {
    mode: 'readonly',
    startedAt,
    finishedAt: startedAt + 1000,
    outcome: 'none',
    reason: '未发现合格楼',
    examined: { videos: 1, roots: 0, threads: 0, candidates: 0, perVideo: [] },
    evaluated: [],
    picks: [],
    sends: [],
    notSelected: [],
    skipCounts: { 'no-roots': 1 },
  }
}

function makeDeps(overrides = {}) {
  const calls = {
    getStatus: 0,
    saveConfig: [],
    startRun: [],
    resume: 0,
    loginStart: 0,
    loginPoll: [],
    getDiagnostics: 0,
    judgeSample: 0,
    getRecords: [],
    getWorkspaces: 0,
    getSessionScope: [],
  }
  const deps = {
    getStatus: async () => { calls.getStatus += 1; return { ok: true, now: 1, marker: 'status' } },
    saveConfig: async (body) => { calls.saveConfig.push(body); return { ok: true, config: { intervalHours: 12 }, revision: 3 } },
    startRun: async (mode) => { calls.startRun.push(mode); return { started: true, mode } },
    resume: async () => { calls.resume += 1; return { ok: true } },
    getDiagnostics: async () => {
      calls.getDiagnostics += 1
      return {
        text: '自动跟楼脱敏诊断\n插件版本：0.2.0',
        checks: [{ id: 'credentials', label: '凭据服务', ok: true, detail: '凭据服务可用' }],
      }
    },
    judgeSample: async () => {
      calls.judgeSample += 1
      return {
        ok: true,
        sample: { title: '样例标题', root: '样例主楼', recent: ['样例回复甲', '样例回复乙'] },
        decision: { follow: true, commonReaction: false, reason: '接梗', evidence: ['样例回复乙'] },
        model: { provider: 'deepseek-official', model: 'deepseek-flash', source: 'fixed' },
      }
    },
    // 跟楼记录（#20）：测试里用真实 records 模块的读取/匹配，路由只做参数解析与透传。
    getRecords: async (limit) => {
      calls.getRecords.push(limit)
      return { total: 0, rounds: [] }
    },
    getWorkspaces: async () => {
      calls.getWorkspaces += 1
      return [{ path: 'D:\\6657-repeat', name: '工作区甲' }]
    },
    getSessionScope: async (session) => {
      calls.getSessionScope.push(session)
      return sessionScope({ scope: 'D:\\6657-repeat', session, workspaces: [] })
    },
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
  assert.equal(routes.length, 11)
  const expected = [
    ['/api/6657-repeat/status', ['GET']],
    ['/api/6657-repeat/config', ['POST']],
    ['/api/6657-repeat/run', ['POST']],
    ['/api/6657-repeat/resume', ['POST']],
    ['/api/6657-repeat/login/start', ['POST']],
    ['/api/6657-repeat/login/poll', ['GET']],
    ['/api/6657-repeat/records', ['GET']],
    ['/api/6657-repeat/workspaces', ['GET']],
    ['/api/6657-repeat/session-scope', ['GET']],
    ['/api/6657-repeat/diagnostics', ['GET']],
    ['/api/6657-repeat/judge/sample', ['POST']],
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

test('POST /run 空体按只读处理；非空非法 JSON 返回 400（ARCH §5）', async () => {
  const { routes, calls } = makeDeps()
  const empty = await request(routes, '/api/6657-repeat/run', { method: 'POST' })
  assert.equal(empty.body.ok, true)
  const broken = await request(routes, '/api/6657-repeat/run', { method: 'POST', body: '{oops' })
  assert.equal(broken.response.status, 400)
  assert.equal(broken.body.ok, false)
  assert.deepEqual(calls.startRun, ['readonly'])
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

test('GET /diagnostics 返回脱敏文本与自检清单；内部异常折成业务错误', async () => {
  const { routes, calls } = makeDeps()
  const { response, body } = await request(routes, '/api/6657-repeat/diagnostics')
  assert.equal(response.status, 200)
  assert.equal(body.ok, true)
  assert.match(body.text, /脱敏诊断/)
  assert.deepEqual(body.checks, [{ id: 'credentials', label: '凭据服务', ok: true, detail: '凭据服务可用' }])
  assert.equal(calls.getDiagnostics, 1)

  const { routes: broken } = makeDeps({ getDiagnostics: async () => { throw new Error('诊断读取失败') } })
  const failed = await request(broken, '/api/6657-repeat/diagnostics')
  assert.equal(failed.response.status, 200)
  assert.equal(failed.body.ok, false)
  assert.match(failed.body.error, /诊断读取失败/)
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

test('POST /judge/sample 空体用内置样例返回判断与模型组合', async () => {
  const { routes, calls } = makeDeps()
  const { response, body } = await request(routes, '/api/6657-repeat/judge/sample', { method: 'POST' })
  assert.equal(response.status, 200)
  assert.deepEqual(body, {
    ok: true,
    sample: { title: '样例标题', root: '样例主楼', recent: ['样例回复甲', '样例回复乙'] },
    decision: { follow: true, commonReaction: false, reason: '接梗', evidence: ['样例回复乙'] },
    model: { provider: 'deepseek-official', model: 'deepseek-flash', source: 'fixed' },
  })
  assert.equal(calls.judgeSample, 1)
})

test('POST /judge/sample 模型不可用时返回 {ok:false,error}，仍是 HTTP 200', async () => {
  const { routes } = makeDeps({
    judgeSample: async () => ({ ok: false, error: '固定模型不可用；请到「检索与判读」改回跟随或改成可用模型' }),
  })
  const { response, body } = await request(routes, '/api/6657-repeat/judge/sample', { method: 'POST' })
  assert.equal(response.status, 200)
  assert.deepEqual(body, { ok: false, error: '固定模型不可用；请到「检索与判读」改回跟随或改成可用模型' })
})

test('POST /judge/sample 判读抛错也折成业务错误，不冒泡', async () => {
  const { routes } = makeDeps({
    judgeSample: async () => { throw new Error('模型输出不是合法 JSON 对象') },
  })
  const { response, body } = await request(routes, '/api/6657-repeat/judge/sample', { method: 'POST' })
  assert.equal(response.status, 200)
  assert.equal(body.ok, false)
  assert.match(body.error, /合法 JSON/)
})

test('POST /judge/sample 用的是内置样例：请求体不参与，空体与带体结果一致', async () => {
  const { routes, calls } = makeDeps()
  const empty = await request(routes, '/api/6657-repeat/judge/sample', { method: 'POST' })
  const withBody = await request(routes, '/api/6657-repeat/judge/sample', {
    method: 'POST',
    body: { root: '用户塞进来的主评论', follow: false },
  })
  assert.deepEqual(withBody.body, empty.body)
  assert.equal(withBody.body.sample.root, '样例主楼')
  assert.equal(calls.judgeSample, 2)
})

test('GET /records：新到旧、limit 缺省 20 并收敛到 1–50（边界不报错）', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'repeat-routes-records-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'records.json')
  // 55 轮写入后文件只保留最近 50 轮；最新的开始时间最大。
  for (let index = 0; index < 55; index += 1) appendRoundRecord(file, roundOf(NOW + index * HOUR))
  const { routes } = makeDeps({ getRecords: (limit) => readRecords(file, { limit }) })

  const defaulted = await request(routes, '/api/6657-repeat/records')
  assert.equal(defaulted.response.status, 200)
  assert.equal(defaulted.body.ok, true)
  assert.equal(defaulted.body.total, 50)
  assert.equal(defaulted.body.rounds.length, 20, '缺省 limit=20')
  assert.equal(defaulted.body.rounds[0].startedAt, NOW + 54 * HOUR, '新到旧排序')
  assert.equal(defaulted.body.rounds[0].id, `${NOW + 54 * HOUR}-readonly`)

  const one = await request(routes, '/api/6657-repeat/records?limit=1')
  assert.equal(one.body.rounds.length, 1)
  assert.equal(one.body.rounds[0].startedAt, NOW + 54 * HOUR)

  // 越界与非法值收敛到边界，不返回 400：limit 只影响展示条数。
  assert.equal((await request(routes, '/api/6657-repeat/records?limit=0')).body.rounds.length, 1)
  assert.equal((await request(routes, '/api/6657-repeat/records?limit=-3')).body.rounds.length, 1)
  assert.equal((await request(routes, '/api/6657-repeat/records?limit=51')).body.rounds.length, 50)
  assert.equal((await request(routes, '/api/6657-repeat/records?limit=abc')).body.rounds.length, 20)
})

test('GET /workspaces：透传宿主工作区列表；取不到（空数组）也可读', async () => {
  const { routes, calls } = makeDeps()
  const { response, body } = await request(routes, '/api/6657-repeat/workspaces')
  assert.equal(response.status, 200)
  assert.deepEqual(body, { ok: true, workspaces: [{ path: 'D:\\6657-repeat', name: '工作区甲' }] })
  assert.equal(calls.getWorkspaces, 1)

  const empty = makeDeps({ getWorkspaces: async () => [] })
  assert.deepEqual((await request(empty.routes, '/api/6657-repeat/workspaces')).body, { ok: true, workspaces: [] })
})

test('GET /session-scope：match 语义（大小写/斜杠/无 scope 视为 match）', async () => {
  const workspaces = [
    { path: 'D:\\6657-Repeat\\', title: '工作区甲', sessionIds: ['S-1'] },
    { path: 'E:/other', title: '工作区乙', sessionIds: ['S-9'] },
  ]
  const scopeOf = (scope) => (session) => sessionScope({ scope, session, workspaces })

  // 未配置工作区：不限制会话（match=true 表示“没有不匹配”，前端仍会因 scope 为空不注册视图）。
  const noScope = makeDeps({ getSessionScope: scopeOf('') })
  assert.deepEqual((await request(noScope.routes, '/api/6657-repeat/session-scope?session=S-9')).body, {
    ok: true,
    session: 'S-9',
    scope: '',
    workspace: { path: 'E:/other', name: '工作区乙' },
    match: true,
  })

  // 配置了工作区：同路径不同大小写/斜杠仍命中。
  const scoped = makeDeps({ getSessionScope: scopeOf('d:/6657-repeat') })
  const hit = await request(scoped.routes, '/api/6657-repeat/session-scope?session=S-1')
  assert.equal(hit.body.match, true)
  assert.deepEqual(hit.body.workspace, { path: 'D:\\6657-Repeat\\', name: '工作区甲' })
  assert.equal(hit.body.scope, 'd:/6657-repeat')

  // 别的会话 / 缺 session 参数：不匹配；缺 session 时也不能因此报错。
  assert.equal((await request(scoped.routes, '/api/6657-repeat/session-scope?session=S-9')).body.match, false)
  assert.equal((await request(scoped.routes, '/api/6657-repeat/session-scope')).body.match, false)
})
