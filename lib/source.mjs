// `source` 的真实实现：满足 ARCH §3.2 的 discover / hotRoots / thread 契约。
//
// 读取失败一律以 error 字段原样返回（RoundError 形状），由 round 决定中止本轮；
// 时间统一从评论 ctime（Unix 秒）换算成毫秒，与 ARCH 的 Entry.at 一致。

import { discoverVideos } from './video.mjs'

const ROOT_TARGET = 10
const VIDEO_LIMIT = 20
const SEARCH_PAGES = 2

// 以下 toEntry / buildThread 与 #3 的 lib/thread.mjs 契约相同。
// 本票开工时集成分支还没有 thread.mjs；#3 合入后应改为 import 它，避免两份归一化逻辑漂移。
function toEntry(comment, rootId) {
  const ctime = Number(comment?.ctime)
  return {
    id: String(comment?.rpid_str ?? comment?.rpid ?? ''),
    rootId: String(rootId),
    author: String(comment?.member?.mid ?? ''),
    text: String(comment?.content?.message ?? ''),
    at: Number.isFinite(ctime) ? ctime * 1000 : 0,
    hasMention: Array.isArray(comment?.content?.members) && comment.content.members.length > 0,
  }
}

// 主评论固定首位，楼中楼按时间升序并按评论 ID 去重。
function buildThread(rootComment, replies, rootEntry) {
  const root = rootComment ? toEntry(rootComment, '0') : rootEntry
  const entries = root ? [root] : []
  const rootId = root ? root.id : '0'
  for (const comment of replies) {
    const entry = toEntry(comment, rootId)
    if (entry.id) entries.push(entry)
  }
  const seen = new Set()
  const unique = []
  for (const entry of entries) {
    if (!entry?.id || seen.has(entry.id)) continue
    seen.add(entry.id)
    unique.push(entry)
  }
  if (unique.length === 0) return unique
  const [head, ...tail] = unique
  tail.sort((a, b) => a.at - b.at)
  return [head, ...tail]
}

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
      .map(comment => withRaw(toEntry(comment, '0'), comment))
    report({ phase: 'roots', roots: roots.length, message: `读取热门主楼 ${roots.length}/${ROOT_TARGET}` })
    return { roots, coverage: { target: ROOT_TARGET, read: roots.length } }
  }

  async function thread(video, root, options = {}) {
    const res = await client.threadReplies({ aid: video.aid, root: root.id, signal: pickSignal(options) })
    if (!res.ok) return { entries: [], complete: false, coverage: { replies: 0, read: 0 }, error: res.error }
    const replies = Array.isArray(res.replies) ? res.replies : []
    const entries = buildThread(root.raw ?? null, replies, root)
    // replies 为楼里声明的回复总数（主评论 rcount），read 为实际归一化后读到的条数；
    // 两者不等时，说明楼尾可能只读到一部分，页面据此展示实际覆盖。
    const declared = Number(root.raw?.rcount)
    const repliesTotal = Number.isFinite(declared) ? declared : replies.length
    const read = Math.max(0, entries.length - 1)
    report({ phase: 'threads', threads: 1, message: `读取楼中楼 ${read} 条` })
    return { entries, complete: res.complete === true, coverage: { replies: repliesTotal, read } }
  }

  return { discover, hotRoots, thread }
}
