/**
 * B 站评论对象 → 候选楼条目（Entry）。
 *
 * 为什么要单独一层：候选规则只认识 id/rootId/author/text/at/hasMention，
 * 不应知道 rpid、member.mid、content.message、ctime 这些上游字段名，
 * 否则筛选逻辑会和 B 站协议细节绑死，真实快照与手工样本也无法共用测试。
 *
 * ctime 缺失/非法时返回 null 而不是用 0 兜底：1970 年的时间会让候选规则
 * 把无法核实的数据当成“早已过期的楼尾”，也会让排序悄悄错位；调用方必须显式丢弃。
 */
export function toEntry(comment, rootId) {
  const content = comment?.content
  const at = Number(comment?.ctime) * 1000
  if (!Number.isFinite(at) || at <= 0) return null
  return {
    id: String(comment?.rpid ?? ''),
    rootId: String(rootId ?? ''),
    // member.mid 是评论区接口的发送者 UID；个别响应只带顶层 mid，作为兜底。
    author: String(comment?.member?.mid ?? comment?.mid ?? ''),
    text: content?.message ?? '',
    at,
    hasMention: Array.isArray(content?.members) && content.members.length > 0,
  }
}

/**
 * 主评论 + 子回复列表 → 楼尾条目。
 *
 * - 主评论固定占首位且 rootId 为 '0'，这样“主评论也能算第一句”的候选规则可以直接把楼尾当数组看。
 * - 回复按 ctime 升序（B 站分页本身正序，但合并多页/预览后仍要自己排一次）。
 * - 按 rpid 去重：多页边界或预览与正式列表可能返回同一条回复。
 * - 丢弃 root 不等于主评论 rpid 的回复：楼中楼接口的预览偶发带出其他楼的回复，
 *   不能让它影响本楼楼尾。
 *
 * 主评论 ctime 无效时返回空楼尾且 complete:false：整栋楼的时间线不可信就无法核实
 * “楼尾是否还在回看窗口内”，按未完整读取处理，让候选规则直接跳过（不抛错，读取路径
 * 只需处理数据，不需要为一条坏评论写 catch）。
 *
 * complete 表示是否翻到了最后一页，由调用方（source.thread）显式给出；
 * 默认 true 只用于手工传入的完整样本，真实读取必须显式传。
 */
export function buildThread(rootComment, replies, complete = true) {
  const root = toEntry(rootComment, '0')
  if (!root) return { entries: [], complete: false }
  const seen = new Set([root.id])
  const entries = []
  for (const reply of Array.isArray(replies) ? replies : []) {
    if (String(reply?.root) !== String(rootComment?.rpid)) continue
    const entry = toEntry(reply, root.id)
    // 无 id、缺信任时间或重复的回复无法参与楼尾判定，丢弃。
    if (!entry || !entry.id || seen.has(entry.id)) continue
    seen.add(entry.id)
    entries.push(entry)
  }
  entries.sort((a, b) => a.at - b.at)
  return { entries: [root, ...entries], complete }
}
