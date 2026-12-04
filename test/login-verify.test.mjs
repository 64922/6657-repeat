// 已保存凭证的核验（verify/verifyCached）与 status 视图测试。
// 扫码出码/轮询在 login.test.mjs；共用 harness 见 fixtures/login-harness.mjs，全程假 fetch、不联网。
// 凭证只来自 DSH 凭据服务（ADR 0005），这里不再构造明文文件作为凭证来源。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLogin } from '../lib/login.mjs'
import { emptyState } from '../lib/state.mjs'
import {
  NOW, UID, NICK, makeFetch, hangingFetch, makeCredentials, makeLogin,
} from './fixtures/login-harness.mjs'

function verifyRecord(overrides = {}) {
  return {
    kind: 'grant',
    payload: {
      sessdata: 'SESS-VERIFY',
      biliJct: 'JCT-VERIFY',
      buvid3: 'BUVID-VERIFY',
      dedeUserId: UID,
      savedAt: NOW - 10_000,
      ...overrides,
    },
  }
}

function serviceLogin({ credentials, state, fetchImpl, clock = { now: () => NOW }, fetchTimeoutMs }) {
  return createLogin({
    ctx: { get: (name) => (name === 'credentials' ? credentials : undefined) },
    fetchImpl,
    now: clock.now,
    state,
    persist: async () => {},
    qrSvg: async () => '<svg/>',
    fetchTimeoutMs,
  })
}

test('verify：无凭证返回 NOT_LOGGED_IN，状态置 none，不发 nav', async () => {
  const { fetchImpl, calls } = makeFetch()
  const { login, state, persisted } = makeLogin({ fetchImpl })
  const result = await login.verify()
  assert.equal(result.ok, false)
  assert.equal(result.error.kind, 'auth')
  assert.equal(result.error.code, 'NOT_LOGGED_IN')
  assert.equal(result.error.at, NOW)
  assert.equal(state.login.status, 'none')
  assert.equal(state.login.lastVerifiedAt, NOW)
  assert.equal(persisted.length, 1)
  assert.equal(calls.length, 0)
})

test('verify：使用凭据服务记录调 nav，-101 返回 LOGIN_EXPIRED 并把绑定状态置 expired', async () => {
  const state = emptyState()
  state.login = { boundUid: UID, nickname: NICK, lastVerifiedAt: NOW - 1000, status: 'ok' }
  const credentials = makeCredentials({ record: verifyRecord() })
  const { fetchImpl, calls } = makeFetch({ nav: { code: -101, data: { isLogin: false } } })
  const login = serviceLogin({ credentials, state, fetchImpl })
  const result = await login.verify()

  assert.equal(result.ok, false)
  assert.equal(result.error.kind, 'auth')
  assert.equal(result.error.code, 'LOGIN_EXPIRED')
  assert.equal(result.error.at, NOW)
  assert.equal(state.login.status, 'expired')
  assert.equal(state.login.boundUid, UID)
  assert.equal(state.login.lastVerifiedAt, NOW)
  // nav 使用凭据服务里的 cookie；错误结果与状态都不含 SESSDATA。
  assert.match(calls[0].headers.Cookie, /SESSDATA=SESS-VERIFY/)
  assert.equal(JSON.stringify(result).includes('SESS-VERIFY'), false)
  assert.equal(JSON.stringify(state).includes('SESS-VERIFY'), false)
})

test('verify：nav 成功返回 uid/nickname，首次验证顺带写入绑定账号', async () => {
  const state = emptyState()
  const credentials = makeCredentials({ record: verifyRecord() })
  const { fetchImpl } = makeFetch({ nav: { code: 0, data: { isLogin: true, mid: UID, uname: NICK } } })
  const login = serviceLogin({ credentials, state, fetchImpl })
  const result = await login.verify()

  assert.deepEqual(result, { ok: true, uid: UID, nickname: NICK, match: true })
  assert.equal(state.login.boundUid, UID)
  assert.equal(state.login.nickname, NICK)
  assert.equal(state.login.status, 'ok')
  assert.equal(state.login.lastVerifiedAt, NOW)
})

test('verify：登录 UID 与绑定 UID 不一致时返回 match=false 且不覆盖绑定', async () => {
  const state = emptyState()
  state.login = { boundUid: '111', nickname: '原账号', lastVerifiedAt: null, status: 'ok' }
  const credentials = makeCredentials({ record: verifyRecord({ dedeUserId: '222' }) })
  const { fetchImpl } = makeFetch({ nav: { code: 0, data: { isLogin: true, mid: '222', uname: '别的号' } } })
  const login = serviceLogin({ credentials, state, fetchImpl })
  const result = await login.verify()
  assert.equal(result.ok, true)
  assert.equal(result.match, false)
  assert.equal(state.login.boundUid, '111')
  assert.equal(state.login.nickname, '别的号')
  assert.equal(state.login.status, 'mismatch')
})

test('verify：网络错误原样返回 unknown/NETWORK，不改登录状态，也不写盘', async () => {
  const state = emptyState()
  const before = structuredClone(state)
  const credentials = makeCredentials({ record: verifyRecord() })
  const { fetchImpl } = makeFetch({ navError: new Error('socket hang up') })
  const login = serviceLogin({ credentials, state, fetchImpl })
  const result = await login.verify()
  assert.equal(result.ok, false)
  assert.equal(result.error.kind, 'unknown')
  assert.equal(result.error.code, 'NETWORK')
  assert.match(result.error.message, /socket/)
  assert.deepEqual(state, before)
})

test('verify 超时：nav 无响应映射为 unknown/TIMEOUT，不写登录状态、不泄露凭证', async () => {
  const state = emptyState()
  state.login = { boundUid: UID, nickname: NICK, lastVerifiedAt: NOW - 1000, status: 'ok' }
  const before = structuredClone(state)
  const credentials = makeCredentials({ record: verifyRecord() })
  const login = serviceLogin({ credentials, state, fetchImpl: hangingFetch().fetchImpl, fetchTimeoutMs: 20 })
  const result = await login.verify()
  assert.equal(result.ok, false)
  assert.equal(result.error.kind, 'unknown')
  assert.equal(result.error.code, 'TIMEOUT')
  assert.match(result.error.message, /超时/)
  assert.equal(JSON.stringify(result).includes('SESS-VERIFY'), false)
  assert.deepEqual(state, before)
})

test('verify 只读凭据服务记录：家目录旧版明文文件存在也不读取', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'repeat-login-'))
  const legacy = join(dir, 'credential.json')
  writeFileSync(legacy, JSON.stringify({ sessdata: 'SESS-FROM-FILE', dedeUserId: UID }), 'utf8')
  try {
    const { fetchImpl, calls } = makeFetch({ nav: { code: 0, data: { isLogin: true, mid: UID, uname: NICK } } })
    const credentials = makeCredentials({ record: verifyRecord({ sessdata: 'SESS-FROM-SERVICE' }) })
    const login = createLogin({
      ctx: { get: (name) => (name === 'credentials' ? credentials : undefined) },
      fetchImpl,
      now: () => NOW,
      dir,
      state: emptyState(),
      persist: async () => {},
      qrSvg: async () => '<svg/>',
    })
    const result = await login.verify()
    assert.equal(result.ok, true)
    assert.match(calls[0].headers.Cookie, /SESSDATA=SESS-FROM-SERVICE/)
    assert.equal(credentials.reads, 1)
    assert.ok(existsSync(legacy), '旧文件保留在原处，由用户自己删除')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('verifyCached：60 秒内复用结果不重复请求，过期后重新验证', async () => {
  // now 必须是每次调用都读 clock.current 的函数，不能在创建时把值捕获死。
  const clock = { current: NOW, now: () => clock.current }
  const credentials = makeCredentials({ record: verifyRecord() })
  const { fetchImpl, calls } = makeFetch({ nav: { code: 0, data: { isLogin: true, mid: UID, uname: NICK } } })
  const login = serviceLogin({ credentials, state: emptyState(), fetchImpl, clock })

  const first = await login.verifyCached()
  assert.equal(first.ok, true)
  assert.equal(first.cached, undefined)
  assert.equal(calls.length, 1)

  const second = await login.verifyCached()
  assert.equal(second.ok, true)
  assert.equal(second.cached, true)
  assert.equal(calls.length, 1)

  clock.current = NOW + 60_001
  const third = await login.verifyCached()
  assert.equal(third.ok, true)
  assert.equal(calls.length, 2)
})

test('verifyCached：无凭证时缓存 none，不反复读盘/请求', async () => {
  const { fetchImpl, calls } = makeFetch()
  const { login } = makeLogin({ fetchImpl })
  const first = await login.verifyCached()
  const second = await login.verifyCached()
  assert.equal(first.ok, false)
  assert.equal(second.cached, true)
  assert.equal(calls.length, 0)
})

test('verifyCached：网络错误也记录最近尝试时间，60 秒内不重复打 nav', async () => {
  const clock = { current: NOW, now: () => clock.current }
  const state = emptyState()
  // 上次成功核验在 10 分钟前：状态缓存已过期，第一次必须真的请求。
  state.login = { boundUid: UID, nickname: NICK, lastVerifiedAt: NOW - 10 * 60_000, status: 'ok' }
  const before = structuredClone(state)
  const credentials = makeCredentials({ record: verifyRecord() })
  const { fetchImpl, calls } = makeFetch({ navError: new Error('socket hang up') })
  const login = serviceLogin({ credentials, state, fetchImpl, clock })

  const first = await login.verifyCached()
  assert.equal(first.ok, false)
  assert.equal(first.error.code, 'NETWORK')
  assert.equal(first.cached, undefined)
  assert.equal(calls.length, 1)
  // 网络错误不写登录状态（可能只是暂时断网，不能把登录判死）。
  assert.deepEqual(state, before)

  // 断网期间状态页每 5 秒轮询一次：第二次直接复用失败结果，不再请求。
  const second = await login.verifyCached()
  assert.equal(second.error.code, 'NETWORK')
  assert.equal(second.cached, true)
  assert.equal(calls.length, 1)

  clock.current = NOW + 60_001
  const third = await login.verifyCached()
  assert.equal(third.ok, false)
  assert.equal(calls.length, 2)
})

test('verifyCached：nav 未知结果（非 auth）同样节流，恢复后立刻重新尝试验证', async () => {
  const clock = { current: NOW, now: () => clock.current }
  const state = emptyState()
  state.login = { boundUid: UID, nickname: NICK, lastVerifiedAt: NOW - 10 * 60_000, status: 'ok' }
  const credentials = makeCredentials({ record: verifyRecord() })
  let recovered = false
  let navCalls = 0
  const base = makeFetch({ nav: { code: -352, message: '-352' } })
  // 同一个 login 实例内切换 nav 结果，验证节流不会把恢复后的成功也挡掉。
  const fetchImpl = async (url, options) => {
    if (String(url).includes('/x/web-interface/nav')) {
      navCalls += 1
      if (recovered) return Response.json({ code: 0, data: { isLogin: true, mid: UID, uname: NICK } })
    }
    return base.fetchImpl(url, options)
  }
  const login = serviceLogin({ credentials, state, fetchImpl, clock })

  const first = await login.verifyCached()
  assert.equal(first.ok, false)
  assert.equal(first.error.kind, 'unknown')
  assert.equal(navCalls, 1)

  const second = await login.verifyCached()
  assert.equal(second.cached, true)
  assert.equal(navCalls, 1)

  // 风控解除后（超过节流窗口）下一次轮询会重新请求并恢复登录态。
  clock.current = NOW + 60_001
  recovered = true
  const third = await login.verifyCached()
  assert.equal(third.ok, true)
  assert.equal(third.cached, undefined)
  assert.equal(navCalls, 2)
  assert.equal(state.login.status, 'ok')
})

test('status 返回绑定账号、状态与检查时间；无绑定时 bound 为 null', async () => {
  const { login, state } = makeLogin({ fetchImpl: makeFetch().fetchImpl })
  assert.deepEqual(login.status(), { bound: null, status: 'none', checkedAt: null })
  state.login = { boundUid: UID, nickname: NICK, lastVerifiedAt: NOW, status: 'ok' }
  assert.deepEqual(login.status(), { bound: { uid: UID, nickname: NICK }, status: 'ok', checkedAt: NOW })
  assert.equal(await login.cookieHeader(), '')
})
