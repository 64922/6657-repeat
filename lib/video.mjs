// 视频发现：合并「最新投稿（pubdate）」与「综合排序（totalrank）」，逐条核对实际标签。
//
// now 只表达调用方固定时钟的语义，本函数不按发布时间过滤：
// 综合排序命中的老视频只有在后续轮次按评论时间判断回看窗口时才可能被排除，
// 这样「重新活跃的老视频」不会被发现阶段提前丢掉。

const KEYWORD_TAG = '玩机器'

/**
 * @param {object} client createBiliClient 返回的客户端（或测试假实现）
 * @param {{ now?: number, maxVideos?: number, pagesPerOrder?: number, signal?: AbortSignal }} options
 * @returns {Promise<{ok:true, videos:Array, coverage:{searched:number,tagged:number,videos:number}}
 *   | {ok:false, error:object}>}
 */
export async function discoverVideos(client, { now, maxVideos = 20, pagesPerOrder = 2, signal } = {}) {
  // 验收上限是最多 20 个不同视频；页数也设硬上限，避免误传参数导致无限翻页。
  const limit = Math.min(20, Math.max(1, Math.trunc(Number(maxVideos)) || 20))
  const pages = Math.min(10, Math.max(1, Math.trunc(Number(pagesPerOrder)) || 2))

  const candidates = new Map()
  for (const order of ['pubdate', 'totalrank']) {
    for (let page = 1; page <= pages; page += 1) {
      const res = await client.searchVideos({ order, page, pageSize: 20, signal })
      if (!res.ok) return { ok: false, error: res.error }
      for (const item of res.videos ?? []) {
        if (item?.bvid && !candidates.has(item.bvid)) candidates.set(item.bvid, item)
      }
    }
  }

  const videos = []
  let tagged = 0
  for (const item of candidates.values()) {
    if (videos.length >= limit) break
    // 搜索结果的 tag 字段是逗号字符串且会混入「CSGO玩机器」，必须逐视频核对实际标签。
    const res = await client.tagsOf(item.bvid, { signal })
    if (!res.ok) return { ok: false, error: res.error }
    if (!res.tags.includes(KEYWORD_TAG)) continue
    tagged += 1
    videos.push({ ...item, tags: res.tags })
  }

  return { ok: true, videos, coverage: { searched: candidates.size, tagged, videos: videos.length } }
}
