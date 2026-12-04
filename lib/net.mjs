// B 站只读数据访问层：统一 UA/Referer/Cookie、超时、错误规整、WBI 签名与请求间隔。
//
// 供后续模块复用的底层入口（#6 发送模块直接调用）：
//   client.requestJson(url, { method = 'GET', body, signal, sign = false })
//     - url 可以已带 query；sign=true 时自动补 wts/w_rid，遇到 -403 会刷新 WBI 后重试一次。
//     - 成功：{ ok: true, code: 0, data }
//     - 失败：{ ok: false, error: RoundError }（形状见 ARCH §3.5；网络/超时为 code 'NETWORK'/'TIMEOUT'）
//     - 外部 signal 取消时抛出 AbortError，交回调用方结束本轮。
//   注意：Cookie 只从 getCookie() 读取并放进请求头，绝不写入日志或错误对象。

import crypto from 'node:crypto'

export const DEFAULT_UA
  = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const DEFAULT_REFERER = 'https://www.bilibili.com/'
const API = 'https://api.bilibili.com'
const KEYWORD = '玩机器'
// B 站 WBI 的 64 项重排表，来自 B 笔记 §2.3（与 bilibili_api 的 _get_mixin_key 一致）。
const MIXIN_KEY_ENC_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39,
  12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63,
  57, 62, 11, 36, 20, 34, 44, 52,
]
const WBI_TTL_MS = 10 * 60_000
// 笔记建议请求间隔 1–2 秒；这里在请求之间睡 1–1.5 秒，避免并发轰炸。
const MIN_GAP_MS = 1000
const MAX_GAP_MS = 1500
// 楼中楼软限流空页的退避（笔记实测 1.2 秒后同页可恢复）。
const SOFT_LIMIT_BACKOFF_MS = 1200

const defaultSleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function makeError(kind, code, message, at) {
  return { kind, code, message: String(message ?? ''), at }
}

function splitWbiKeys(wbiImg) {
  const fileName = value => String(value ?? '').split('/').pop().split('.')[0]
  return { imgKey: fileName(wbiImg?.img_url), subKey: fileName(wbiImg?.sub_url) }
}

function mixinKeyOf({ imgKey, subKey }) {
  const raw = imgKey + subKey
  return MIXIN_KEY_ENC_TAB.map(index => raw[index] ?? '').join('').slice(0, 32)
}

// WBI 签名：参数按 key 升序、值过滤 !'()* 后 encodeURIComponent，md5(query + mixin_key)。
// 返回值里 w_rid 追加在最后，便于测试与排查。
function signedUrl(rawUrl, mixinKey, nowMs) {
  const url = new URL(rawUrl)
  const params = {}
  for (const [key, value] of url.searchParams) params[key] = value
  // 防止调用方传入已签名的 URL 造成重复 wts/w_rid。
  delete params.wts
  delete params.w_rid
  params.wts = Math.floor(nowMs / 1000)
  const query = Object.keys(params).sort()
    .map(key => `${encodeURIComponent(key)}=${encodeURIComponent(String(params[key]).replace(/[!'()*]/g, ''))}`)
    .join('&')
  const wRid = crypto.createHash('md5').update(query + mixinKey).digest('hex')
  return `${url.origin}${url.pathname}?${query}&w_rid=${wRid}`
}

function parseRetryAfter(value, nowMs) {
  if (!value) return null
  const text = String(value).trim()
  if (/^\d+$/.test(text)) return Number(text) * 1000
  const at = Date.parse(text)
  return Number.isFinite(at) ? Math.max(0, at - nowMs) : null
}

// B 站风控响应可能用 ttl（秒）给出等待时长；笔记未提及其他字段，这里只认 ttl。
function retryAfterFromBody(body) {
  for (const value of [body?.data?.ttl, body?.ttl]) {
    if (value == null || value === '') continue
    const seconds = Number(value)
    if (Number.isFinite(seconds) && seconds > 0) return seconds * 1000
  }
  return null
}

function bizError(body, retryAfterMs, at) {
  const code = body?.code
  let kind = 'unknown'
  if (code === -101 || code === -111) kind = 'auth'
  else if (code === -352) kind = 'verification'
  else if (code === -412 || code === -509) kind = 'rate-limit'
  const error = makeError(kind, code, body?.message, at)
  if (kind === 'rate-limit') {
    const wait = retryAfterMs ?? retryAfterFromBody(body)
    if (wait != null) error.retryAfterMs = wait
  }
  return error
}

export function createBiliClient({
  fetchImpl = globalThis.fetch,
  getCookie = () => '',
  now = Date.now,
  sleep = defaultSleep,
  ua = DEFAULT_UA,
  referer = DEFAULT_REFERER,
  timeoutMs = 15_000,
  log = null,
} = {}) {
  let requestCount = 0
  let wbiCache = null

  // 日志只记录事件与状态码，绝不带 headers / Cookie / body，避免凭证泄漏。
  const emit = event => {
    try { log?.(event) } catch { /* 诊断日志失败不应影响请求 */ }
  }

  async function httpJson(url, { method = 'GET', body, signal } = {}) {
    if (requestCount++ > 0) {
      await sleep(MIN_GAP_MS + Math.floor(Math.random() * (MAX_GAP_MS - MIN_GAP_MS + 1)))
    }
    const timeout = AbortSignal.timeout(timeoutMs)
    const combined = signal ? AbortSignal.any([timeout, signal]) : timeout
    const headers = {
      'User-Agent': ua,
      Referer: referer,
      Accept: 'application/json, text/plain, */*',
      'Accept-Language': 'zh-CN,zh;q=0.9',
    }
    const cookie = await getCookie?.()
    if (cookie) headers.Cookie = cookie
    emit({ event: 'request', method, url })

    let response
    try {
      response = await fetchImpl(url, { method, headers, body, signal: combined, redirect: 'follow' })
    } catch (error) {
      // 调用方主动取消属于控制流，交回 round/engine；只有超时与网络错误才规整成读取错误。
      if (signal?.aborted) throw error
      const message = String(error?.message ?? error)
      emit({ event: 'error', url, message })
      const code = timeout.aborted || error?.name === 'TimeoutError' ? 'TIMEOUT' : 'NETWORK'
      return { ok: false, error: makeError('unknown', code, code === 'TIMEOUT' ? '请求超时' : message, now()) }
    }

    const retryAfter = parseRetryAfter(response.headers.get('retry-after'), now())
    if (!response.ok) {
      const kind = response.status === 412 || response.status === 429 ? 'rate-limit' : 'unknown'
      const error = makeError(kind, response.status, `HTTP ${response.status}`, now())
      if (kind === 'rate-limit' && retryAfter != null) error.retryAfterMs = retryAfter
      emit({ event: 'response', url, code: error.code })
      return { ok: false, error }
    }

    let parsed
    try {
      parsed = await response.json()
    } catch (error) {
      // 读响应体期间也可能被外部取消或被超时打断。
      if (signal?.aborted) throw error
      if (timeout.aborted) {
        return { ok: false, error: makeError('unknown', 'TIMEOUT', '请求超时', now()) }
      }
      emit({ event: 'response', url, code: 'INVALID_JSON' })
      return { ok: false, error: makeError('unknown', 'INVALID_JSON', '响应不是有效 JSON', now()) }
    }
    emit({ event: 'response', url, code: parsed?.code })
    return { ok: true, body: parsed, retryAfter }
  }

  // 取 WBI 的 mixin key；nav 未登录（-101）也带 wbi_img，所以匿名检索同样可用。
  async function ensureWbi(force = false) {
    if (!force && wbiCache && now() - wbiCache.fetchedAt < WBI_TTL_MS) {
      return { ok: true, mixinKey: wbiCache.mixinKey }
    }
    const res = await httpJson(`${API}/x/web-interface/nav`)
    if (!res.ok) return res
    const body = res.body ?? {}
    const wbiImg = body.data?.wbi_img
    if (!wbiImg?.img_url || !wbiImg?.sub_url) {
      if (body.code !== 0) return { ok: false, error: bizError(body, res.retryAfter, now()) }
      return { ok: false, error: makeError('unknown', 'NO_WBI', 'nav 响应缺少 WBI key', now()) }
    }
    const keys = splitWbiKeys(wbiImg)
    wbiCache = { mixinKey: mixinKeyOf(keys), fetchedAt: now() }
    return { ok: true, mixinKey: wbiCache.mixinKey }
  }

  async function requestJson(url, { method = 'GET', body, signal, sign = false } = {}) {
    let target = url
    if (sign) {
      const wbi = await ensureWbi()
      if (!wbi.ok) return wbi
      target = signedUrl(url, wbi.mixinKey, now())
    }
    let res = await httpJson(target, { method, body, signal })
    if (!res.ok) return res
    // WBI key 每天轮换；-403 时刷新一次再重签，最多重试一次。
    if (sign && res.body?.code === -403) {
      emit({ event: 'wbi-refresh', url })
      const wbi = await ensureWbi(true)
      if (!wbi.ok) return wbi
      target = signedUrl(url, wbi.mixinKey, now())
      res = await httpJson(target, { method, body, signal })
      if (!res.ok) return res
    }
    if (res.body?.code !== 0) return { ok: false, error: bizError(res.body, res.retryAfter, now()) }
    return { ok: true, code: 0, data: res.body?.data ?? null }
  }

  async function nav(options = {}) {
    const res = await httpJson(`${API}/x/web-interface/nav`, { signal: options.signal })
    if (!res.ok) return res
    const body = res.body ?? {}
    // -101 是“未登录”的正常应答且仍带 wbi_img，按成功返回；其他非 0 码照常报错。
    if (body.code !== 0 && body.code !== -101) {
      return { ok: false, error: bizError(body, res.retryAfter, now()) }
    }
    const wbiImg = body.data?.wbi_img
    if (!wbiImg?.img_url || !wbiImg?.sub_url) {
      return body.code === -101
        ? { ok: false, error: bizError(body, res.retryAfter, now()) }
        : { ok: false, error: makeError('unknown', 'NO_WBI', 'nav 响应缺少 WBI key', now()) }
    }
    const keys = splitWbiKeys(wbiImg)
    wbiCache = { mixinKey: mixinKeyOf(keys), fetchedAt: now() }
    const isLogin = body.code === 0 && body.data?.isLogin === true
    return {
      ok: true,
      uid: isLogin ? String(body.data.mid ?? '') : '',
      uname: isLogin ? String(body.data.uname ?? '') : '',
      isLogin,
      wbi: keys,
    }
  }

  async function searchVideos({ order = 'totalrank', page = 1, pageSize = 20, signal } = {}) {
    const size = Math.min(50, Math.max(1, Math.trunc(Number(pageSize)) || 20))
    const pageNo = Math.max(1, Math.trunc(Number(page)) || 1)
    const query = new URLSearchParams({
      search_type: 'video', keyword: KEYWORD, order, page: String(pageNo), page_size: String(size),
    })
    const res = await requestJson(`${API}/x/web-interface/wbi/search/type?${query}`, { signal, sign: true })
    if (!res.ok) return res
    const result = Array.isArray(res.data?.result) ? res.data.result : []
    const videos = result
      .filter(item => item && typeof item.bvid === 'string' && item.bvid)
      .map(item => ({
        bvid: item.bvid,
        aid: Number(item.aid),
        // 搜索结果标题带 <em class="keyword"> 高亮标签，入库前去掉。
        title: String(item.title ?? '').replace(/<[^>]+>/g, ''),
        author: String(item.author ?? ''),
        pubdate: Number(item.pubdate) || 0, // Unix 秒，与接口一致
      }))
    return { ok: true, videos, numResults: Number(res.data?.numResults) || 0 }
  }

  async function tagsOf(bvid, options = {}) {
    const res = await requestJson(`${API}/x/tag/archive/tags?bvid=${encodeURIComponent(bvid)}`, {
      signal: options.signal,
    })
    if (!res.ok) return res
    const tags = Array.isArray(res.data)
      ? res.data.map(tag => tag?.tag_name).filter(name => typeof name === 'string')
      : []
    return { ok: true, tags }
  }

  // pn 从 1 递增由调用方（source）决定翻到哪一页；page.count 含子回复，不能用来算页数。
  async function hotRoots({ aid, ps = 20, pn = 1, signal } = {}) {
    const size = Math.min(20, Math.max(1, Math.trunc(Number(ps)) || 20))
    const pageNo = Math.max(1, Math.trunc(Number(pn)) || 1)
    const query = new URLSearchParams({
      type: '1', oid: String(aid), sort: '2', ps: String(size), pn: String(pageNo),
    })
    const res = await requestJson(`${API}/x/v2/reply?${query}`, { signal })
    if (!res.ok) return res
    const roots = Array.isArray(res.data?.replies) ? res.data.replies : []
    const total = Number(res.data?.page?.count)
    return { ok: true, roots, total: Number.isFinite(total) ? total : 0 }
  }

  // expected 为主楼声明的子回复数（rcount）：翻页结束仍读不够时不能算完整楼尾。
  async function threadReplies({ aid, root, ps = 20, maxPages = 20, expected, signal } = {}) {
    const size = Math.min(20, Math.max(1, Math.trunc(Number(ps)) || 20))
    const pageLimit = Math.min(100, Math.max(1, Math.trunc(Number(maxPages)) || 20))
    const readPage = async pn => {
      const query = new URLSearchParams({
        type: '1', oid: String(aid), root: String(root), pn: String(pn), ps: String(size),
      })
      const res = await requestJson(`${API}/x/v2/reply/reply?${query}`, { signal })
      if (!res.ok) return res
      return {
        ok: true,
        replies: Array.isArray(res.data?.replies) ? res.data.replies : [],
        total: Number(res.data?.page?.count) || 0,
      }
    }

    const replies = []
    let pagesRead = 0
    let pageTotal = null // 来自 page.count 的楼中楼总数
    // 只有读够主楼声明的回复数才算完整楼尾；expected 缺省时保持原来的空页/计数判断。
    const completeAtEnd = () => {
      const want = Number(expected)
      return !(Number.isFinite(want) && want > replies.length)
    }
    // 子回复按时间正序；pn 递增到空页或读满 page.count。不能用 page.count/ps 直接算页数，
    // 因为空页与软限流都会打乱推算（B 笔记 §4.4）。
    for (let pn = 1; pagesRead < pageLimit; pn += 1) {
      let page = await readPage(pn)
      if (!page.ok) return page
      pagesRead += 1
      if (page.replies.length === 0) {
        // 空页且楼里应有回复时可能是软限流：退避后重试同一页一次，仍空才判到底。
        if (!(pageTotal > 0 || page.total > 0)) {
          return { ok: true, replies, complete: completeAtEnd(), pagesRead }
        }
        await sleep(SOFT_LIMIT_BACKOFF_MS)
        page = await readPage(pn)
        if (!page.ok) return page
        pagesRead += 1
        if (page.replies.length === 0) return { ok: true, replies, complete: completeAtEnd(), pagesRead }
      }
      if (pageTotal === null) pageTotal = page.total
      replies.push(...page.replies)
      if (pageTotal !== null && replies.length >= pageTotal) {
        return { ok: true, replies, complete: completeAtEnd(), pagesRead }
      }
    }
    return { ok: true, replies, complete: false, pagesRead }
  }

  return { nav, searchVideos, tagsOf, hotRoots, threadReplies, requestJson }
}
