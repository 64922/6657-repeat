// 运行状态模型：额度、排除、待确认与最近结果。
//
// 为什么单独成模块：同一套规则要同时服务 engine（运行前）、status（展示）、
// round（发送前复核，由 #6/#7 扩展）以及重启后的回读。纯函数优先、不碰 IO，
// 让测试用固定时钟直接锁定 ARCH §4 的五条语义：
//   - 滚动 24 小时额度把待确认也算占用；
//   - 确认成功按原发送时间计；
//   - attempted（含 released）永久排除该楼；
//   - 不同主评论下相同原文互不影响（键 = bvid + rootId）；
//   - 跳过/试跑的结果不能覆盖上次成功跟楼。

export const STATE_VERSION = 2
export const QUOTA_WINDOW_HOURS = 24
export const PENDING_TTL_MS = QUOTA_WINDOW_HOURS * 3600_000
const SUCCESS_LIMIT = 100
const ATTEMPTED_LIMIT = 500
const LOGIN_STATUSES = new Set(['none', 'ok', 'expired', 'mismatch', 'unknown'])
const ATTEMPT_OUTCOMES = new Set(['sent', 'pending', 'released', 'failed'])
const AUTO_OUTCOMES = new Set(['would', 'chosen', 'none', 'quota', 'paused', 'error'])

export function emptyState() {
  return {
    version: STATE_VERSION,
    login: { boundUid: null, nickname: null, lastVerifiedAt: null, status: 'none' },
    auto: {
      enabledAt: null,
      lastCheckStartedAt: null,
      nextDueAt: null,
      paused: null,
      notBefore: null,
      lastOutcome: null,
    },
    successes: [],
    pending: [],
    attempted: [],
    results: { lastAuto: null, lastTrial: null, lastSuccess: null },
  }
}

const text = (value) => (typeof value === 'string' ? value : null)
const time = (value) => {
  if (value === null || value === undefined || value === '') return null
  const number = Number(value)
  return Number.isFinite(number) ? number : null
}

function normalizeLogin(raw) {
  const source = raw && typeof raw === 'object' ? raw : {}
  const uid = source.boundUid
  return {
    // UID 来自接口时可能是数字；统一成字符串，比较时不用记类型。
    boundUid: uid == null || uid === '' ? null : String(uid),
    nickname: text(source.nickname),
    lastVerifiedAt: time(source.lastVerifiedAt),
    status: LOGIN_STATUSES.has(source.status) ? source.status : 'none',
  }
}

function normalizeAuto(raw) {
  const source = raw && typeof raw === 'object' ? raw : {}
  const paused = source.paused && typeof source.paused === 'object'
    ? {
        kind: text(source.paused.kind) ?? 'unknown',
        reason: text(source.paused.reason) ?? '',
        at: time(source.paused.at) ?? 0,
      }
    : null
  // v1 状态没有 enabledAt：用上次自动检查开始时间近似（契约 §12），否则升级用户
  // 会丢掉到期基准，重启后被当成「立即到期」。v2 里显式 null 表示从未开启过，
  // 不能被回落覆盖，否则关闭自动跟楼再回读会凭空产生开启时间。
  const enabledAt = source.enabledAt === null
    ? null
    : (time(source.enabledAt) ?? time(source.lastCheckStartedAt))
  return {
    enabledAt,
    lastCheckStartedAt: time(source.lastCheckStartedAt),
    nextDueAt: time(source.nextDueAt),
    paused,
    // 平台要求等待到的时间（#8）；旧 state 没有这个字段，补 null 才能安全回读。
    notBefore: time(source.notBefore),
    lastOutcome: AUTO_OUTCOMES.has(source.lastOutcome) ? source.lastOutcome : null,
  }
}

const sortByAt = (list) => list.sort((a, b) => a.at - b.at)

function normalizeSuccesses(raw) {
  const list = Array.isArray(raw) ? raw : []
  const valid = list
    .filter((item) => item && time(item.at) !== null && text(item.bvid) && text(item.rootId))
    .map((item) => ({
      at: time(item.at),
      bvid: String(item.bvid),
      rootId: String(item.rootId),
      rpid: item.rpid == null ? null : String(item.rpid),
      link: text(item.link) ?? '',
    }))
  return sortByAt(valid).slice(-SUCCESS_LIMIT)
}

function normalizePending(raw) {
  const list = Array.isArray(raw) ? raw : []
  const valid = []
  for (const item of list) {
    if (!item || time(item.attemptedAt) === null || !text(item.bvid) || text(item.rootId) == null) continue
    const attemptedAt = time(item.attemptedAt)
    valid.push({
      id: text(item.id) ?? attemptedKey(item),
      bvid: String(item.bvid),
      aid: Number.isFinite(Number(item.aid)) ? Number(item.aid) : null,
      rootId: String(item.rootId),
      link: text(item.link) ?? '',
      text: text(item.text) ?? '',
      attemptedAt,
      // 旧文件可能没有 expiresAt；按 ARCH 的 24 小时规则补齐，否则额度永远释放不了。
      expiresAt: time(item.expiresAt) ?? attemptedAt + PENDING_TTL_MS,
    })
  }
  return valid
}

function normalizeAttempted(raw) {
  const list = Array.isArray(raw) ? raw : []
  const valid = list
    .filter((item) => item && time(item.at) !== null && text(item.bvid) && text(item.rootId)
      && ATTEMPT_OUTCOMES.has(item.outcome))
    .map((item) => ({
      bvid: String(item.bvid),
      rootId: String(item.rootId),
      at: time(item.at),
      outcome: item.outcome,
    }))
  return sortByAt(valid).slice(-ATTEMPTED_LIMIT)
}

function normalizeResults(raw) {
  const source = raw && typeof raw === 'object' ? raw : {}
  const view = (value) => (value && typeof value === 'object' ? value : null)
  return {
    lastAuto: view(source.lastAuto),
    lastTrial: view(source.lastTrial),
    lastSuccess: view(source.lastSuccess),
  }
}

/** 旧版本/缺字段/手写坏值都要能安全回读；返回全新对象，避免共享旧引用。 */
export function normalizeState(raw) {
  const source = raw && typeof raw === 'object' ? raw : {}
  return {
    version: STATE_VERSION,
    login: normalizeLogin(source.login),
    auto: normalizeAuto(source.auto),
    successes: normalizeSuccesses(source.successes),
    pending: normalizePending(source.pending),
    attempted: normalizeAttempted(source.attempted),
    results: normalizeResults(source.results),
  }
}

/** 楼键：不同主评论（rootId）下出现相同原文时互不影响。 */
export function attemptedKey(cell) {
  return `${String(cell?.bvid ?? '')}:${String(cell?.rootId ?? '')}`
}

const sameCell = (item, cell) =>
  String(item?.bvid) === String(cell?.bvid) && String(item?.rootId) === String(cell?.rootId)

/**
 * 滚动 24 小时额度。ARCH §4 明确用 `at > now - 24h`：
 * 恰好 24 小时前的成功不再占名额；待确认从尝试时刻起暂占一个名额。
 */
export function quotaOf(state, now, limit) {
  const since = Number(now) - QUOTA_WINDOW_HOURS * 3600_000
  const cap = Number.isSafeInteger(limit) && limit >= 0 ? limit : 0
  const used = (state?.successes ?? []).filter((item) => Number(item?.at) > since).length
  const pending = (state?.pending ?? []).filter((item) => Number(item?.attemptedAt) > since).length
  return {
    limit: cap,
    used,
    pending,
    remaining: Math.max(0, cap - used - pending),
    windowHours: QUOTA_WINDOW_HOURS,
  }
}

/** attempted（任意 outcome，含 released）或 pending 中同键存在 ⇒ 该楼永久排除。 */
export function isExcluded(state, cell) {
  if (!cell) return false
  return [...(state?.attempted ?? []), ...(state?.pending ?? [])].some((item) => sameCell(item, cell))
}

function upsertAttempted(state, entry) {
  // 同一栋楼只保留最新一条尝试记录：pending → sent/released 是状态迁移，不是新事件。
  state.attempted = (state.attempted ?? []).filter((item) => !sameCell(item, entry))
  state.attempted.push(entry)
  sortByAt(state.attempted)
  if (state.attempted.length > ATTEMPTED_LIMIT) state.attempted = state.attempted.slice(-ATTEMPTED_LIMIT)
  return entry
}

function pushSuccess(state, entry) {
  state.successes = [...(state.successes ?? []), entry]
  sortByAt(state.successes)
  if (state.successes.length > SUCCESS_LIMIT) state.successes = state.successes.slice(-SUCCESS_LIMIT)
  return entry
}

function removePending(state, cell) {
  const found = (state.pending ?? []).find((item) => sameCell(item, cell))
  state.pending = (state.pending ?? []).filter((item) => !sameCell(item, cell))
  return found ?? null
}

/** 释放过期 pending：从 pending 删除（腾出额度），attempted 记为 released（继续排除）。 */
export function prune(state, now) {
  const at = Number(now)
  // 平台等待一旦过去就不再是约束：留着旧值会让状态页显示错误的下次唤醒时间，
  // 也会让客户端误以为仍在等待。等待是「到点即失效」的一次性字段。
  if (state.auto && time(state.auto.notBefore) !== null && Number(state.auto.notBefore) <= at) {
    state.auto.notBefore = null
  }
  const expired = (state.pending ?? []).filter((item) => Number(item.expiresAt) <= at)
  if (expired.length > 0) {
    state.pending = (state.pending ?? []).filter((item) => Number(item.expiresAt) > at)
    for (const item of expired) {
      upsertAttempted(state, {
        bvid: String(item.bvid),
        rootId: String(item.rootId),
        // 释放时间用原尝试时间：追溯“这栋楼什么时候试过”，而不是清理时间。
        at: Number(item.attemptedAt),
        outcome: 'released',
      })
    }
  }
  state.successes = sortByAt(state.successes ?? []).slice(-SUCCESS_LIMIT)
  state.attempted = sortByAt(state.attempted ?? []).slice(-ATTEMPTED_LIMIT)
  return state
}

/** 发送请求已发出但结果未知：先占额度 24 小时，并让该楼立即排除。 */
export function markPending(state, { bvid, aid = null, rootId, link = '', text: body = '', attemptedAt }) {
  const cell = { bvid, rootId }
  const when = Number.isFinite(Number(attemptedAt)) ? Number(attemptedAt) : 0
  removePending(state, cell)
  const entry = {
    id: attemptedKey(cell),
    bvid: String(bvid),
    aid: Number.isFinite(Number(aid)) ? Number(aid) : null,
    rootId: String(rootId),
    link: String(link ?? ''),
    text: String(body ?? ''),
    attemptedAt: when,
    expiresAt: when + PENDING_TTL_MS,
  }
  state.pending = [...(state.pending ?? []), entry]
  upsertAttempted(state, { bvid: entry.bvid, rootId: entry.rootId, at: when, outcome: 'pending' })
  return entry
}

/** 回执确认成功：成功时间用真实发送时间（没有则 pending 的尝试时间），从 pending 移除。 */
export function markSent(state, { bvid, rootId, rpid = null, link = '', at }) {
  const cell = { bvid, rootId }
  const pending = removePending(state, cell)
  const when = time(at) ?? pending?.attemptedAt ?? 0
  const entry = {
    at: when,
    bvid: String(bvid),
    rootId: String(rootId),
    rpid: rpid == null ? null : String(rpid),
    link: String(link || pending?.link || ''),
  }
  pushSuccess(state, entry)
  upsertAttempted(state, { bvid: entry.bvid, rootId: entry.rootId, at: when, outcome: 'sent' })
  return entry
}

/**
 * 释放名额但保留排除的公共迁移：清掉 pending，attempted 记调用方给的状态。
 * released = 24 小时没核实到；failed = 平台明确回了失败。两者都释放名额、都继续排除。
 */
function releaseAs(state, { bvid, rootId, at }, outcome) {
  const pending = removePending(state, { bvid, rootId })
  const existing = (state.attempted ?? []).find((item) => sameCell(item, { bvid, rootId }))
  const when = time(at) ?? pending?.attemptedAt ?? existing?.at ?? 0
  upsertAttempted(state, { bvid: String(bvid), rootId: String(rootId), at: when, outcome })
  return when
}

/** 到期未确认：释放名额但保留排除；调用方（#7）也可在拿到明确失败时直接释放。 */
export function markReleased(state, { bvid, rootId, at }) {
  return releaseAs(state, { bvid, rootId, at }, 'released')
}

/** 明确失败：释放名额（该楼继续排除，不重试同一栋），attempted 口径与 pending 区分。 */
export function markFailed(state, { bvid, rootId, at }) {
  return releaseAs(state, { bvid, rootId, at }, 'failed')
}

/** 迟到回执确认：只处理已存在的 pending；未知 pending 不生成成功记录。 */
export function markConfirmed(state, { id = null, bvid, rootId, at, rpid = null, link = '' }) {
  const matches = (item) => (id ? item.id === id : sameCell(item, { bvid, rootId }))
  const pending = (state.pending ?? []).find(matches)
  if (!pending) return null
  state.pending = state.pending.filter((item) => item !== pending)
  const when = time(at) ?? pending.attemptedAt
  const entry = {
    at: when,
    bvid: pending.bvid,
    rootId: pending.rootId,
    rpid: rpid == null ? null : String(rpid),
    link: String(link || pending.link || ''),
  }
  pushSuccess(state, entry)
  upsertAttempted(state, { bvid: entry.bvid, rootId: entry.rootId, at: when, outcome: 'sent' })
  return entry
}

/**
 * 展示用结果视图。跳过/试跑只写自己的槽位：
 * lastTrial 永不覆盖 lastAuto，两者都不碰 lastSuccess（上次成功跟楼直达链接）。
 */
export function recordResult(state, mode, view) {
  state.results = state.results ?? { lastAuto: null, lastTrial: null, lastSuccess: null }
  if (mode === 'auto') state.results.lastAuto = view ?? null
  else state.results.lastTrial = view ?? null
  return state.results
}

/** §3.3 result → 页面展示子集；自动轮额外带 nextDueAt，发送结果始终保留。 */
export function toResultView(result) {
  if (!result || typeof result !== 'object') return null
  const examined = result.examined ?? {}
  const view = {
    mode: result.mode ?? null,
    outcome: result.outcome ?? null,
    examined: {
      videos: examined.videos ?? 0,
      roots: examined.roots ?? 0,
      threads: examined.threads ?? 0,
      candidates: examined.candidates ?? 0,
      // ADR 0001：每视频实际读取数/目标数；旧记录没有该字段时补空数组，客户端不用判 undefined。
      perVideo: Array.isArray(examined.perVideo) ? examined.perVideo : [],
    },
    chosen: result.chosen ?? null,
    // 公开版展示字段（契约 §5）：拟跟顺序、判读过的楼、未选原因、未命中分类计数与逐栋回执。
    // 状态页只负责透传，判断仍在 round 里做；缺字段时给空数组/空对象，客户端不用判 undefined。
    picks: Array.isArray(result.picks) ? result.picks : [],
    evaluated: Array.isArray(result.evaluated) ? result.evaluated : [],
    notSelected: Array.isArray(result.notSelected) ? result.notSelected : [],
    skipCounts: result.skipCounts && typeof result.skipCounts === 'object' ? result.skipCounts : {},
    sends: Array.isArray(result.sends) ? result.sends : [],
    modelSkipped: Array.isArray(result.modelSkipped) ? result.modelSkipped : [],
    reason: typeof result.reason === 'string' ? result.reason : '',
    error: result.error ?? null,
    finishedAt: time(result.finishedAt),
    send: result.send ?? null,
  }
  if (result.mode === 'auto') view.nextDueAt = time(result.nextDueAt)
  return view
}
