// `source` 的真实实现：满足 ARCH §3.2 的 discover / hotRoots / thread 契约。
//
// 读取失败一律以 error 字段原样返回（RoundError 形状），由 round 决定中止本轮；
// 评论归一化复用 #3 的 lib/thread.mjs，避免 Entry 形状在多个模块里漂移。

import { buildThread, toEntry } from './thread.mjs'
import { discoverVideos } from './video.mjs'

const ROOT_TARGET = 10
const VIDEO_LIMIT = 20
const SEARCH_PAGES = 2

// raw 只用于把 hotRoots 的 Entry 还原成原始 comment，供 thread 拼楼尾；
// 设为不可枚举，避免随结果 JSON 落盘或经设置页返回给浏览器。
function withRaw(entry, comment) {
  Object.defineProperty(entry, 'raw', { value: comment, enumerable: false })
  return entry
}

export function createBiliSource({ client, onProgress, signal } = {}) {
  const pickSignal = options => options?.signal ?? signal
  const report = event => {
    try { onProgress?.(event) } catch { /* 进度上报失败不应中断读取 */ }
  }

  async function discover(options = {}) {
    const res = await discoverVideos(client, {
      maxVideos: VIDEO_LIMIT,
      pagesPerOrder: SEARCH_PAGES,
      signal: pickSignal(options),
    })
    if (!res.ok) return { videos: [], coverage: { searched: 0, tagged: 0, videos: 0 }, error: res.error }
    report({
      phase: 'discover',
      videos: res.videos.length,
      videosTotal: res.videos.length,
      message: `发现 ${res.videos.length} 个带“玩机器”标签的视频`,
    })
    return { videos: res.videos, coverage: res.coverage }
  }

  async function hotRoots(video, options = {}) {
    const res = await client.hotRoots({ aid: video.aid, signal: pickSignal(options) })
    if (!res.ok) return { roots: [], coverage: { target: ROOT_TARGET, read: 0 }, error: res.error }
    const roots = (Array.isArray(res.roots) ? res.roots : [])
      .slice(0, ROOT_TARGET)
      .map((comment) => {
        const entry = toEntry(comment, '0')
        // toEntry 对缺 ctime 的评论返回 null；无法核实楼尾时间的主楼直接丢弃（#3 的契约）。
        return entry ? withRaw(entry, comment) : null
      })
      .filter(Boolean)
    report({ phase: 'roots', roots: roots.length, message: `读取热门主楼 ${roots.length}/${ROOT_TARGET}` })
    return { roots, coverage: { target: ROOT_TARGET, read: roots.length } }
  }

  async function thread(video, root, options = {}) {
    const res = await client.threadReplies({
      aid: video.aid,
      root: root.id,
      // 主楼声明的子回复总数（拿不到则 undefined）：读取层据此判断楼尾是否读全。
      expected: root.raw?.rcount,
      signal: pickSignal(options),
    })
    if (!res.ok) return { entries: [], complete: false, coverage: { replies: 0, read: 0 }, error: res.error }
    // root.raw 来自本模块的 hotRoots；buildThread 需要原始 rpid 过滤不属于本楼的预览回复。
    const { entries, complete } = buildThread(
      root.raw,
      Array.isArray(res.replies) ? res.replies : [],
      res.complete === true,
    )
    // replies 为楼里声明的回复总数（主评论 rcount），read 为实际归一化后读到的条数；
    // 两者不等时，说明楼尾可能只读到一部分，页面据此展示实际覆盖。
    const declared = Number(root.raw?.rcount)
    const repliesTotal = Number.isFinite(declared) ? declared : Math.max(0, entries.length - 1)
    const read = Math.max(0, entries.length - 1)
    report({ phase: 'threads', threads: 1, message: `读取楼中楼 ${read} 条` })
    return { entries, complete, coverage: { replies: repliesTotal, read } }
  }

  return { discover, hotRoots, thread }
}
