/**
 * B 站评论对象 → 候选楼条目（Entry）。
 *
 * 为什么要单独一层：候选规则只认识 id/rootId/author/text/at/hasMention，
 * 不应知道 rpid、member.mid、content.message、ctime 这些上游字段名，
 * 否则筛选逻辑会和 B 站协议细节绑死，真实快照与手工样本也无法共用测试。
 */
export function toEntry(comment, rootId) {
  const content = comment?.content
  return {
    id: String(comment?.rpid ?? ''),
    rootId: String(rootId ?? ''),
    // member.mid 是评论区接口的发送者 UID；个别响应只带顶层 mid，作为兜底。
    author: String(comment?.member?.mid ?? comment?.mid ?? ''),
    text: content?.message ?? '',
    at: Number(comment?.ctime ?? 0) * 1000,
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
 * complete 表示是否翻到了最后一页，由调用方（source.thread）显式给出；
 * 默认 true 只用于手工传入的完整样本，真实读取必须显式传。
 */
export function buildThread(rootComment, replies, complete = true) {
  const root = toEntry(rootComment, '0')
  const seen = new Set([root.id])
  const entries = []
  for (const reply of Array.isArray(replies) ? replies : []) {
    if (String(reply?.root) !== String(rootComment?.rpid)) continue
    const entry = toEntry(reply, root.id)
    // 无 id 或时间不可用的条目无法参与排序和去重，直接丢弃而不是让 NaN 破坏排序。
    if (!entry.id || seen.has(entry.id) || !Number.isFinite(entry.at)) continue
    seen.add(entry.id)
    entries.push(entry)
  }
  entries.sort((a, b) => a.at - b.at)
  return { entries: [root, ...entries], complete }
}
