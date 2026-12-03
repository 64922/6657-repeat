import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLogin } from '../lib/login.mjs'
import { emptyState } from '../lib/state.mjs'

const NOW = Date.parse('2026-12-03T12:00:00.000Z')
const UA = 'Mozilla/5.0'
const SECRET = 'SESSDATA-SECRET-VALUE'
const BILI_JCT = 'JCT-SECRET'
const UID = '3747590598299555'
const NICK = '罐头鱼的评论机'

const biliHeaders = [
  `SESSDATA=${SECRET}; Path=/; Domain=bilibili.com; HttpOnly; Secure`,
  `bili_jct=${BILI_JCT}; Path=/; Domain=bilibili.com`,
  `DedeUserID=${UID}; Path=/; Domain=bilibili.com`,
  'buvid3=BUVID-SECRET; Path=/',
  'DedeUserID__ckMd5=whatever; Path=/',
]

function jsonResponse(body, { status = 200, setCookies = [] } = {}) {
  const headers = new Headers({ 'content-type': 'application/json' })
  for (const cookie of setCookies) headers.append('set-cookie', cookie)
  return new Response(JSON.stringify(body), { status, headers })
}

function makeFetch({ generate, poll, nav, navError } = {}) {
  const calls = []
  const fetchImpl = async (url, options = {}) => {
    const target = String(url)
    calls.push({ url: target, headers: options.headers ?? {}, options })
    if (target.includes('/qrcode/generate')) {
      return jsonResponse(generate ?? {
        code: 0,
        data: { url: 'https://account.bilibili.com/h5/account-h5/auth/scan-web?qrcode_key=KEY', qrcode_key: 'KEY' },
      })
    }
    if (target.includes('/qrcode/poll')) {
      if (typeof poll === 'function') return poll(target, options)
      if (poll instanceof Response) return poll
      return jsonResponse(poll ?? { code: 0, data: { code: 86101 } })
    }
    if (target.includes('/x/web-interface/nav')) {
      if (navError) throw navError
      return jsonResponse(nav ?? { code: 0, data: { isLogin: true, mid: UID, uname: NICK } })
    }
    throw new Error(`测试不该请求这个地址：${target}`)
  }
  return { fetchImpl, calls }
}

function makeCredentials({ record = undefined } = {}) {
  const credentials = {
    record,
    writes: [],
    reads: 0,
    async readRecord() {
      credentials.reads += 1
      return credentials.record
    },
    async modifyRecord(key, change) {
      const next = await change(credentials.record)
      credentials.record = next
      credentials.writes.push({ key, next })
      return next
    },
  }
  return credentials
}

function makeLogin({ fetchImpl, credentials = makeCredentials(), state = emptyState(), dir, persist, clock = { now: () => NOW } } = {}) {
  const dirPath = dir ?? mkdtempSync(join(tmpdir(), 'repeat-login-'))
  const persisted = []
  const login = createLogin({
    ctx: { get: (name) => (name === 'credentials' ? credentials : undefined) },
    fetchImpl,
    now: clock.now,
    dir: dirPath,
    state,
    persist: persist ?? (async (snapshot) => { persisted.push(snapshot) }),
    qrSvg: async (url) => `<svg data-url="${url}"></svg>`,
  })
  return { login, state, credentials, dir: dirPath, persisted, clock }
}

test('start 申请二维码：记录 key/URL/过期时间，并生成 SVG', async () => {
  const { fetchImpl, calls } = makeFetch()
  const { login } = makeLogin({ fetchImpl })
  const started = await login.start()

  assert.equal(started.key, 'KEY')
  assert.match(started.url, /qrcode_key=KEY/)
  assert.match(started.svg, /^<svg/)
  assert.equal(started.expiresAt, NOW + 180_000)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'https://passport.bilibili.com/x/passport-login/web/qrcode/generate')
  assert.match(calls[0].headers['User-Agent'], /Mozilla/)
  assert.equal(calls[0].headers.Referer, 'https://www.bilibili.com/')
})

test('start 失败时抛出不含敏感值的错误', async () => {
  const { fetchImpl } = makeFetch({ generate: { code: -400, message: '请求错误', data: {} } })
  const { login } = makeLogin({ fetchImpl })
  await assert.rejects(() => login.start(), (error) => {
    assert.match(error.message, /二维码|出码/)
    assert.equal(error.message.includes(SECRET), false)
    return true
  })
})

test('默认 qrSvg 用 qrcode 生成可显示的 SVG（依赖可用性冒烟）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'repeat-login-'))
  try {
    const { fetchImpl } = makeFetch()
    const login = createLogin({
      ctx: { get: () => undefined },
      fetchImpl,
      now: () => NOW,
      dir,
      state: emptyState(),
      persist: async () => {},
      // 不注入 qrSvg：走真实的 qrcode.toString(url, { type:'svg', margin:1, width:240 })
    })
    const started = await login.start()
    assert.match(started.svg, /^<svg/)
    assert.match(started.svg, /width="240"/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('poll 四态映射：86101 等待、86090 已扫、86038 过期、其它为 error', async () => {
  const { login: waitingLogin } = makeLogin({
    fetchImpl: makeFetch({ poll: { code: 0, data: { code: 86101 } } }).fetchImpl,
  })
  assert.deepEqual(await waitingLogin.poll('KEY'), { state: 'waiting' })

  const { login: scannedLogin } = makeLogin({
    fetchImpl: makeFetch({ poll: { code: 0, data: { code: 86090 } } }).fetchImpl,
  })
  assert.deepEqual(await scannedLogin.poll('KEY'), { state: 'scanned' })

  const { login: expiredLogin } = makeLogin({
    fetchImpl: makeFetch({ poll: { code: 0, data: { code: 86038, message: '二维码已失效' } } }).fetchImpl,
  })
  assert.deepEqual(await expiredLogin.poll('KEY'), { state: 'expired' })

  const { login: unknownLogin } = makeLogin({
    fetchImpl: makeFetch({ poll: { code: 0, data: { code: 12345, message: '怪状态' } } }).fetchImpl,
  })
  const unknown = await unknownLogin.poll('KEY')
  assert.equal(unknown.state, 'error')
  assert.match(unknown.error, /怪状态/)
})

test('poll 成功：解析 Set-Cookie、nav 核对 UID、保存凭证并更新绑定账号', async () => {
  const state = emptyState()
  const credentials = makeCredentials()
  const { fetchImpl, calls } = makeFetch({
    poll: jsonResponse({ code: 0, data: { code: 0 } }, { setCookies: biliHeaders }),
    nav: { code: 0, data: { isLogin: true, mid: UID, uname: NICK } },
  })
  const { login, persisted, dir } = makeLogin({ fetchImpl, state, credentials })
  const result = await login.poll('KEY')

  assert.deepEqual(result, { state: 'ok', account: { uid: UID, nickname: NICK } })
  assert.equal(state.login.boundUid, UID)
  assert.equal(state.login.nickname, NICK)
  assert.equal(state.login.status, 'ok')
  assert.equal(state.login.lastVerifiedAt, NOW)
  assert.equal(persisted.length, 1)
  assert.equal(persisted[0].login.boundUid, UID)

  // nav 必须用刚拿到的 cookie 再核一次，而不是直接信二维码响应。
  const navCall = calls.find((call) => call.url.includes('/x/web-interface/nav'))
  assert.ok(navCall)
  assert.match(navCall.headers.Cookie, new RegExp(`SESSDATA=${SECRET}`))
  assert.match(navCall.headers.Cookie, /DedeUserID=/)

  // 有 credentials 服务时只写服务，不再另写文件。
  assert.equal(credentials.writes.length, 1)
  assert.equal(credentials.writes[0].key, 'dsh-6657-repeat/bilibili')
  assert.deepEqual(credentials.writes[0].next.kind, 'grant')
  assert.equal(credentials.writes[0].next.payload.sessdata, SECRET)
  assert.equal(credentials.writes[0].next.payload.biliJct, BILI_JCT)
  assert.equal(existsSync(join(dir, 'credential.json')), false)
  assert.equal((await login.cookieHeader()).includes(`SESSDATA=${SECRET}`), true)

  // 响应本身绝不能带凭证值。
  assert.equal(JSON.stringify(result).includes(SECRET), false)
  assert.equal(JSON.stringify(persisted).includes(SECRET), false)
})

test('poll 成功但 Set-Cookie 没有 SESSDATA 时返回 error，不保存', async () => {
  const credentials = makeCredentials()
  const { fetchImpl } = makeFetch({
    poll: jsonResponse({ code: 0, data: { code: 0 } }, { setCookies: ['buvid3=only'] }),
  })
  const { login, state } = makeLogin({ fetchImpl, credentials })
  const result = await login.poll('KEY')
  assert.equal(result.state, 'error')
  assert.match(result.error, /SESSDATA/)
  assert.equal(state.login.boundUid, null)
  assert.equal(credentials.writes.length, 0)
})

test('已绑定账号与扫码账号不一致时拒绝保存，绑定保持不变', async () => {
  const state = emptyState()
  state.login = { boundUid: '111', nickname: '原账号', lastVerifiedAt: NOW - 1000, status: 'ok' }
  const credentials = makeCredentials({ record: { kind: 'grant', payload: { sessdata: 'old' } } })
  const { fetchImpl } = makeFetch({
    poll: jsonResponse({ code: 0, data: { code: 0 } }, { setCookies: biliHeaders }),
    nav: { code: 0, data: { isLogin: true, mid: '222', uname: '另一个号' } },
  })
  const { login } = makeLogin({ fetchImpl, state, credentials })
  const result = await login.poll('KEY')

  assert.equal(result.state, 'mismatch')
  assert.equal(result.error, '当前扫码账号与已绑定账号不一致')
  assert.equal(state.login.boundUid, '111')
  assert.equal(state.login.nickname, '原账号')
  assert.equal(credentials.writes.length, 0)
  // 错误响应不泄漏新账号凭证。
  assert.equal(JSON.stringify(result).includes(SECRET), false)
})

test('没有 credentials 服务时回退到 <dir>/credential.json 原子写，cookieHeader 拼装完整', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'repeat-login-'))
  try {
    const { fetchImpl } = makeFetch({
      poll: jsonResponse({ code: 0, data: { code: 0 } }, { setCookies: biliHeaders }),
    })
    const login = createLogin({
      ctx: { get: () => undefined },
      fetchImpl,
      now: () => NOW,
      dir,
      state: emptyState(),
      persist: async () => {},
      qrSvg: async () => '<svg/>',
    })
    const result = await login.poll('KEY')
    assert.equal(result.state, 'ok')
    const file = join(dir, 'credential.json')
    assert.ok(existsSync(file))
    const saved = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(saved.sessdata, SECRET)
    assert.equal(saved.dedeUserId, UID)
    assert.deepEqual(saved.savedAt, NOW)

    const cookie = await login.cookieHeader()
    assert.equal(cookie, `SESSDATA=${SECRET}; bili_jct=${BILI_JCT}; buvid3=BUVID-SECRET; DedeUserID=${UID}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('csrf 从已保存凭证读取 bili_jct：无凭证返回空串，不打印也不写 state', async () => {
  const credentials = makeCredentials({
    record: { kind: 'grant', payload: { sessdata: SECRET, biliJct: BILI_JCT } },
  })
  const state = emptyState()
  const { login } = makeLogin({ fetchImpl: makeFetch().fetchImpl, state, credentials })

  const messages = []
  const originals = { log: console.log, warn: console.warn, error: console.error, info: console.info }
  for (const name of Object.keys(originals)) {
    console[name] = (...args) => { messages.push(args.map(String).join(' ')) }
  }
  try {
    assert.equal(await login.csrf(), BILI_JCT)
  } finally {
    Object.assign(console, originals)
  }
  assert.deepEqual(messages, [])
  assert.deepEqual(state, emptyState())
  assert.equal(credentials.writes.length, 0)

  const { login: anonymous } = makeLogin({ fetchImpl: makeFetch().fetchImpl, credentials: makeCredentials() })
  assert.equal(await anonymous.csrf(), '')
})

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

function withCredentialFile(dir, overrides = {}) {
  const file = join(dir, 'credential.json')
  writeFileSync(file, JSON.stringify({
    sessdata: 'SESS-VERIFY',
    biliJct: 'JCT-VERIFY',
    buvid3: 'BUVID-VERIFY',
    dedeUserId: UID,
    savedAt: NOW - 10_000,
    ...overrides,
  }), 'utf8')
  return file
}

function fileLogin({ dir, state, fetchImpl, clock = { now: () => NOW } }) {
  return createLogin({
    ctx: { get: () => undefined },
    fetchImpl,
    now: clock.now,
    dir,
    state,
    persist: async () => {},
    qrSvg: async () => '<svg/>',
  })
}

test('verify：使用文件凭证调 nav，-101 返回 LOGIN_EXPIRED 并把绑定状态置 expired', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'repeat-login-'))
  const state = emptyState()
  state.login = { boundUid: UID, nickname: NICK, lastVerifiedAt: NOW - 1000, status: 'ok' }
  try {
    withCredentialFile(dir)
    const { fetchImpl, calls } = makeFetch({ nav: { code: -101, data: { isLogin: false } } })
    const login = fileLogin({ dir, state, fetchImpl })
    const result = await login.verify()

    assert.equal(result.ok, false)
    assert.equal(result.error.kind, 'auth')
    assert.equal(result.error.code, 'LOGIN_EXPIRED')
    assert.equal(result.error.at, NOW)
    assert.equal(state.login.status, 'expired')
    assert.equal(state.login.boundUid, UID)
    assert.equal(state.login.lastVerifiedAt, NOW)
    // nav 使用凭证里的 cookie；错误结果与状态都不含 SESSDATA。
    assert.match(calls[0].headers.Cookie, /SESSDATA=SESS-VERIFY/)
    assert.equal(JSON.stringify(result).includes('SESS-VERIFY'), false)
    assert.equal(JSON.stringify(state).includes('SESS-VERIFY'), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('verify：nav 成功返回 uid/nickname，首次验证顺带写入绑定账号', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'repeat-login-'))
  const state = emptyState()
  try {
    withCredentialFile(dir)
    const { fetchImpl } = makeFetch({ nav: { code: 0, data: { isLogin: true, mid: UID, uname: NICK } } })
    const login = fileLogin({ dir, state, fetchImpl })
    const result = await login.verify()

    assert.deepEqual(result, { ok: true, uid: UID, nickname: NICK, match: true })
    assert.equal(state.login.boundUid, UID)
    assert.equal(state.login.nickname, NICK)
    assert.equal(state.login.status, 'ok')
    assert.equal(state.login.lastVerifiedAt, NOW)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('verify：登录 UID 与绑定 UID 不一致时返回 match=false 且不覆盖绑定', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'repeat-login-'))
  const state = emptyState()
  state.login = { boundUid: '111', nickname: '原账号', lastVerifiedAt: null, status: 'ok' }
  try {
    withCredentialFile(dir)
    const { fetchImpl } = makeFetch({ nav: { code: 0, data: { isLogin: true, mid: '222', uname: '别的号' } } })
    const login = fileLogin({ dir, state, fetchImpl })
    const result = await login.verify()
    assert.equal(result.ok, true)
    assert.equal(result.match, false)
    assert.equal(state.login.boundUid, '111')
    assert.equal(state.login.nickname, '别的号')
    assert.equal(state.login.status, 'mismatch')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('verify：网络错误原样返回 unknown/NETWORK，不改登录状态，也不写盘', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'repeat-login-'))
  const state = emptyState()
  const before = structuredClone(state)
  try {
    withCredentialFile(dir)
    const { fetchImpl } = makeFetch({ navError: new Error('socket hang up') })
    const login = fileLogin({ dir, state, fetchImpl })
    const result = await login.verify()
    assert.equal(result.ok, false)
    assert.equal(result.error.kind, 'unknown')
    assert.equal(result.error.code, 'NETWORK')
    assert.match(result.error.message, /socket/)
    assert.deepEqual(state, before)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('verify 优先使用 credentials 服务里的记录，而不是文件', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'repeat-login-'))
  try {
    withCredentialFile(dir)
    const { fetchImpl, calls } = makeFetch({ nav: { code: 0, data: { isLogin: true, mid: UID, uname: NICK } } })
    const credentials = makeCredentials({
      record: { kind: 'grant', payload: { sessdata: 'SESS-FROM-SERVICE', biliJct: 'j', buvid3: 'b', dedeUserId: UID } },
    })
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
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('verifyCached：60 秒内复用结果不重复请求，过期后重新验证', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'repeat-login-'))
  // now 必须是每次调用都读 clock.current 的函数，不能在创建时把值捕获死。
  const clock = { current: NOW, now: () => clock.current }
  try {
    withCredentialFile(dir)
    const { fetchImpl, calls } = makeFetch({ nav: { code: 0, data: { isLogin: true, mid: UID, uname: NICK } } })
    const login = fileLogin({ dir, state: emptyState(), fetchImpl, clock })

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
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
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
  const dir = mkdtempSync(join(tmpdir(), 'repeat-login-'))
  const clock = { current: NOW, now: () => clock.current }
  try {
    withCredentialFile(dir)
    const state = emptyState()
    // 上次成功核验在 10 分钟前：状态缓存已过期，第一次必须真的请求。
    state.login = { boundUid: UID, nickname: NICK, lastVerifiedAt: NOW - 10 * 60_000, status: 'ok' }
    const before = structuredClone(state)
    const { fetchImpl, calls } = makeFetch({ navError: new Error('socket hang up') })
    const login = fileLogin({ dir, state, fetchImpl, clock })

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
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('verifyCached：nav 未知结果（非 auth）同样节流，恢复后立刻重新尝试验证', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'repeat-login-'))
  const clock = { current: NOW, now: () => clock.current }
  try {
    withCredentialFile(dir)
    const state = emptyState()
    state.login = { boundUid: UID, nickname: NICK, lastVerifiedAt: NOW - 10 * 60_000, status: 'ok' }
    let recovered = false
    let navCalls = 0
    const base = makeFetch({ nav: { code: -352, message: '-352' } })
    // 同一个 login 实例内切换 nav 结果，验证节流不会把恢复后的成功也挡掉。
    const fetchImpl = async (url, options) => {
      if (String(url).includes('/x/web-interface/nav')) {
        navCalls += 1
        if (recovered) return jsonResponse({ code: 0, data: { isLogin: true, mid: UID, uname: NICK } })
      }
      return base.fetchImpl(url, options)
    }
    const login = fileLogin({ dir, state, fetchImpl, clock })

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
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('status 返回绑定账号、状态与检查时间；无绑定时 bound 为 null', async () => {
  const { login, state } = makeLogin({ fetchImpl: makeFetch().fetchImpl })
  assert.deepEqual(login.status(), { bound: null, status: 'none', checkedAt: null })
  state.login = { boundUid: UID, nickname: NICK, lastVerifiedAt: NOW, status: 'ok' }
  assert.deepEqual(login.status(), { bound: { uid: UID, nickname: NICK }, status: 'ok', checkedAt: NOW })
  assert.equal(await login.cookieHeader(), '')
})

