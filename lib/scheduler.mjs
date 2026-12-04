// 自动检查的调度规则（工单 #8）。
//
// 为什么独立成纯函数模块：到期判断同时被 engine.checkDue（真正启动一轮）、
// status（展示下次检查和平台等待）与测试消费；一旦写进 engine，展示口径和
// 启动口径就会各算一套。这里不碰 IO、不读时钟，所有时间由调用方传入。
//
// 规则（ARCH §2 / 契约 §3，2026-12-04 修订）：
//   - 下次到期 = 当前启用周期内的「上次自动检查开始时间 ?? 开启时间」+ 间隔；
//   - 关闭 → 开启：锚定 enabledAt，停用很久后的旧 lastCheckStartedAt 不能把计划拉到过去；
//   - 到点才跑第一轮；只有完全没有开启时间/检查时间的历史状态才退回「立即到期」；
//   - 暂停（登录过期/错号/待人工验证）与平台等待（notBefore）未到 ⇒ 不到期；
//   - 修改间隔后由派生计算自动生效，state.auto.nextDueAt 只用于展示与重启回读。
//   - 休眠/重启后错过多少个周期都只补一次：这里只回答「现在是否到期」。

const HOUR = 3600_000
// 账号不一致的错误码：这类暂停要等用户换回原账号，而不是重新登录。
const WRONG_ACCOUNT_CODES = new Set(['ACCOUNT_MISMATCH', 'ACCOUNT_CHANGED'])
// 宿主缺少凭据服务：恢复方式是换 profile/安装服务，与登录过期不是同一类暂停。
const CREDENTIALS_CODE = 'CREDENTIALS_UNAVAILABLE'

const time = (value) => {
  if (value === null || value === undefined || value === '') return null
  const number = Number(value)
  return Number.isFinite(number) ? number : null
}

const hours = (value) => {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? number : null
}

/**
 * 到期基准：只认当前启用周期内的上次检查。
 * 停用很久后再开启时 enabledAt 晚于旧 lastCheckStartedAt，此时必须用 enabledAt，
 * 否则「旧检查时间 + 间隔」落在过去，开启后下一个 tick 就立刻开跑（契约 §3）。
 * 同一启用周期内（last >= enabledAt）仍以最近一次检查开始时间为准。
 */
function dueBase(auto = {}) {
  const last = time(auto.lastCheckStartedAt)
  const enabled = time(auto.enabledAt)
  if (last === null) return enabled
  if (enabled === null) return last
  return last >= enabled ? last : enabled
}

/** 下次到期 = 到期基准 + 间隔；没有基准或间隔非法时返回 null。 */
export function nextDueAt({ lastCheckStartedAt, enabledAt, intervalHours } = {}) {
  const base = dueBase({ lastCheckStartedAt, enabledAt })
  const interval = hours(intervalHours)
  if (base === null || interval === null) return null
  return base + interval * HOUR
}

/** 现在是否该跑一次自动检查。autoEnabled 由调用方（engine.checkDue）负责。 */
export function isDue({ state, config, now } = {}) {
  const at = time(now)
  if (at === null) return false
  const auto = state?.auto ?? {}
  if (auto.paused) return false
  const waitUntil = time(auto.notBefore)
  if (waitUntil !== null && waitUntil > at) return false

  // 没有开启时间的历史状态（v1 之前）才退回立即到期；正常开启过的状态一定有计划。
  if (dueBase(auto) === null) return true
  const due = nextDueAt({
    lastCheckStartedAt: auto.lastCheckStartedAt,
    enabledAt: auto.enabledAt,
    intervalHours: config?.intervalHours,
  })
  return due !== null && due <= at
}

/**
 * 展示用「下一次唤醒时间」：到期时间与平台等待时间取较晚者。
 * 暂停时仍有计划时间，但状态页会优先显示暂停横幅，由调用方决定怎么呈现。
 */
export function nextWakeAt({ state, config } = {}) {
  const due = nextDueAt({
    lastCheckStartedAt: state?.auto?.lastCheckStartedAt,
    enabledAt: state?.auto?.enabledAt,
    intervalHours: config?.intervalHours,
  })
  const waitUntil = time(state?.auto?.notBefore)
  const candidates = [due, waitUntil].filter((value) => value !== null)
  if (candidates.length === 0) return null
  return Math.max(...candidates)
}

/**
 * 一轮结果 → 是否暂停自动跟楼。
 * 接受 §3.3 result（读 result.error）或直接传 RoundError，返回 §4 的 paused 形状或 null。
 * 限流/未知错误不暂停：平台给出等待时长时由 engine 设 auto.notBefore，下一计划轮再试。
 */
export function pauseFromResult(result, now) {
  if (!result || typeof result !== 'object') return null
  const error = result.error && typeof result.error === 'object'
    ? result.error
    : (typeof result.kind === 'string' ? result : null)
  if (!error) return null

  let kind = null
  if (error.kind === 'verification') kind = 'verification'
  else if (error.kind === 'auth') {
    if (String(error.code) === CREDENTIALS_CODE) kind = 'credentials'
    else kind = WRONG_ACCOUNT_CODES.has(String(error.code)) ? 'wrong-account' : 'login-expired'
  }
  if (!kind) return null

  const at = time(error.at)
  return {
    kind,
    reason: String(error.message ?? ''),
    at: at === null ? (time(now) ?? 0) : at,
  }
}
