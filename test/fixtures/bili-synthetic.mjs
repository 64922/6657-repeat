// 合成数据：按 B 站只读协议笔记的响应形状手工构造，不是真实快照。
// 不含任何真实 Cookie / 会话 / UID；mid 与昵称均为占位值，正文中的梗句也是占位文本。
// 时间统一以 NOW 为基准，配合固定时钟测试。

export const NOW = 1_790_000_000_000
export const WTS = Math.floor(NOW / 1000)
export const API = 'https://api.bilibili.com'
export const IMG_KEY = '7cd084941338484aae1ad9425b84077c'
export const SUB_KEY = '4932caff0ff746eab6f01bf08b70ac45'
export const ALT_IMG_KEY = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
export const ALT_SUB_KEY = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
// 由独立实现的 WBI 算法（img_key + sub_key + 固定 wts + 固定参数）算出的期望签名。
export const EXPECTED_W_RID = 'de220fa50e4381bd7a7e14467b0e1dd9'
export const EXPECTED_SIGNED_QUERY
  = 'keyword=%E7%8E%A9%E6%9C%BA%E5%99%A8&order=totalrank&page=1&page_size=20'
    + '&search_type=video&wts=1790000000&w_rid=' + EXPECTED_W_RID

export const BVID = 'BV1xx411c7mD'
export const AID = 117720691508280

export function navBody({ isLogin = true, imgKey = IMG_KEY, subKey = SUB_KEY } = {}) {
  return {
    code: isLogin ? 0 : -101,
    message: isLogin ? 'OK' : '账号未登录',
    data: {
      isLogin,
      mid: isLogin ? 900000001 : undefined,
      uname: isLogin ? '测试专用账号' : undefined,
      wbi_img: {
        img_url: `https://i0.hdslb.com/bfs/wbi/${imgKey}.png`,
        sub_url: `https://i0.hdslb.com/bfs/wbi/${subKey}.png`,
      },
    },
  }
}

export function searchItem({ bvid = BVID, aid = AID, title = '玩机器 直播切片', author = '测试作者', pubdate = WTS } = {}) {
  return {
    type: 'video', aid, bvid, title, author, pubdate,
    mid: 900000100, tag: 'CS2,玩机器', play: 8516, review: 22,
    arcurl: `http://www.bilibili.com/video/${bvid}`,
  }
}

export function searchBody(items, { numResults = 1000, page = 1 } = {}) {
  return {
    code: 0,
    message: 'OK',
    data: { seid: 'synthetic', page, pagesize: 20, numResults, numPages: 50, result: items },
  }
}

export function tagsBody(names) {
  return { code: 0, message: '0', data: names.map((name, i) => ({ tag_id: 1658516 + i, tag_name: name, type: 3 })) }
}

export function rootComment(index, overrides = {}) {
  const rpid = 800000000000 + index
  const mid = String(900000000 + index)
  return {
    rpid, rpid_str: String(rpid), oid: AID, type: 1, mid: Number(mid), root: 0, parent: 0,
    dialog: 0, count: 0, rcount: 3, state: 0, ctime: WTS + index, like: 1000 - index,
    member: { mid, uname: `测试用户${index}` },
    content: { message: `主评论内容${index}`, members: [] },
    ...overrides,
  }
}

export function replyComment(index, rootId, overrides = {}) {
  const rpid = 810000000000 + index
  const mid = String(910000000 + index)
  return {
    rpid, rpid_str: String(rpid), oid: AID, type: 1, mid: Number(mid), root: rootId, parent: rootId,
    dialog: rpid, state: 0, ctime: WTS + 100 + index, like: 10,
    member: { mid, uname: `回复用户${index}` },
    content: { message: `回复内容${index}`, members: [] },
    ...overrides,
  }
}

export function mainRepliesBody(comments, { count = comments.length, num = 1 } = {}) {
  return {
    code: 0,
    message: 'OK',
    data: {
      page: { num, size: 20, count, acount: count },
      replies: comments,
    },
  }
}

export function subRepliesBody(comments, { count = comments.length, num = 1 } = {}) {
  return { code: 0, message: 'OK', data: { page: { num, size: 20, count }, replies: comments } }
}

export function jsonResponse(body, { status = 200, headers = {} } = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...headers },
  })
}

/** 按顺序匹配请求路径；返回 null/undefined 表示交给下一个 handler。 */
export function fakeFetch(handlers) {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    const call = { url: String(url), init }
    calls.push(call)
    for (const handler of handlers) {
      const response = await handler(call)
      if (response) return response
    }
    throw new Error(`测试未预置的请求：${url}`)
  }
  fetchImpl.calls = calls
  return fetchImpl
}

export function queryOf(call) {
  return new URL(call.url).searchParams
}
