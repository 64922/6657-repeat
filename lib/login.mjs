// B 站扫码登录与专用账号核验。
//
// 为什么独立成模块：二维码协议、Set-Cookie 解析、nav 核验和凭证落点都属于登录
// 安全边界；设置页、engine 的 verifyAccount 与 /status 只消费这里的结果。
// 三条硬约束：
//   1. 凭证只进 ctx.credentials（键 dsh-6657-repeat/bilibili，kind:'grant'），
//      不写任何明文文件；服务缺失时绑定与发送都暂停（ADR 0005）。
//   2. 扫码成功后必须用新 cookie 再调 nav 取实际 mid/uname，不能直接信二维码响应。
//   3. 已绑定 UID 与扫码 UID 不一致时拒绝保存新凭证（错号继续暂停）。
// 任何返回值、错误消息和日志都不包含 cookie 值。

import QRCode from 'qrcode'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { DEFAULT_UA } from './net.mjs'

const GENERATE_URL = 'https://passport.bilibili.com/x/passport-login/web/qrcode/generate'
const POLL_URL = 'https://passport.bilibili.com/x/passport-login/web/qrcode/poll'
const NAV_URL = 'https://api.bilibili.com/x/web-interface/nav'
const REFERER = 'https://www.bilibili.com/'
const CREDENTIAL_KEY = 'dsh-6657-repeat/bilibili'
// 只用于检测旧版明文文件是否存在：检出即上报，不读取、不删除（ADR 0005）。
const LEGACY_CREDENTIAL_FILE = 'credential.json'
const LOGIN_UNAVAILABLE = 'DSH 缺少凭据服务，无法保存登录凭证；请在带凭据服务的桌面 profile 中使用'
const SEND_UNAVAILABLE = 'DSH 缺少凭据服务，已暂停绑定与发送'
const QR_TTL_MS = 180_000
const MAX_QR_SESSIONS = 20
const VERIFY_CACHE_MS = 60_000
// 登录流程在设置页的请求链路里：不设超时会让断网/半开连接把页面轮询一直挂住。
const FETCH_TIMEOUT_MS = 15_000

const browserHeaders = () => ({
  'User-Agent': DEFAULT_UA,
  Referer: REFERER,
  Accept: 'application/json, text/plain, */*',
  'Accept-Language': 'zh-CN,zh;q=0.9',
})

const defaultQrSvg = (url) => QRCode.toString(url, { type: 'svg', margin: 1, width: 240 })

function normalizeCredential(raw) {
  const source = raw && typeof raw === 'object' ? raw : {}
  return {
    sessdata: String(source.sessdata ?? source.SESSDATA ?? ''),
    biliJct: String(source.biliJct ?? source.bili_jct ?? ''),
    buvid3: String(source.buvid3 ?? ''),
    dedeUserId: String(source.dedeUserId ?? source.DedeUserID ?? ''),
    savedAt: Number(source.savedAt) || 0,
  }
}

/** Cookie 头只拼实际存在的字段；顺序按 B 站惯例，便于排查。 */
function cookieOf(credential) {
  if (!credential?.sessdata) return ''
  const pairs = [
    ['SESSDATA', credential.sessdata],
    ['bili_jct', credential.biliJct],
    ['buvid3', credential.buvid3],
    ['DedeUserID', credential.dedeUserId],
  ]
  return pairs.filter(([, value]) => value).map(([name, value]) => `${name}=${value}`).join('; ')
}

function setCookiesOf(headers) {
  try {
    if (typeof headers?.getSetCookie === 'function') return headers.getSetCookie()
    const raw = typeof headers?.get === 'function' ? headers.get('set-cookie') : ''
    return raw ? [raw] : []
  } catch {
    return []
  }
}

/** Set-Cookie 字符串 → 名称/值；只取我们需要的四个名字。 */
function cookieValues(list) {
  const values = {}
  for (const line of list) {
    const pair = String(line).split(';', 1)[0]
    const index = pair.indexOf('=')
    if (index <= 0) continue
    const name = pair.slice(0, index).trim()
    const value = pair.slice(index + 1).trim()
    if (['SESSDATA', 'bili_jct', 'DedeUserID', 'buvid3'].includes(name)) values[name] = value
  }
  return values
}

const errorAt = (kind, code, message, at) => ({ kind, code, message: String(message ?? ''), at })

export function createLogin({
  ctx,
  fetchImpl = globalThis.fetch,
  now = Date.now,
  dir,
  state,
  persist,
  qrSvg,
  fetchTimeoutMs = FETCH_TIMEOUT_MS,
}) {
  // key → 过期时间。key 不落盘：多标签页同时扫码天然隔离，重启后重新出码即可。
  const sessions = new Map()
  const renderQr = typeof qrSvg === 'function' ? qrSvg : defaultQrSvg

  /**
   * 带超时的 fetch：15 秒无响应即 abort，避免断网/半开连接把设置页请求挂死。
   * 外部 signal 与超时合并；超时抛 name=TimeoutError 的错误，由 fetchAccount 映射为 TIMEOUT。
   */
  const fetchWithTimeout = async (url, options = {}, signal) => {
    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => { timedOut = true; controller.abort() }, fetchTimeoutMs)
    const forwardAbort = () => controller.abort()
    if (signal) {
      if (signal.aborted) controller.abort()
      else signal.addEventListener('abort', forwardAbort, { once: true })
    }
    try {
      return await fetchImpl(url, { ...options, signal: controller.signal })
    } catch (error) {
      if (!timedOut) throw error
      const timeout = new Error(`请求超时（${Math.max(1, Math.round(fetchTimeoutMs / 1000))} 秒）`)
      timeout.name = 'TimeoutError'
      timeout.code = 'TIMEOUT'
      throw timeout
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener?.('abort', forwardAbort)
    }
  }

  const credentialsOf = () => {
    try {
      return ctx?.get?.('credentials')
    } catch {
      return undefined
    }
  }

  /**
   * 可用凭据服务必须同时能读能写：只读服务无法保存新登录，按缺失处理，
   * 避免“能核验旧号、却存不下新号”的半可用状态。
   */
  const credentialService = () => {
    const credentials = credentialsOf()
    if (credentials && typeof credentials.readRecord === 'function'
      && typeof credentials.modifyRecord === 'function') return credentials
    return null
  }

  /** 凭据服务缺失是宿主能力问题，不是「未登录」：engine 按 CREDENTIALS_UNAVAILABLE 暂停。 */
  const credentialsUnavailable = () =>
    errorAt('auth', 'CREDENTIALS_UNAVAILABLE', SEND_UNAVAILABLE, Number(now()))

  /** 旧版明文凭证文件是否存在；只 stats，不做内容读取。 */
  function legacyFilePresent() {
    if (!dir) return false
    try {
      return existsSync(join(dir, LEGACY_CREDENTIAL_FILE))
    } catch {
      return false
    }
  }

  function cleanupSessions() {
    const at = Number(now())
    for (const [key, session] of sessions) {
      if (session.expiresAt <= at) sessions.delete(key)
    }
  }

  function rememberSession(key, expiresAt) {
    sessions.set(key, { expiresAt })
    // 上限 20 个未完成的扫码会话，超出按插入顺序淘汰最老的。
    while (sessions.size > MAX_QR_SESSIONS) sessions.delete(sessions.keys().next().value)
  }

  async function saveCredential(credential) {
    const credentials = credentialService()
    if (!credentials) throw new Error(LOGIN_UNAVAILABLE)
    await credentials.modifyRecord(CREDENTIAL_KEY, async () => ({ kind: 'grant', payload: credential }))
  }

  async function readCredential() {
    const credentials = credentialService()
    if (!credentials) return null
    try {
      const record = await credentials.readRecord(CREDENTIAL_KEY)
      const payload = record?.payload
      if (payload && typeof payload === 'object') {
        const credential = normalizeCredential(payload)
        if (credential.sessdata) return credential
      }
    } catch {
      // 凭据服务异常按无凭证处理；不再回退明文文件，也不能因为读失败当已登录。
    }
    return null
  }

  /** /status 与诊断用：服务是否可用、是否已有记录、是否有旧版文件。 */
  async function credentialsInfo() {
    const credentials = credentialService()
    const service = credentials ? 'ok' : 'missing'
    let recordPresent = false
    if (credentials) {
      try {
        const record = await credentials.readRecord(CREDENTIAL_KEY)
        const payload = record?.payload
        recordPresent = Boolean(payload && typeof payload === 'object' && normalizeCredential(payload).sessdata)
      } catch {
        recordPresent = false
      }
    }
    return { service, recordPresent, legacyFilePresent: legacyFilePresent() }
  }

  /** 用给定 cookie 调 nav；返回 {ok:true,uid,nickname} 或规整后的 RoundError。 */
  async function fetchAccount(credential, signal) {
    let response
    try {
      response = await fetchWithTimeout(NAV_URL, {
        headers: { ...browserHeaders(), Cookie: cookieOf(credential) },
      }, signal)
    } catch (error) {
      // 调用方主动取消属于控制流；网络错误原样交给上层，不改登录状态。
      if (signal?.aborted) throw error
      const message = String(error?.message ?? error)
      return {
        ok: false,
        error: errorAt('unknown', error?.name === 'TimeoutError' ? 'TIMEOUT' : 'NETWORK', message, Number(now())),
      }
    }
    if (!response.ok) {
      return { ok: false, error: errorAt('unknown', response.status, `HTTP ${response.status}`, Number(now())) }
    }
    let body
    try {
      body = await response.json()
    } catch {
      return { ok: false, error: errorAt('unknown', 'INVALID_JSON', 'nav 响应不是有效 JSON', Number(now())) }
    }
    const data = body?.data
    if (body?.code === 0 && data?.isLogin === true && data.mid != null) {
      return { ok: true, uid: String(data.mid), nickname: String(data.uname ?? '') }
    }
    if (body?.code === -101) {
      return { ok: false, error: errorAt('auth', 'LOGIN_EXPIRED', '登录已过期，请重新扫码', Number(now())) }
    }
    return {
      ok: false,
      error: errorAt('unknown', body?.code ?? 'NAV_FAILED', body?.message ?? 'nav 响应异常', Number(now())),
    }
  }

  /** 申请二维码。返回的 svg 由 Host 生成，浏览器只负责显示 data URI。 */
  async function start() {
    // 没有凭据服务就没有可用的保存位置：先拒绝，连二维码接口都不请求。
    if (!credentialService()) throw new Error(LOGIN_UNAVAILABLE)
    cleanupSessions()
    let response
    try {
      response = await fetchWithTimeout(GENERATE_URL, { headers: browserHeaders() })
    } catch (error) {
      throw new Error(`获取二维码失败：${error?.message ?? error}`)
    }
    if (!response.ok) throw new Error(`获取二维码失败：HTTP ${response.status}`)
    let body
    try {
      body = await response.json()
    } catch {
      throw new Error('获取二维码失败：响应不是有效 JSON')
    }
    const data = body?.data
    if (body?.code !== 0 || !data?.qrcode_key || !data?.url) {
      throw new Error(`获取二维码失败：${body?.message || '响应缺少 qrcode_key 或 url'}`)
    }
    const svg = await renderQr(String(data.url))
    const key = String(data.qrcode_key)
    const expiresAt = Number(now()) + QR_TTL_MS
    rememberSession(key, expiresAt)
    return { key, svg, url: String(data.url), expiresAt }
  }

  /** 轮询一次扫码状态；成功时用 Set-Cookie 里的凭证调 nav 核对真实 UID。 */
  async function poll(key) {
    if (!key) return { state: 'error', error: '缺少二维码 key' }
    if (!credentialService()) return { state: 'error', error: LOGIN_UNAVAILABLE }
    cleanupSessions()
    const target = `${POLL_URL}?qrcode_key=${encodeURIComponent(key)}&source=main-fe-header`
    let response
    try {
      response = await fetchWithTimeout(target, { headers: browserHeaders(), redirect: 'manual' })
    } catch (error) {
      return { state: 'error', error: String(error?.message ?? error) }
    }
    const setCookies = setCookiesOf(response.headers)
    let body = null
    try {
      body = await response.json()
    } catch {
      // 轮询接口有时返回空体；按未知状态处理，前端可继续等下一轮。
    }
    const code = body?.data?.code
    if (code === 0) {
      const values = cookieValues(setCookies)
      const credential = normalizeCredential({
        sessdata: values.SESSDATA,
        biliJct: values.bili_jct,
        buvid3: values.buvid3,
        dedeUserId: values.DedeUserID,
        savedAt: Number(now()),
      })
      if (!credential.sessdata) {
        sessions.delete(key)
        return { state: 'error', error: '登录成功，但响应里没有 SESSDATA；请重新扫码' }
      }
      const account = await fetchAccount(credential)
      if (!account.ok) {
        sessions.delete(key)
        return { state: 'error', error: account.error.message }
      }
      const boundUid = state?.login?.boundUid ? String(state.login.boundUid) : ''
      if (boundUid && boundUid !== account.uid) {
        // 错号不保存凭证；绑定账号与状态都不动，自动跟楼保持暂停。
        sessions.delete(key)
        return { state: 'mismatch', error: '当前扫码账号与已绑定账号不一致' }
      }
      try {
        await saveCredential(credential)
      } catch (error) {
        sessions.delete(key)
        return { state: 'error', error: String(error?.message ?? error) }
      }
      state.login = {
        boundUid: account.uid,
        nickname: account.nickname,
        status: 'ok',
        lastVerifiedAt: Number(now()),
      }
      await persist?.(state)
      sessions.delete(key)
      return { state: 'ok', account: { uid: account.uid, nickname: account.nickname } }
    }

    const mapped = { 86101: 'waiting', 86090: 'scanned', 86038: 'expired' }[code]
    if (mapped) {
      if (mapped === 'expired') sessions.delete(key)
      return { state: mapped }
    }
    return {
      state: 'error',
      error: String(body?.data?.message || body?.message || `未知扫码状态 ${code ?? 'unknown'}`),
    }
  }

  /**
   * 用已保存凭证核验登录。无凭证/过期都属于 auth 错误，engine 据此暂停自动跟楼；
   * 网络错误不写状态（可能只是暂时断网，不能把登录判死）。
   */
  async function verify({ signal } = {}) {
    // 服务缺失时 engine 按 CREDENTIALS_UNAVAILABLE 暂停；不改写绑定状态。
    if (!credentialService()) {
      return { ok: false, error: credentialsUnavailable() }
    }
    const credential = await readCredential()
    if (!credential) {
      state.login = {
        ...(state.login ?? {}),
        status: 'none',
        lastVerifiedAt: Number(now()),
      }
      await persist?.(state)
      return {
        ok: false,
        error: errorAt('auth', 'NOT_LOGGED_IN', '尚未登录 B 站账号', Number(now())),
      }
    }

    const account = await fetchAccount(credential, signal)
    if (!account.ok) {
      if (account.error?.kind === 'auth') {
        state.login = {
          ...(state.login ?? {}),
          status: state.login?.boundUid ? 'expired' : 'none',
          lastVerifiedAt: Number(now()),
        }
        await persist?.(state)
      }
      return account
    }

    const boundUid = state.login?.boundUid ? String(state.login.boundUid) : ''
    const match = !boundUid || boundUid === account.uid
    state.login = {
      boundUid: boundUid || account.uid,
      nickname: account.nickname,
      status: match ? 'ok' : 'mismatch',
      lastVerifiedAt: Number(now()),
    }
    await persist?.(state)
    return { ok: true, uid: account.uid, nickname: account.nickname, match }
  }

  /** /status 用：60 秒内复用上次结果，避免 5 秒轮询把 nav 打爆。 */
  // 网络错误/风控未知结果不会写进 state（可能只是暂时断网，不能把登录判死），
  // 但状态页照样每 5 秒轮询；这里在内存里记住最近一次失败尝试的时间与结果，
  // 60 秒内直接复用，避免断网/风控时反复打 nav 放大故障。
  let failedVerifyAt = 0
  let failedVerifyResult = null

  async function verifyCached() {
    // 先看服务是否可用：状态页每 5 秒轮询，缺服务时不能拿 state 里的旧登录态冒充可用。
    if (!credentialService()) {
      return { ok: false, error: credentialsUnavailable() }
    }
    const at = Number(now())
    const checkedAt = Number(state.login?.lastVerifiedAt)
    if (Number.isFinite(checkedAt) && checkedAt > 0 && at - checkedAt < VERIFY_CACHE_MS) {
      const status = state.login?.status
      if (status === 'ok' || status === 'mismatch') {
        return {
          ok: true,
          uid: state.login.boundUid ? String(state.login.boundUid) : '',
          nickname: state.login.nickname ?? '',
          match: status === 'ok',
          cached: true,
        }
      }
      if (status === 'none' || status === 'expired') {
        return {
          ok: false,
          error: errorAt(
            'auth',
            status === 'none' ? 'NOT_LOGGED_IN' : 'LOGIN_EXPIRED',
            status === 'none' ? '尚未登录 B 站账号' : '登录已过期，请重新扫码',
            checkedAt,
          ),
          cached: true,
        }
      }
    }
    if (failedVerifyResult && failedVerifyAt > 0 && at - failedVerifyAt < VERIFY_CACHE_MS) {
      return { ...failedVerifyResult, cached: true }
    }
    const result = await verify()
    if (!result.ok && result.error?.kind !== 'auth') {
      failedVerifyAt = Number(now())
      failedVerifyResult = result
    } else {
      // auth 结果已写进 state，下一次走状态缓存；成功/明确登录态清掉内存失败缓存。
      failedVerifyAt = 0
      failedVerifyResult = null
    }
    return result
  }

  async function cookieHeader() {
    const credential = await readCredential()
    return cookieOf(credential)
  }

  /**
   * 发送前取 csrf（cookie 里的 bili_jct）。没有凭证记录时返回空串，由 send.mjs 拒绝发送。
   * 只返回值：不打印、不写 state，避免凭证值进入日志或状态文件。
   */
  async function csrf() {
    const credential = await readCredential()
    return credential?.biliJct ? String(credential.biliJct) : ''
  }

  function status() {
    const boundUid = state?.login?.boundUid ? String(state.login.boundUid) : null
    const checkedAt = Number(state?.login?.lastVerifiedAt)
    return {
      bound: boundUid ? { uid: boundUid, nickname: state.login.nickname ?? null } : null,
      status: state?.login?.status ?? 'none',
      checkedAt: Number.isFinite(checkedAt) && checkedAt > 0 ? checkedAt : null,
    }
  }

  return {
    start,
    poll,
    verify,
    verifyCached,
    cookieHeader,
    csrf,
    status,
    credentialsInfo,
    legacyFilePresent,
  }
}
