// 登录测试共用的假替身（合成账号 UID/昵称，非真实账号）。
// 假 fetch 按 URL 分流 generate/poll/nav，凭证服务与临时目录都在本文件里构造，
// 让 login.test.mjs 与 login-verify.test.mjs 不各自复制一份 harness。

import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLogin } from '../../lib/login.mjs'
import { emptyState } from '../../lib/state.mjs'

export const NOW = Date.parse('2026-12-03T12:00:00.000Z')
export const SECRET = 'SESSDATA-SECRET-VALUE'
export const BILI_JCT = 'JCT-SECRET'
export const UID = '10001'
export const NICK = '专用号'

export const biliHeaders = [
  `SESSDATA=${SECRET}; Path=/; Domain=bilibili.com; HttpOnly; Secure`,
  `bili_jct=${BILI_JCT}; Path=/; Domain=bilibili.com`,
  `DedeUserID=${UID}; Path=/; Domain=bilibili.com`,
  'buvid3=BUVID-SECRET; Path=/',
  'DedeUserID__ckMd5=whatever; Path=/',
]

export function jsonResponse(body, { status = 200, setCookies = [] } = {}) {
  const headers = new Headers({ 'content-type': 'application/json' })
  for (const cookie of setCookies) headers.append('set-cookie', cookie)
  return new Response(JSON.stringify(body), { status, headers })
}

export function makeFetch({ generate, poll, nav, navError } = {}) {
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

/** 永不响应的 fetch：像真实 fetch 一样在 signal abort 时拒绝，用于验证超时。 */
export function hangingFetch() {
  const calls = []
  const fetchImpl = async (url, options = {}) => {
    calls.push(String(url))
    return new Promise((resolve, reject) => {
      const signal = options.signal
      const onAbort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
      if (signal?.aborted) onAbort()
      else signal?.addEventListener('abort', onAbort, { once: true })
    })
  }
  return { fetchImpl, calls }
}

export function makeCredentials({ record = undefined } = {}) {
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

export function makeLogin({
  fetchImpl,
  credentials = makeCredentials(),
  state = emptyState(),
  dir,
  persist,
  clock = { now: () => NOW },
  fetchTimeoutMs,
} = {}) {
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
    fetchTimeoutMs,
  })
  return { login, state, credentials, dir: dirPath, persisted, clock }
}
