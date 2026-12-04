// 待确认回执的核实、释放与重启恢复（工单 #7）。
//
// 为什么独立成模块：发送结果未知时 round 已把 pending 落盘，但「什么时候再去核实、
// 核实到什么才算成功」既不属于一轮的读取/判读，也不该在退出后重新拉起自动轮。
// engine 的 maintain 负责调度：启动一次、之后每 60 秒一次；本模块只读楼尾、写状态。
//
// 关键语义（ARCH §4）：
//   - 找到「专用账号 + 同文 + 尝试时间之后」的回复 = 成功，成功时间取真实回复 ctime；
//   - 未找到且已过 24 小时 = 释放名额（attempted 记 released，该楼继续排除）；
//   - 其余保留 pending，等下一次核实；
//   - 先核实再释放：过期但线程里已有回复时必须先确认成功。
//
// 只读：这里不发送、不判读、不启动自动轮，也不打印 text/link/cookie；
// 仅在核实成功时同步结果区回执（lastAuto.send 单值视图与 lastAuto.sends 逐栋回执）。

import { markConfirmed, markReleased } from './state.mjs'

// ctime 只有秒级精度，本机与服务器时钟也可能偏差；这个容差内的回复都算本次发送。
const CLOCK_TOLERANCE_MS = 120_000
const PAGE_SIZE = 20
const MAX_PAGES = 20

const makeError = (code, message, at) => ({
  kind: 'unknown',
  code,
  message: String(message ?? ''),
  at,
})

function abortError(cause) {
  const error = new Error('待确认核实已取消')
  error.name = 'AbortError'
  error.cause = cause
  return error
}

/**
 * 回复是否就是这次丢失回执的那条。四个条件缺一不可：
 * 作者是专用账号、原文完全一致、时间不早于尝试前 2 分钟、不是主评论本身。
 * 时间下界用来排除账号在同一栋楼里更早说过同样的话（手动参与）。
 */
function isOwnReply(reply, { uid, pending }) {
  if (!pending?.text) return false
  const author = String(reply?.member?.mid ?? reply?.mid ?? '')
  if (author !== String(uid)) return false
  if ((reply?.content?.message ?? '') !== pending.text) return false
  const at = Number(reply?.ctime) * 1000
  if (!Number.isFinite(at) || at <= 0) return false
  if (at < Number(pending.attemptedAt) - CLOCK_TOLERANCE_MS) return false
  // 楼中楼列表偶尔把根评论带进来；根评论不是我们发出的回复。
  return String(reply?.rpid ?? '') !== String(pending.rootId)
}

/**
 * 核实成功后同步结果区。
 *
 * 多栋发送的轮次里 results.lastAuto.sends 是逐栋回执数组：第 2 栋的 unknown 后来核实成功时，
 * 必须把匹配 bvid+rootId 的那条改成 sent，否则页面会一直停在「待确认」（契约 §7）。
 * lastAuto.send 是「最后一条回执」的单值视图，仍只在它确实指向本次确认的回执时更新
 * （匹配 chosen，或匹配 sends 的最后一条），不影响既有单栋展示口径。
 * sends 是公开版增量，旧状态没有该字段时保持原逻辑，不报错。
 */
function syncConfirmedSend(lastAuto, pending, entry) {
  if (!lastAuto) return
  const matches = item => String(item?.bvid ?? '') === String(pending.bvid)
    && String(item?.rootId ?? '') === String(pending.rootId)
  const sends = Array.isArray(lastAuto.sends) ? lastAuto.sends : null
  let updated = false
  for (const item of sends ?? []) {
    if (!matches(item)) continue
    Object.assign(item, { status: 'sent', rpid: entry.rpid, at: entry.at, error: null })
    updated = true
  }
  const lastSend = sends?.at(-1)
  const matchesChosen = String(lastAuto.chosen?.rootId ?? '') === String(pending.rootId)
  if (lastAuto.send?.status === 'unknown' && (matchesChosen || (lastSend && matches(lastSend)))) {
    lastAuto.send = { status: 'sent', rpid: entry.rpid, at: entry.at }
    updated = true
  }
  if (updated) lastAuto.reason = '待确认已核实为成功'
}

/**
 * 核实 state.pending 里的每一栋楼。
 *
 * 返回 { confirmed, released, errors, skipped? }；auth 错误额外带 `error` 并立即返回，
 * 由 engine 映射成暂停。普通读取错误只记录，pending 保留到下一次维护或 24 小时到期。
 * 调用方（engine）保证单飞；这里用副本遍历，避免确认/释放时边改边迭代。
 */
export async function resolvePending({ client, uid, state, now, persist, signal, log, confirmRecord } = {}) {
  const at = Number.isFinite(Number(now)) ? Number(now) : Date.now()
  const summary = { confirmed: [], released: [], errors: [] }
  // 没有绑定 UID 就无法判断账号是否已参与，贸然核实只会把别人的同文回复当成自己。
  if (uid == null || String(uid) === '') return { ...summary, skipped: true }
  if (!client || typeof client.threadReplies !== 'function') {
    summary.errors.push(makeError('NO_CLIENT', '缺少评论读取客户端', at))
    return summary
  }

  const queue = [...(state?.pending ?? [])]
  for (const pending of queue) {
    signal?.throwIfAborted?.()

    let page
    try {
      page = await client.threadReplies({
        aid: pending.aid,
        root: pending.rootId,
        ps: PAGE_SIZE,
        maxPages: MAX_PAGES,
        signal,
      })
    } catch (error) {
      // 只有调用方真的取消才让异常穿透；其余异常按可重试错误保留 pending。
      if (signal?.aborted) throw abortError(error)
      const normalized = makeError(error?.code ?? 'PENDING_ERROR', error?.message ?? error, at)
      summary.errors.push({ bvid: pending.bvid, rootId: pending.rootId, ...normalized })
      log?.({ event: 'pending-error', bvid: pending.bvid, rootId: pending.rootId, code: normalized.code })
      continue
    }

    if (page?.ok === false || page?.error) {
      const error = page.error ?? makeError('PENDING_ERROR', '读取楼尾失败', at)
      if (error.kind === 'auth') {
        log?.({ event: 'pending-auth', bvid: pending.bvid, rootId: pending.rootId, code: error.code })
        return { ...summary, error }
      }
      summary.errors.push({ bvid: pending.bvid, rootId: pending.rootId, ...error })
      log?.({ event: 'pending-error', bvid: pending.bvid, rootId: pending.rootId, code: error.code })
      continue
    }

    const replies = Array.isArray(page?.replies) ? page.replies : []
    const matched = replies.find((reply) => isOwnReply(reply, { uid, pending }))
    if (matched) {
      const confirmedAt = Number(matched.ctime) * 1000
      const entry = markConfirmed(state, {
        bvid: pending.bvid,
        rootId: pending.rootId,
        at: confirmedAt,
        rpid: String(matched.rpid ?? ''),
        link: pending.link,
      })
      if (entry) {
        // 回复时间可能已超出滚动 24 小时窗口：successes 仍要记（quotaOf 会自然不计），
        // 「上次成功跟楼」也不能因为确认得晚而丢失。
        state.results = state.results ?? { lastAuto: null, lastTrial: null, lastSuccess: null }
        state.results.lastSuccess = {
          at: confirmedAt,
          link: entry.link,
          bvid: entry.bvid,
          rootId: entry.rootId,
        }
        // 结果区同步：多栋轮次更新 sends 逐栋回执，单值视图按既有口径更新。
        syncConfirmedSend(state.results.lastAuto, pending, entry)
        await persist?.(state)
        // 历史记录回写（#20）：记录是只读历史，写失败只 warn，不能回滚已确认的成功。
        if (typeof confirmRecord === 'function') {
          try {
            await confirmRecord({
              bvid: entry.bvid,
              rootId: entry.rootId,
              rpid: entry.rpid,
              at: confirmedAt,
              link: entry.link,
            })
          } catch {
            log?.({ event: 'pending-record-error', bvid: entry.bvid, rootId: entry.rootId, code: 'RECORD_UPDATE_FAILED' })
          }
        }
        summary.confirmed.push({ bvid: entry.bvid, rootId: entry.rootId, rpid: entry.rpid, at: confirmedAt, link: entry.link })
        log?.({ event: 'pending-confirmed', bvid: entry.bvid, rootId: entry.rootId })
      } else {
        // 并发的另一次维护已经处理掉这条记录：不重复记成功。
        log?.({ event: 'pending-gone', bvid: pending.bvid, rootId: pending.rootId })
      }
      continue
    }

    if (at >= Number(pending.expiresAt)) {
      const releasedAt = markReleased(state, {
        bvid: pending.bvid,
        rootId: pending.rootId,
        // 释放时间用原尝试时间：追溯这栋楼什么时候试过，而不是清理时间。
        at: pending.attemptedAt,
      })
      await persist?.(state)
      summary.released.push({ bvid: pending.bvid, rootId: pending.rootId, at: releasedAt })
      log?.({ event: 'pending-released', bvid: pending.bvid, rootId: pending.rootId })
    }
    // 未到期且没找到：保留 pending，等下一次维护。
  }

  return summary
}
