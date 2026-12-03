// 扫码登录的 start/poll 测试（合成账号与假 fetch，不联网、不写真实数据目录）。
// verify/verifyCached 的核验逻辑在 login-verify.test.mjs；共用 harness 见 fixtures/login-harness.mjs。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLogin } from '../lib/login.mjs'
import { emptyState } from '../lib/state.mjs'
import {
  NOW, SECRET, BILI_JCT, UID, NICK,
  biliHeaders, jsonResponse, makeFetch, hangingFetch, makeCredentials, makeLogin,
} from './fixtures/login-harness.mjs'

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

test('start 超时：注入短超时后抛超时错误，不泄露凭证', async () => {
  const { login } = makeLogin({ fetchImpl: hangingFetch().fetchImpl, fetchTimeoutMs: 20 })
  await assert.rejects(() => login.start(), (error) => {
    assert.match(error.message, /二维码/)
    assert.match(error.message, /超时/)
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

test('poll 超时：返回 error 文案，不泄露凭证', async () => {
  const { login } = makeLogin({ fetchImpl: hangingFetch().fetchImpl, fetchTimeoutMs: 20 })
  const result = await login.poll('KEY')
  assert.equal(result.state, 'error')
  assert.match(result.error, /超时/)
  assert.equal(JSON.stringify(result).includes(SECRET), false)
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
