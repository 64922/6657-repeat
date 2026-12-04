// 每轮覆盖统计与普通未命中分类（#14）。
//
// 为什么单独成模块：round.mjs 已接近 500 行上限，而覆盖状态与 skipCounts 只是对读取
// 结果的解释，不参与选楼顺序和发送路径；拆出来也让“实读不足/读取失败/楼尾不完整/无候选”
// 与分类键的映射可以脱离轮次主流程单独验收。

import { findCandidate } from './candidate.mjs'
import { DEFAULTS } from './config.mjs'

// 契约 §5 冻结的 13 个未命中原因键与中文文案。这里是唯一来源：records.mjs 用它收窄
// 计数键、status 用它下发标签、客户端只按 /status.skipLabels 渲染，避免键集合与文案
// 在多个模块各写一份而漂移。
export const SKIP_KEYS = Object.freeze([
  'incomplete',
  'tail-too-old',
  'same-author',
  'text-differs',
  'common-reaction',
  'account-participated',
  'already-attempted',
  'mention',
  'model-skip',
  'quota',
  'round-limit',
  'read-error',
  'no-roots',
])

/** 键 → 设置页/记录页中文文案；顺序与 SKIP_KEYS 一致。 */
export const SKIP_LABELS = Object.freeze({
  incomplete: '楼尾不完整',
  'tail-too-old': '楼尾超出回看窗口',
  'same-author': '同人连续回复',
  'text-differs': '楼尾原文不同',
  'common-reaction': '常见反应证据不足',
  'account-participated': '专用账号已参与',
  'already-attempted': '已发送或待确认',
  mention: '提及了他人',
  'model-skip': '模型跳过',
  quota: '剩余额度不足',
  'round-limit': '超出每轮上限',
  'read-error': '读取失败',
  'no-roots': '没有读到主楼',
})

export function createSkipCounts() {
  return Object.fromEntries(SKIP_KEYS.map(key => [key, 0]))
}

/** 只接受固定键：分类规则改动时不能被拼错的键悄悄吞掉。 */
export function bumpSkip(counts, key) {
  if (!counts || !SKIP_KEYS.includes(key)) return counts
  counts[key] += 1
  return counts
}

/**
 * 单视频覆盖状态（契约 §5）。
 * 优先级：读取失败 > 无可见热评 > 楼尾不完整 > 实读不足 > 读满。
 * 楼尾不完整高于实读不足，是因为这栋楼的楼一栋都不能判读，比“少读了几栋”更严重；
 * 两者都如实保留在 read/target 数字里，页面仍能看到真实数量。
 */
export function coverageStatus({ read, target, incomplete = false, error = false }) {
  if (error) return 'error'
  if (!(read > 0)) return 'empty'
  if (incomplete) return 'incomplete'
  if (read < target) return 'short'
  return 'ok'
}

/**
 * B 站业务码：-404「无此项」、12006「没有该评论」——评论/楼已经不存在。
 * B 笔记 §5 对 12006 的处置是「重新拉列表」：对应到一轮里就是跳过这栋楼继续读，
 * 一栋已消失的楼不能把整轮打成读取错误（真机 97 栋楼时曾因此中断全部后续视频）。
 */
export function isGoneComment(code) {
  const value = Number(code)
  return value === -404 || value === 12006
}

/**
 * 热评读取遇到 12002「评论区已关闭」或 -404「无此项」：该视频没有可用主楼，
 * 按无热评处理（覆盖状态 empty + no-roots 计数），继续下一个视频。
 */
export function isCommentsClosed(code) {
  const value = Number(code)
  return value === -404 || value === 12002
}

/**
 * 已读到楼尾但 findCandidate 判为不够格时，给出契约 §5 的分类键。
 *
 * 先用 findCandidate 做唯一判定，再按与它相同的顺序解释原因，避免分类和判定漂移。
 * 没有固定键能表达的情况（典型：楼里只有主评论、还没人接）返回 null，不硬塞进别的桶。
 * 返回 'read-error' 表示楼尾数据本身不可信（缺 id/作者/归属/时间），不是 HTTP 读取失败；
 * HTTP 读取失败由 round 直接按 read-error 计数，不走这里。
 */
export function skipKeyOf({ entries, complete, tags, accountId }, now, lookbackHours = DEFAULTS.lookbackHours) {
  if (findCandidate({ entries, complete, tags, accountId }, now, lookbackHours)) return null
  if (!complete) return 'incomplete'
  if (!Array.isArray(entries) || entries.length < 2) return null

  const ids = new Set()
  const root = entries[0]
  let previousAt = -Infinity
  for (const entry of entries) {
    if (!entry.id || ids.has(entry.id) || !entry.author) return 'read-error'
    if (entry.author === accountId) return 'account-participated'
    if (entry.rootId !== (entry === root ? '0' : root.id)) return 'read-error'
    if (!Number.isFinite(entry.at) || entry.at < previousAt || entry.at > now) return 'read-error'
    ids.add(entry.id)
    previousAt = entry.at
  }
  const last = entries.at(-1)
  const previous = entries.at(-2)
  if (now - last.at > lookbackHours * 3600_000) return 'tail-too-old'
  if (last.hasMention !== false) return 'mention'
  if (typeof last.text !== 'string' || typeof previous.text !== 'string') return 'text-differs'
  if (!last.text.trim() || last.text.trim() !== previous.text.trim()) return 'text-differs'
  if (last.author === previous.author) return 'same-author'
  return null
}
