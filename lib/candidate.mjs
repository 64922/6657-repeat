import { DEFAULTS } from './config.mjs'

/** 上游传入同一栋楼按时间排列的完整记录，首项是主评论，时间为毫秒。 */
export function findCandidate({ entries, complete, tags, accountId }, now, lookbackHours = DEFAULTS.lookbackHours) {
  if (!complete || !tags.includes('玩机器') || !accountId || entries.length < 2) return null
  const ids = new Set()
  const root = entries[0]
  let previousAt = -Infinity
  for (const entry of entries) {
    if (!entry.id || ids.has(entry.id) || !entry.author || entry.author === accountId) return null
    if (entry.rootId !== (entry === root ? '0' : root.id)) return null
    if (!Number.isFinite(entry.at) || entry.at < previousAt || entry.at > now) return null
    ids.add(entry.id)
    previousAt = entry.at
  }
  const last = entries.at(-1)
  const previous = entries.at(-2)
  if (now - last.at > lookbackHours * 3600_000 || last.hasMention !== false) return null
  if (typeof last.text !== 'string' || typeof previous.text !== 'string') return null
  if (!last.text.trim() || last.text.trim() !== previous.text.trim() || last.author === previous.author) return null
  // 是否属于常见反应由语境判读决定；同时给出三人连续复读的证据。
  const third = entries.at(-3)
  const threeAuthors = third?.text?.trim() === last.text.trim()
    && new Set([third.author, previous.author, last.author]).size === 3
  return { rootId: root.id, text: last.text, lastAt: last.at, threeAuthors }
}
