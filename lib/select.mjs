// 跨视频选楼（公开版契约 §4 冻结）。
//
// 为什么单独成模块：排序与截断是跨工单冻结的纯逻辑，round.mjs 只负责读取/判读编排；
// 拆出来以后，不启动任何网络或发送就能验收拟跟顺序、每轮上限与未选原因。

import { DEFAULTS } from './config.mjs'
import { createSkipCounts } from './coverage.mjs'

const ROUND_LIMITS = [1, 2, 3]
// 上下文只留主评论 + 最近四条回复；单条正文截断，避免长楼把结果撑爆。
const CONTEXT_LIMIT = 5
const CONTEXT_TEXT_LIMIT = 500

/** notSelected 的人话原因；round.mjs 的发送前复核也用同一份文案。 */
export const NOT_SELECTED_TEXT = {
  sameVideo: '同一视频已有更新的楼尾',
  quota: '剩余额度不足',
  roundLimit: '超出每轮上限',
  recheck: '发送前复核未通过',
}

/**
 * 模型认为常见反应但不足三个账号：属于 #14 的 common-reaction 硬规则桶，
 * 不能重复计入 model-skip；round.mjs 用同一常量生成判读理由，避免两处文案漂移。
 */
export const COMMON_REACTION_REASON = '常见反应缺少三个不同账号连续复读'

/** 每轮上限只接受 1–3；配置被手改成非法值时按 DEFAULTS.roundLimit 处理（契约 §2）。 */
export function normalizeRoundLimit(value) {
  const limit = Number(value)
  return ROUND_LIMITS.includes(limit) ? limit : DEFAULTS.roundLimit
}

/** 判读上下文：主评论 + 最近四条回复（契约 §5 的「最近 5 条」）。 */
export function contextOf(entries) {
  if (!Array.isArray(entries) || entries.length === 0) return []
  const [root, ...replies] = entries
  return [root, ...replies.slice(-(CONTEXT_LIMIT - 1))].map((entry) => ({
    author: String(entry.author ?? ''),
    text: String(entry.text ?? '').slice(0, CONTEXT_TEXT_LIMIT),
    at: entry.at,
  }))
}

/** 契约 §5 的 picks 形状；evaluated 在此之上再加 decision/context/status。 */
function pickOf(record, place) {
  return {
    bvid: record.bvid,
    aid: record.aid,
    rootId: record.rootId,
    link: record.link,
    text: record.text,
    rootText: record.rootText,
    lastAt: record.lastAt,
    author: record.author,
    reason: record.reason,
    evidence: record.evidence,
    place,
  }
}

/** 楼尾末句时间从新到旧；同时间按 bvid、rootId 升序（契约 §4）。 */
function compareNewest(a, b) {
  if (b.lastAt !== a.lastAt) return b.lastAt - a.lastAt
  const leftBvid = String(a.bvid ?? '')
  const rightBvid = String(b.bvid ?? '')
  if (leftBvid !== rightBvid) return leftBvid < rightBvid ? -1 : 1
  const leftRoot = String(a.rootId ?? '')
  const rightRoot = String(b.rootId ?? '')
  return leftRoot < rightRoot ? -1 : leftRoot > rightRoot ? 1 : 0
}

/**
 * 选楼：每个视频只保留合格楼里楼尾最新的一栋，再全局排序并按
 * `min(roundLimit, 剩余额度)` 截断。只给入参记录补 place/status，不改调用方状态。
 */
export function buildSelection(evaluated, { roundLimit = DEFAULTS.roundLimit, remaining = 0, skipCounts } = {}) {
  // 未命中分类由调用方持有并累加；缺省时按 coverage.mjs 的 13 个键建空桶。
  const counts = skipCounts ?? createSkipCounts()
  const records = (Array.isArray(evaluated) ? evaluated.slice() : []).sort(compareNewest)
  // place 是 evaluated 全序（含模型跳过与同视频重复楼）里的 1-based 序号，不是 picks 下标；
  // 记录视图靠它把候选对回本轮判读顺序。
  records.forEach((record, index) => { record.place = index + 1 })

  // 已按时间降序遍历：每个视频遇到的第一栋合格楼就是该视频楼尾最新的楼。
  const eligible = []
  const seenVideos = new Set()
  for (const record of records) {
    if (record.decision !== 'follow' || seenVideos.has(record.bvid)) continue
    seenVideos.add(record.bvid)
    eligible.push(record)
  }

  const limit = normalizeRoundLimit(roundLimit)
  const available = Number.isFinite(Number(remaining)) ? Math.max(0, Math.floor(Number(remaining))) : 0
  const cap = Math.min(limit, available)
  // cap 同时受两个上限约束；额度更紧时把未选原因算在额度上，否则算在每轮上限上。
  const quotaBound = available < limit
  const picks = eligible.slice(0, cap)
  const picked = new Set(picks)

  const notSelected = []
  for (const record of records) {
    if (record.decision !== 'follow') {
      record.status = 'skipped'
      // 常见反应缺三人证据是硬规则未命中（#14 已计数），不算模型跳过。
      const ruleRejected = record.reason === COMMON_REACTION_REASON
      if (!ruleRejected) counts['model-skip'] += 1
      notSelected.push({
        bvid: record.bvid,
        rootId: record.rootId,
        reason: ruleRejected
          ? record.reason
          : record.reason ? `模型跳过：${record.reason}` : '模型跳过',
      })
      continue
    }
    if (picked.has(record)) {
      record.status = 'candidate'
      continue
    }
    record.status = 'skipped'
    if (eligible.includes(record)) {
      counts[quotaBound ? 'quota' : 'round-limit'] += 1
      notSelected.push({
        bvid: record.bvid,
        rootId: record.rootId,
        reason: quotaBound ? NOT_SELECTED_TEXT.quota : NOT_SELECTED_TEXT.roundLimit,
      })
      continue
    }
    notSelected.push({ bvid: record.bvid, rootId: record.rootId, reason: NOT_SELECTED_TEXT.sameVideo })
  }

  return {
    records,
    // ordered 是每个视频楼尾最新的一栋合格楼，按时间降序；额度为 0 时页面仍能展示第一栋。
    ordered: eligible.map((record) => pickOf(record, record.place)),
    picks: picks.map((record) => pickOf(record, record.place)),
    notSelected,
  }
}
