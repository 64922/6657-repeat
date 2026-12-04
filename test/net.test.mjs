import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createBiliClient } from '../lib/net.mjs'
import {
  NOW, WTS, API, IMG_KEY, SUB_KEY, ALT_IMG_KEY, ALT_SUB_KEY, EXPECTED_SIGNED_QUERY, BVID, AID,
  navBody, searchBody, searchItem, tagsBody, mainRepliesBody, subRepliesBody, rootComment,
  replyComment, fakeFetch, jsonResponse, queryOf,
} from './fixtures/bili-synthetic.mjs'

const noSleep = async () => {}

function makeClient(handlers, overrides = {}) {
  const fetchImpl = fakeFetch(handlers)
  const client = createBiliClient({ fetchImpl, now: () => NOW, sleep: noSleep, ...overrides })
  return { client, fetchImpl }
}

const navRoute = ({ url }) => (url.includes('/x/web-interface/nav') ? jsonResponse(navBody()) : null)

test('nav 解析登录账号与 WBI 图片 key，并带浏览器请求头', async () => {
  const { client, fetchImpl } = makeClient([navRoute], {
    getCookie: () => 'SESSDATA=fake-session; bili_jct=fake-csrf',
  })
  const res = await client.nav()
  assert.deepEqual(res, {
    ok: true, uid: '900000001', uname: '测试专用账号', isLogin: true,
    wbi: { imgKey: IMG_KEY, subKey: SUB_KEY },
  })
  const { url, init } = fetchImpl.calls[0]
  assert.equal(url, `${API}/x/web-interface/nav`)
  assert.match(init.headers['User-Agent'], /Chrome/)
  assert.equal(init.headers.Referer, 'https://www.bilibili.com/')
  assert.equal(init.headers.Cookie, 'SESSDATA=fake-session; bili_jct=fake-csrf')
})

test('nav 未登录（-101）仍返回 WBI key，isLogin 为 false', async () => {
  const { client } = makeClient([() => jsonResponse(navBody({ isLogin: false }))])
  assert.deepEqual(await client.nav(), {
    ok: true, uid: '', uname: '', isLogin: false, wbi: { imgKey: IMG_KEY, subKey: SUB_KEY },
  })
})

test('searchVideos 带 WBI 签名、按两种排序取数并清洗标题', async () => {
  const { client, fetchImpl } = makeClient([
    navRoute,
    ({ url }) => (url.includes('/wbi/search/type')
      ? jsonResponse(searchBody([searchItem({ title: '<em class="keyword">玩机器</em> 直播切片' })]))
      : null),
  ])
  const first = await client.searchVideos({ order: 'totalrank' })
  const second = await client.searchVideos({ order: 'totalrank' })
  const latest = await client.searchVideos({ order: 'pubdate', page: 2 })

  assert.deepEqual(first, second)
  assert.deepEqual(first, {
    ok: true,
    videos: [{ bvid: BVID, aid: AID, title: '玩机器 直播切片', author: '测试作者', pubdate: WTS }],
    numResults: 1000,
  })
  const navCalls = fetchImpl.calls.filter(call => call.url.includes('/nav'))
  assert.equal(navCalls.length, 1, 'WBI key 在有效期内复用，不应重复请求 nav')

  const searches = fetchImpl.calls.filter(call => call.url.includes('/wbi/search/type'))
  assert.equal(searches.length, 3)
  assert.equal(searches[0].url, `${API}/x/web-interface/wbi/search/type?${EXPECTED_SIGNED_QUERY}`)
  assert.equal(searches[1].url, searches[0].url, '同一时刻同一参数应产生相同签名')
  const latestQuery = queryOf(searches[2])
  assert.equal(latestQuery.get('order'), 'pubdate')
  assert.equal(latestQuery.get('page'), '2')
  assert.equal(latestQuery.get('wts'), String(WTS))
  assert.match(latestQuery.get('w_rid'), /^[0-9a-f]{32}$/)
  assert.notEqual(latestQuery.get('w_rid'), EXPECTED_SIGNED_QUERY.split('w_rid=')[1])
})

test('tagsOf 读取视频实际标签名', async () => {
  const { client, fetchImpl } = makeClient([
    ({ url }) => (url.includes('/x/tag/archive/tags') ? jsonResponse(tagsBody(['FPS', '玩机器', 'CS2'])) : null),
  ])
  assert.deepEqual(await client.tagsOf(BVID), { ok: true, tags: ['FPS', '玩机器', 'CS2'] })
  const query = queryOf(fetchImpl.calls[0])
  assert.equal(fetchImpl.calls[0].url.split('?')[0], `${API}/x/tag/archive/tags`)
  assert.equal(query.get('bvid'), BVID)
})

test('hotRoots 返回原始热评对象与评论总数', async () => {
  const comments = [rootComment(1), rootComment(2)]
  const { client, fetchImpl } = makeClient([
    ({ url }) => (url.includes('/x/v2/reply?') ? jsonResponse(mainRepliesBody(comments, { count: 22 })) : null),
  ])
  const res = await client.hotRoots({ aid: AID })
  assert.equal(res.ok, true)
  assert.deepEqual(res.roots, comments)
  assert.equal(res.total, 22)
  const query = queryOf(fetchImpl.calls[0])
  assert.equal(query.get('type'), '1')
  assert.equal(query.get('oid'), String(AID))
  assert.equal(query.get('sort'), '2')
  assert.equal(query.get('pn'), '1')
  assert.equal(query.get('ps'), '20')
})

test('hotRoots 按 pn 读取后续页，仍返回原始热评与评论总数', async () => {
  const page2 = [rootComment(21), rootComment(22)]
  const { client, fetchImpl } = makeClient([
    ({ url }) => (url.includes('/x/v2/reply?') ? jsonResponse(mainRepliesBody(page2, { count: 42, num: 2 })) : null),
  ])
  const res = await client.hotRoots({ aid: AID, pn: 2 })
  assert.deepEqual(res, { ok: true, roots: page2, total: 42 })
  assert.equal(queryOf(fetchImpl.calls[0]).get('pn'), '2')
})

test('threadReplies 按 page.count 决定停止，不额外请求空页', async () => {
  const root = rootComment(1)
  const pages = {
    1: subRepliesBody([replyComment(1, root.rpid), replyComment(2, root.rpid)], { count: 3, num: 1 }),
    2: subRepliesBody([replyComment(3, root.rpid)], { count: 3, num: 2 }),
  }
  const { client, fetchImpl } = makeClient([
    ({ url }) => {
      if (!url.includes('/x/v2/reply/reply')) return null
      const pn = new URL(url).searchParams.get('pn')
      return jsonResponse(pages[pn])
    },
  ])
  const res = await client.threadReplies({ aid: AID, root: root.rpid })
  assert.deepEqual(res, { ok: true, replies: [replyComment(1, root.rpid), replyComment(2, root.rpid), replyComment(3, root.rpid)], complete: true, pagesRead: 2 })
  const calls = fetchImpl.calls.filter(call => call.url.includes('/reply/reply'))
  assert.equal(calls.length, 2)
  const query = queryOf(calls[0])
  assert.equal(query.get('type'), '1')
  assert.equal(query.get('oid'), String(AID))
  assert.equal(query.get('root'), String(root.rpid))
  assert.equal(query.get('ps'), '20')
})

test('threadReplies 空页且已知 count>0 时退避重试一次，仍空才判到底', async () => {
  const root = rootComment(1)
  const { client, fetchImpl } = makeClient([
    ({ url }) => {
      if (!url.includes('/x/v2/reply/reply')) return null
      const pn = new URL(url).searchParams.get('pn')
      return jsonResponse(pn === '1'
        ? subRepliesBody([replyComment(1, root.rpid), replyComment(2, root.rpid)], { count: 3, num: 1 })
        : subRepliesBody([], { count: 0, num: 2 }))
    },
  ])
  const res = await client.threadReplies({ aid: AID, root: root.rpid })
  assert.equal(res.ok, true)
  assert.equal(res.replies.length, 2)
  assert.equal(res.complete, true, '重试后仍空页才结束')
  assert.equal(res.pagesRead, 3)
  assert.equal(fetchImpl.calls.filter(call => call.url.includes('/reply/reply')).length, 3)
})

test('threadReplies 遇到空页但 count>0 时退避重试一次再判到底', async () => {
  const root = rootComment(1)
  let page2Calls = 0
  const { client } = makeClient([
    ({ url }) => {
      if (!url.includes('/x/v2/reply/reply')) return null
      const pn = new URL(url).searchParams.get('pn')
      if (pn === '1') {
        return jsonResponse(subRepliesBody([replyComment(1, root.rpid), replyComment(2, root.rpid)], { count: 3, num: 1 }))
      }
      page2Calls += 1
      return jsonResponse(page2Calls === 1
        ? subRepliesBody([], { count: 3, num: 2 })
        : subRepliesBody([replyComment(3, root.rpid)], { count: 3, num: 2 }))
    },
  ])
  const res = await client.threadReplies({ aid: AID, root: root.rpid })
  assert.equal(res.ok, true)
  assert.equal(res.replies.length, 3)
  assert.equal(res.complete, true)
  assert.equal(res.pagesRead, 3, '重试也算一次读取')
  assert.equal(page2Calls, 2)
})

test('threadReplies 达到 maxPages 仍未到底时 complete 为 false', async () => {
  const root = rootComment(1)
  const { client } = makeClient([
    ({ url }) => {
      if (!url.includes('/x/v2/reply/reply')) return null
      const pn = Number(new URL(url).searchParams.get('pn'))
      const comments = Array.from({ length: 20 }, (_, i) => replyComment(pn * 100 + i, root.rpid))
      return jsonResponse(subRepliesBody(comments, { count: 100, num: pn }))
    },
  ])
  const res = await client.threadReplies({ aid: AID, root: root.rpid, maxPages: 2 })
  assert.equal(res.ok, true)
  assert.equal(res.replies.length, 40)
  assert.equal(res.complete, false)
  assert.equal(res.pagesRead, 2)
})

test('threadReplies 的 expected 大于实际条数时 complete 为 false（空页重试后仍判未完整）', async () => {
  const root = rootComment(1)
  // 主楼声明 5 条回复，接口只返回 3 条，之后是空页（会触发软限流退避重试）。
  const handler = ({ url }) => {
    if (!url.includes('/x/v2/reply/reply')) return null
    const pn = new URL(url).searchParams.get('pn')
    return pn === '1'
      ? jsonResponse(subRepliesBody([
        replyComment(1, root.rpid), replyComment(2, root.rpid), replyComment(3, root.rpid),
      ], { count: 5, num: 1 }))
      : jsonResponse(subRepliesBody([], { count: 0, num: 2 }))
  }
  const withExpected = makeClient([handler])
  const res = await withExpected.client.threadReplies({ aid: AID, root: root.rpid, expected: 5 })
  assert.equal(res.ok, true)
  assert.equal(res.replies.length, 3)
  assert.equal(res.complete, false)
  assert.equal(withExpected.fetchImpl.calls.filter(call => call.url.includes('/reply/reply')).length, 3)

  // 缺省 expected 时保持原行为：空页重试后仍空即视为到底。
  const withoutExpected = makeClient([handler])
  const legacy = await withoutExpected.client.threadReplies({ aid: AID, root: root.rpid })
  assert.equal(legacy.replies.length, 3)
  assert.equal(legacy.complete, true)
})

test('threadReplies 的 expected 与实际条数一致时 complete 为 true', async () => {
  const root = rootComment(1)
  const pages = {
    1: subRepliesBody([replyComment(1, root.rpid), replyComment(2, root.rpid)], { count: 3, num: 1 }),
    2: subRepliesBody([replyComment(3, root.rpid)], { count: 3, num: 2 }),
  }
  const { client } = makeClient([
    ({ url }) => {
      if (!url.includes('/x/v2/reply/reply')) return null
      const pn = new URL(url).searchParams.get('pn')
      return jsonResponse(pages[pn])
    },
  ])
  const res = await client.threadReplies({ aid: AID, root: root.rpid, expected: 3 })
  assert.equal(res.ok, true)
  assert.equal(res.replies.length, 3)
  assert.equal(res.complete, true)
})

test('业务错误码按认证、人机验证、限流与未知规整，并保留原始 code 与时间', async () => {
  const cases = [
    [{ code: -101, message: '账号未登录' }, 'auth'],
    [{ code: -111, message: 'csrf 校验失败' }, 'auth'],
    [{ code: -352, message: '-352' }, 'verification'],
    [{ code: -412, message: '请求被拦截' }, 'rate-limit'],
    [{ code: -509, message: '请求过于频繁' }, 'rate-limit'],
    [{ code: -400, message: '请求错误' }, 'unknown'],
  ]
  for (const [body, kind] of cases) {
    const { client } = makeClient([() => jsonResponse(body)])
    const res = await client.tagsOf(BVID)
    assert.equal(res.ok, false)
    assert.equal(res.error.kind, kind)
    assert.equal(res.error.code, body.code)
    assert.equal(res.error.message, body.message)
    assert.equal(res.error.at, NOW)
    assert.equal('retryAfterMs' in res.error, false)
  }
})

test('限流错误从 Retry-After 头或 JSON 等待时长得到 retryAfterMs', async () => {
  const withHeader = makeClient([
    () => jsonResponse({ code: -412, message: '请求被拦截' }, { headers: { 'retry-after': '2' } }),
  ])
  assert.equal((await withHeader.client.tagsOf(BVID)).error.retryAfterMs, 2000)

  const withTtl = makeClient([() => jsonResponse({ code: -509, message: '请求过于频繁', ttl: 3 })])
  assert.equal((await withTtl.client.tagsOf(BVID)).error.retryAfterMs, 3000)

  const withDataTtl = makeClient([() => jsonResponse({ code: -509, message: '请求过于频繁', data: { ttl: 4 } })])
  assert.equal((await withDataTtl.client.tagsOf(BVID)).error.retryAfterMs, 4000)
})

test('网络错误与超时规整为 NETWORK / TIMEOUT，不暴露底层异常', async () => {
  const network = createBiliClient({
    fetchImpl: async () => { throw new TypeError('fetch failed') },
    now: () => NOW,
    sleep: noSleep,
  })
  const networkRes = await network.tagsOf(BVID)
  assert.equal(networkRes.ok, false)
  assert.equal(networkRes.error.kind, 'unknown')
  assert.equal(networkRes.error.code, 'NETWORK')
  assert.match(networkRes.error.message, /fetch failed/)
  assert.equal(networkRes.error.at, NOW)

  const hanging = (url, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(new DOMException('The operation was aborted.', 'AbortError')))
  })
  const timeout = createBiliClient({ fetchImpl: hanging, now: () => NOW, sleep: noSleep, timeoutMs: 10 })
  const timeoutRes = await timeout.tagsOf(BVID)
  assert.equal(timeoutRes.ok, false)
  assert.equal(timeoutRes.error.kind, 'unknown')
  assert.equal(timeoutRes.error.code, 'TIMEOUT')
  assert.equal(timeoutRes.error.at, NOW)

  // 读响应体阶段超时同样规整，不能被当成无效 JSON。
  const slowBody = async (url, init) => ({
    ok: true,
    status: 200,
    headers: new Headers(),
    json: () => new Promise((resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
    }),
  })
  const slow = createBiliClient({ fetchImpl: slowBody, now: () => NOW, sleep: noSleep, timeoutMs: 10 })
  assert.equal((await slow.tagsOf(BVID)).error.code, 'TIMEOUT')
})

test('外部取消向上抛出 AbortError，不伪装成读取错误', async () => {
  const hanging = (url, init) => new Promise((resolve, reject) => {
    if (init.signal.aborted) reject(new DOMException('The operation was aborted.', 'AbortError'))
    else init.signal.addEventListener('abort', () => reject(new DOMException('The operation was aborted.', 'AbortError')))
  })
  const client = createBiliClient({ fetchImpl: hanging, now: () => NOW, sleep: noSleep })
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(client.tagsOf(BVID, { signal: controller.signal }), error => error.name === 'AbortError')
})

test('注入的 Cookie 只进入请求头，不进入日志或错误', async () => {
  const cookie = 'SESSDATA=FAKE_SECRET_123; bili_jct=FAKE_CSRF_456'
  const logs = []
  const { client, fetchImpl } = makeClient(
    [() => jsonResponse({ code: -412, message: '请求被拦截' })],
    { getCookie: () => cookie, log: entry => logs.push(entry) },
  )
  const res = await client.tagsOf(BVID)
  assert.equal(res.ok, false)
  assert.equal(fetchImpl.calls[0].init.headers.Cookie, cookie)
  assert.ok(logs.length > 0, '应至少记录一次诊断事件')
  const serialized = JSON.stringify(logs)
  assert.equal(serialized.includes('FAKE_SECRET_123'), false)
  assert.equal(serialized.includes('FAKE_CSRF_456'), false)
  assert.equal(JSON.stringify(res).includes('FAKE_SECRET_123'), false)
})

test('requestJson 可供发送模块复用：透传方法与 body，返回 data', async () => {
  const { client, fetchImpl } = makeClient([
    () => jsonResponse({ code: 0, message: '0', data: { rpid: 321 } }),
  ])
  const body = new URLSearchParams({ message: '测试原文' })
  const res = await client.requestJson(`${API}/x/v2/reply/add?type=1&oid=1`, { method: 'POST', body })
  assert.deepEqual(res, { ok: true, code: 0, data: { rpid: 321 } })
  assert.equal(fetchImpl.calls[0].init.method, 'POST')
  assert.equal(fetchImpl.calls[0].init.body, body)
})

test('请求之间按 1–1.5 秒限速，sleep 可注入', async () => {
  const sleeps = []
  const { client } = makeClient([() => jsonResponse(tagsBody(['玩机器']))], {
    sleep: async ms => { sleeps.push(ms) },
  })
  await client.tagsOf(BVID)
  await client.tagsOf(BVID)
  assert.equal(sleeps.length, 1, '首个请求不等待，后续请求前等待')
  assert.ok(sleeps[0] >= 1000 && sleeps[0] <= 1500, `等待时长越界：${sleeps[0]}`)
})

test('签名请求遇到 -403 时刷新 WBI 后重试一次', async () => {
  let navCalls = 0
  let searchCalls = 0
  const fetchImpl = fakeFetch([
    ({ url }) => {
      if (!url.includes('/x/web-interface/nav')) return null
      navCalls += 1
      return jsonResponse(navCalls === 1 ? navBody() : navBody({ imgKey: ALT_IMG_KEY, subKey: ALT_SUB_KEY }))
    },
    ({ url }) => {
      if (!url.includes('/wbi/search/type')) return null
      searchCalls += 1
      return searchCalls === 1
        ? jsonResponse({ code: -403, message: '访问权限不足' })
        : jsonResponse(searchBody([searchItem()]))
    },
  ])
  const client = createBiliClient({ fetchImpl, now: () => NOW, sleep: noSleep })
  const res = await client.searchVideos({ order: 'totalrank' })
  assert.equal(res.ok, true)
  assert.equal(searchCalls, 2)
  assert.equal(navCalls, 2)
  const searches = fetchImpl.calls.filter(call => call.url.includes('/wbi/search/type'))
  assert.equal(searches[0].url, `${API}/x/web-interface/wbi/search/type?${EXPECTED_SIGNED_QUERY}`)
  assert.notEqual(searches[1].url, searches[0].url, '刷新 key 后应重新签名')
})

test('刷新 WBI 后仍是 -403 时只重试一次并返回原始错误码', async () => {
  let searchCalls = 0
  const { client } = makeClient([
    navRoute,
    ({ url }) => {
      if (!url.includes('/wbi/search/type')) return null
      searchCalls += 1
      return jsonResponse({ code: -403, message: '访问权限不足' })
    },
  ])
  const res = await client.searchVideos({ order: 'totalrank' })
  assert.equal(res.ok, false)
  assert.equal(res.error.code, -403)
  assert.equal(searchCalls, 2)
})
