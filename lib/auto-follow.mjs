// 自动轮逐栋发送（公开版契约 §6）。
//
// 为什么单独成模块：四步复核与四种回执分支是本轮唯一会改变线上世界状态的动作，
// 和读取/判读编排分开后，round.mjs 只按 picks 顺序调用这里；也避免 round.mjs
// 继续逼近 500 行上限。这里不选楼、不拼结果，只消费 round.mjs 已经选好的 picks。

import { findCandidate } from './candidate.mjs'
import { normalizeRoundLimit, NOT_SELECTED_TEXT } from './select.mjs'
import { markPending, markReleased, markSent, quotaOf } from './state.mjs'
import { sourceError } from './round-result.mjs'

const DEFAULT_LOOKBACK_HOURS = 72
const DEFAULT_DAILY_LIMIT = 3

/** 与 round.mjs 同一口径：配置值可能是 { get } 引用，坏值回退默认，坏配置不能阻止复核。 */
function numberSetting(value, fallback) {
  const resolved = Number(value?.get?.() ?? value)
  return Number.isFinite(resolved) ? resolved : fallback
}

/** 旧 results.lastAuto.send 的展示形状（只带 status 与必要字段），逐栋明细看 sends。 */
function legacySendOf(entry) {
  if (entry.status === 'sent') return { status: 'sent', rpid: entry.rpid, at: entry.at }
  if (entry.status === 'failed') return { status: 'failed', error: entry.error }
  return { status: 'unknown', at: entry.at }
}

/**
 * 按 picks 顺序串行发送。每栋发送前重新执行契约 §6 的四步复核：
 * 开关与额度 → 账号 → 楼尾/候选规则 → 剩余额度。
 *
 * 停止规则：
 *   - 复核失败（开关/账号/楼尾/额度/上限/暂停）→ 该栋与剩余候选都不发送；
 *     额度与每轮上限的未发楼记入 notSelected，口径与 buildSelection 一致；
 *   - 回执 unknown → 保留 pending，结束本轮；
 *   - 回执 failed 且带 retryAfterMs → 写 auto.notBefore，结束本轮；
 *   - 回执 failed 无等待 → 释放名额，继续下一栋。
 *
 * 返回 { sends, send, error, outcome, reason }；outcome 由调用方（round.mjs）直接使用，
 * 保证「有任一 sent → chosen」与只读轮的口径分开。
 */
export async function followPicks({
  now,
  state,
  persist,
  getConfig,
  verifyAccount,
  source,
  send,
  signal,
  picks = [],
  evaluated = [],
  notSelected = [],
  skipCounts,
  pickedByKey,
  accountId,
  report = () => {},
  runSource,
} = {}) {
  const sends = []
  let sentCount = 0
  let pendingCount = 0
  let failedCount = 0
  let lastFailure = null
  let error = null
  let errorReason = ''
  let stopReason = ''
  let quotaStop = false

  const recordOf = (pick) => evaluated.find((item) => item.bvid === pick.bvid && item.rootId === pick.rootId)

  /**
   * 本轮停止时把还没处理的拟跟楼移入 notSelected。这些楼原本已在 picks 里，
   * buildSelection 没有为它们计过额度/上限，所以增量只在这里加一次，不会重复计数。
   */
  const markUnsent = (fromIndex, reason, skipKey = null) => {
    for (const pick of picks.slice(fromIndex)) {
      const record = recordOf(pick)
      if (record) record.status = 'skipped'
      notSelected.push({ bvid: pick.bvid, rootId: pick.rootId, reason })
      if (skipKey && skipCounts) skipCounts[skipKey] += 1
    }
  }

  for (let index = 0; index < picks.length; index += 1) {
    signal?.throwIfAborted?.()
    const pick = picks[index]
    const picked = pickedByKey?.get(`${pick.bvid}:${pick.rootId}`)
    if (!picked) {
      markUnsent(index, NOT_SELECTED_TEXT.recheck)
      error = { kind: 'unknown', code: 'ROUND_STATE', message: '选中楼缺少原始读取对象', at: now }
      errorReason = '发送前复核：找不到原楼对象'
      break
    }
    if (typeof send !== 'function') {
      // 装配层漏注入时明确报错；不能落入“未知回执”而白占一个 24 小时名额。
      markUnsent(index, NOT_SELECTED_TEXT.recheck)
      error = { kind: 'unknown', code: 'SEND_UNAVAILABLE', message: '没有注入 send 实现', at: now }
      errorReason = '发送模块不可用，已取消发送'
      break
    }

    // 1. 开关与额度：每栋都重新读配置，用户运行中收紧立即生效。
    report('recheck', `发送前复核第 ${index + 1}/${picks.length} 栋：重新读取开关与额度`)
    const config = getConfig?.() ?? {}
    if (config.autoEnabled !== true) {
      markUnsent(index, NOT_SELECTED_TEXT.recheck)
      stopReason = '发送前复核：自动跟楼已关闭'
      break
    }
    const dailyLimit = numberSetting(config.dailyLimit, DEFAULT_DAILY_LIMIT)
    const roundLimit = normalizeRoundLimit(config.roundLimit)
    // 不缓存：上一栋发送成功后额度已变化，这一栋必须按最新 state 重算。
    const quota = quotaOf(state, now, dailyLimit)

    // 2. 账号：登录过期或运行中换号都不发；auth 错误交给 engine 暂停。
    report('recheck', '发送前复核：核验登录账号')
    signal?.throwIfAborted?.()
    let accountAfter
    try {
      accountAfter = await verifyAccount()
    } catch (verifyError) {
      if (signal?.aborted) throw verifyError
      markUnsent(index, NOT_SELECTED_TEXT.recheck)
      error = sourceError(verifyError, now)
      errorReason = '发送前复核：账号核验失败'
      break
    }
    if (!accountAfter?.ok || accountAfter.uid == null || String(accountAfter.uid) === '') {
      const accountError = accountAfter?.error ?? {
        kind: 'unknown', code: 'account-unverified', message: '发送前复核：账号核验失败', at: now,
      }
      markUnsent(index, NOT_SELECTED_TEXT.recheck)
      error = accountError
      errorReason = accountError.message ?? '发送前复核：账号核验失败'
      break
    }
    if (String(accountAfter.uid) !== accountId) {
      markUnsent(index, NOT_SELECTED_TEXT.recheck)
      error = {
        kind: 'auth',
        code: 'ACCOUNT_CHANGED',
        message: '登录账号与运行开始时不一致，请重新确认专用账号',
        at: now,
      }
      errorReason = '发送前复核：登录账号与运行开始时不一致'
      break
    }

    // 3. 重读楼尾：热评预览不能证明楼尾，必须重新翻到最后一页。
    report('recheck', `重读主评论 ${pick.rootId} 的楼尾`)
    const reread = await runSource(() => source.thread(picked.video, picked.root, { signal }))
    const rereadError = reread.error ?? reread.value?.error
    if (rereadError) {
      markUnsent(index, NOT_SELECTED_TEXT.recheck)
      error = rereadError
      errorReason = rereadError.message ?? '发送前复核：重读楼尾失败'
      break
    }
    if (reread.value?.complete !== true) {
      markUnsent(index, NOT_SELECTED_TEXT.recheck)
      stopReason = '发送前复核：楼尾无法核实'
      break
    }
    const entries = Array.isArray(reread.value?.entries) ? reread.value.entries : []
    // 用新楼尾重跑候选规则：转向、同人连发、账号已参与、超出回看窗口都要放弃。
    const confirmed = findCandidate({
      entries,
      complete: true,
      tags: Array.isArray(picked.video?.tags) ? picked.video.tags : [],
      accountId,
    }, now, numberSetting(config.lookbackHours, DEFAULT_LOOKBACK_HOURS))
    if (!confirmed) {
      markUnsent(index, NOT_SELECTED_TEXT.recheck)
      stopReason = '发送前复核未通过：楼尾已变化'
      break
    }
    // 发送文本取重读后的末句：新来的人仍接原句时用他的原文，保留用字、标点与表情。
    pick.text = confirmed.text
    pick.lastAt = confirmed.lastAt
    pick.author = entries.at(-1)?.author ?? pick.author
    const record = recordOf(pick)
    if (record) {
      record.text = pick.text
      record.lastAt = pick.lastAt
      record.author = pick.author
    }

    // 4. 剩余额度：按当前每轮上限与滚动额度取小；额度用尽后剩余候选一律不发。
    if (sentCount >= roundLimit) {
      markUnsent(index, NOT_SELECTED_TEXT.roundLimit, 'round-limit')
      stopReason = `发送前复核：每轮上限已收紧到 ${roundLimit} 栋；剩余候选不发送`
      break
    }
    if (quota.remaining <= 0) {
      markUnsent(index, NOT_SELECTED_TEXT.quota, 'quota')
      quotaStop = true
      stopReason = `发送前复核：额度已用尽（24 小时内上限 ${dailyLimit} 栋，已成功 ${quota.used}、待确认 ${quota.pending}）；自动模式跳过本轮`
      break
    }

    // 暂停复核放在落盘 pending 之前：maintain 刚判定登录过期/需人工验证时，
    // 继续发送会绕过「暂停中不自动跟楼」的约束。
    if (state.auto?.paused) {
      const paused = state.auto.paused
      markUnsent(index, NOT_SELECTED_TEXT.recheck)
      stopReason = `发送前复核：自动跟楼已暂停（${paused.reason || paused.kind || '需要处理'}）`
      break
    }

    // 先落盘 pending 再发送：进程在发送途中退出也能在重启后核实，不重复发言。
    signal?.throwIfAborted?.()
    markPending(state, {
      bvid: pick.bvid,
      aid: pick.aid,
      rootId: pick.rootId,
      link: pick.link,
      text: pick.text,
      attemptedAt: now,
    })
    await persist(state)

    report('send', `发送回复到楼 ${pick.rootId}`)
    let receipt
    try {
      receipt = await send({ video: picked.video, root: picked.root, text: pick.text, signal })
    } catch (sendError) {
      if (sendError?.name === 'AbortError' && signal?.aborted) {
        // 取消也要可恢复：pending 已落盘，再落一次盘后把取消交回 engine。
        await persist(state)
        throw sendError
      }
      // 其他异常同样无法确认请求是否到达：按未知回执保留 pending，绝不重复发送。
      receipt = {
        status: 'unknown',
        at: now,
        error: { kind: 'unknown', code: 'SEND_THREW', message: sendError?.message ?? String(sendError), at: now },
      }
    }
    const at = Number.isFinite(Number(receipt?.at)) ? Number(receipt.at) : now

    if (receipt?.status === 'sent') {
      const rpid = String(receipt.rpid ?? '')
      if (record) record.status = 'sent'
      markSent(state, { bvid: pick.bvid, rootId: pick.rootId, rpid, link: pick.link, at })
      state.results = state.results ?? { lastAuto: null, lastTrial: null, lastSuccess: null }
      state.results.lastSuccess = { at, link: pick.link, bvid: pick.bvid, rootId: pick.rootId }
      await persist(state)
      sends.push({ bvid: pick.bvid, rootId: pick.rootId, status: 'sent', rpid, at, error: null })
      sentCount += 1
      continue
    }

    if (receipt?.status === 'failed') {
      // 明确失败：释放名额（该楼继续排除，由 attempted 保证），不重试同一栋。
      if (record) record.status = 'failed'
      markReleased(state, { bvid: pick.bvid, rootId: pick.rootId, at: now })
      const sendError = receipt.error ?? {
        kind: 'unknown', code: 'SEND_FAILED', message: '发送失败', at: now,
      }
      sends.push({ bvid: pick.bvid, rootId: pick.rootId, status: 'failed', rpid: null, at, error: sendError })
      failedCount += 1
      lastFailure = sendError
      // 平台明确给出等待时长时，下一轮（含人工「立即检查」）必须等：只推迟 notBefore，
      // 不算暂停。释放名额与等待必须在同一份落盘里可见。
      const retryAfterMs = Number(sendError.retryAfterMs)
      const waitSeconds = Number.isFinite(retryAfterMs) && retryAfterMs > 0 ? Math.ceil(retryAfterMs / 1000) : 0
      if (waitSeconds > 0) state.auto.notBefore = now + retryAfterMs
      await persist(state)
      if (waitSeconds > 0) {
        stopReason = `平台要求等待 ${waitSeconds} 秒；剩余候选不发送`
        break
      }
      continue
    }

    // unknown 或回执形状异常：保留 pending 占额度，结束本轮，剩余候选不发送。
    if (record) record.status = 'pending'
    sends.push({
      bvid: pick.bvid, rootId: pick.rootId, status: 'unknown', rpid: null, at, error: receipt?.error ?? null,
    })
    pendingCount += 1
    await persist(state)
    stopReason = '发送结果未知，剩余候选不发送'
    break
  }

  const parts = []
  if (sentCount > 0) parts.push(sentCount === 1 ? '已跟楼' : `已跟楼 ${sentCount} 栋`)
  if (pendingCount > 0) parts.push(`${pendingCount} 栋待确认`)
  if (failedCount > 0) parts.push(`${failedCount} 栋发送失败（${lastFailure?.code ?? 'unknown'}），已释放名额`)
  if (errorReason) parts.push(errorReason)
  else if (stopReason) parts.push(stopReason)

  const last = sends.at(-1)
  return {
    sends,
    // results.lastAuto.send 取最后一个发送结果：成功/失败/待确认各自的旧展示形状不变。
    send: last ? legacySendOf(last) : null,
    error,
    outcome: error ? 'error' : sentCount > 0 || pendingCount > 0 ? 'chosen' : quotaStop ? 'quota' : 'none',
    reason: parts.join('；') || '本轮未发送任何楼',
  }
}
