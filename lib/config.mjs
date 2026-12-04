// 配置的唯一读法与写前校验。
//
// 为什么单独成模块：DSH 的插件 Config（volatile 字段）是配置唯一真相，但它的值
// 可能是 schemastery 的引用（`.get()`），也可能是测试里的普通值；设置页提交的
// patch 又必须先校验再进 `ctx.settings.update`。把这些口径集中在这里，HTTP 路由、
// 状态视图与规则摘要才不会各写一套范围判断。

import { isAbsolute } from 'node:path'

export const DEFAULTS = Object.freeze({
  autoEnabled: false,
  intervalHours: 6,
  dailyLimit: 3,
  lookbackHours: 72,
  dshHome: '',
  // 公开版新增字段（契约 §2）：每轮跟楼上限、每视频主楼读取目标、判读模型选择、
  // 跟楼记录的展示工作区。集中在这里定义，是为了让状态页、校验和设置页共用同一份默认值。
  roundLimit: 1,
  rootsTarget: 20,
  judgeModelMode: 'follow',
  judgeProvider: '',
  judgeModel: '',
  recordsWorkspace: '',
})

const NUMBER_KEYS = ['intervalHours', 'dailyLimit', 'lookbackHours']
const ROUND_LIMITS = [1, 2, 3]
const ROOTS_TARGETS = [10, 20, 40]
const JUDGE_MODES = ['follow', 'fixed']
// 模型名来自宿主路由表，长度只做防御上限，不做格式猜测。
const MODEL_TEXT_LIMIT = 200
const KNOWN_KEYS = Object.keys(DEFAULTS)

/** volatile 字段可能是 { get() } 引用；读取异常按缺省值处理，坏引用不应拖垮插件。 */
function readValue(value) {
  try {
    return typeof value?.get === 'function' ? value.get() : value
  } catch {
    return undefined
  }
}

/**
 * 数字配置的统一读法（round、auto-follow 复核与读取层共用）：
 * volatile 字段可能还是 { get() } 引用；坏值/缺失回退调用方给的 fallback。
 * fallback 一律传 DEFAULTS 里的字段，避免默认值在多个模块各写一份而漂移。
 */
export function numberSettingOf(value, fallback) {
  const resolved = Number(readValue(value))
  return Number.isFinite(resolved) ? resolved : fallback
}

function isPositiveInteger(value) {
  return Number.isSafeInteger(value) && value > 0
}

/** 模型名字段：只取字符串，去首尾空白并截断；非法类型回到空串。 */
function modelText(value) {
  return typeof value === 'string' ? value.trim().slice(0, MODEL_TEXT_LIMIT) : ''
}

/**
 * 把 apply(ctx, config) 拿到的 Config 读成普通对象。
 * 非法值一律回到 DEFAULTS：配置可能是旧版本、手改 YAML，或字段被别的工具写坏。
 */
export function normalizeSettings(raw) {
  const source = raw && typeof raw === 'object' ? raw : {}
  const result = { ...DEFAULTS }
  for (const key of NUMBER_KEYS) {
    const value = Number(readValue(source[key]))
    if (isPositiveInteger(value)) result[key] = value
  }
  const enabled = readValue(source.autoEnabled)
  if (typeof enabled === 'boolean') result.autoEnabled = enabled
  const home = readValue(source.dshHome)
  // 相对目录会让状态散落到进程 cwd，按“自动检测”处理而不是接受它。
  if (typeof home === 'string' && (home === '' || isAbsolute(home))) result.dshHome = home

  // 公开版字段：范围外的值同样回到默认，设置页与调度不各写一套判断。
  const roundLimit = Number(readValue(source.roundLimit))
  if (ROUND_LIMITS.includes(roundLimit)) result.roundLimit = roundLimit
  const rootsTarget = Number(readValue(source.rootsTarget))
  if (ROOTS_TARGETS.includes(rootsTarget)) result.rootsTarget = rootsTarget
  const mode = readValue(source.judgeModelMode)
  if (JUDGE_MODES.includes(mode)) result.judgeModelMode = mode
  const provider = modelText(readValue(source.judgeProvider))
  if (provider) result.judgeProvider = provider
  const model = modelText(readValue(source.judgeModel))
  if (model) result.judgeModel = model
  const workspace = readValue(source.recordsWorkspace)
  if (typeof workspace === 'string' && (workspace === '' || isAbsolute(workspace))) {
    result.recordsWorkspace = workspace
  }
  return result
}

/** 只挑出已知字段；未知字段静默忽略，避免前端拼错字段导致整次保存失败。 */
function pickPatch(body) {
  const patch = {}
  for (const key of KNOWN_KEYS) {
    if (Object.hasOwn(body, key)) patch[key] = body[key]
  }
  return patch
}

/**
 * 校验设置页提交的 patch。成功返回 {ok:true, patch}，失败返回 {ok:false, error}。
 * 数字必须是真正的安全正整数（字符串 "6" 也拒绝），因为 DSH 的 Config 字段是
 * Schema.natural，宽进会在下一次启动时被 schema 拒绝，插件直接不激活。
 */
export function validatePatch(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, error: '请求体必须是 JSON 对象' }
  }
  const patch = pickPatch(body)
  for (const key of NUMBER_KEYS) {
    if (!Object.hasOwn(patch, key)) continue
    if (!isPositiveInteger(patch[key])) return { ok: false, error: `${key} 必须是正整数` }
  }
  if (Object.hasOwn(patch, 'autoEnabled') && typeof patch.autoEnabled !== 'boolean') {
    return { ok: false, error: 'autoEnabled 必须是布尔值' }
  }
  if (Object.hasOwn(patch, 'dshHome')) {
    if (typeof patch.dshHome !== 'string') return { ok: false, error: 'dshHome 必须是字符串' }
    if (patch.dshHome !== '' && !isAbsolute(patch.dshHome)) {
      return { ok: false, error: 'dshHome 必须是空字符串或绝对路径' }
    }
  }
  if (Object.hasOwn(patch, 'roundLimit') && !ROUND_LIMITS.includes(patch.roundLimit)) {
    return { ok: false, error: 'roundLimit 必须是 1 到 3 的整数' }
  }
  if (Object.hasOwn(patch, 'rootsTarget') && !ROOTS_TARGETS.includes(patch.rootsTarget)) {
    return { ok: false, error: 'rootsTarget 只能是 10、20 或 40' }
  }
  if (Object.hasOwn(patch, 'judgeModelMode') && !JUDGE_MODES.includes(patch.judgeModelMode)) {
    return { ok: false, error: 'judgeModelMode 只能是 follow 或 fixed' }
  }
  for (const key of ['judgeProvider', 'judgeModel']) {
    if (!Object.hasOwn(patch, key)) continue
    if (typeof patch[key] !== 'string') return { ok: false, error: `${key} 必须是字符串` }
    if (patch[key].trim().length > MODEL_TEXT_LIMIT) {
      return { ok: false, error: `${key} 不能超过 ${MODEL_TEXT_LIMIT} 个字符` }
    }
    patch[key] = modelText(patch[key])
  }
  if (Object.hasOwn(patch, 'recordsWorkspace')) {
    if (typeof patch.recordsWorkspace !== 'string') {
      return { ok: false, error: 'recordsWorkspace 必须是字符串' }
    }
    if (patch.recordsWorkspace !== '' && !isAbsolute(patch.recordsWorkspace)) {
      return { ok: false, error: 'recordsWorkspace 必须是空字符串或绝对路径' }
    }
  }
  return { ok: true, patch }
}

/**
 * 跨字段校验：固定模型必须同时给出提供方和模型。
 * 单字段校验在 validatePatch 里；这条需要与现有配置合并后才能判断，因此单独导出，
 * 由保存入口在合并出下一份配置后调用，避免两个入口各写一遍。
 */
export function modelSelectionError(config) {
  const value = config && typeof config === 'object' ? config : {}
  if (value.judgeModelMode !== 'fixed') return null
  const provider = typeof value.judgeProvider === 'string' ? value.judgeProvider.trim() : ''
  const model = typeof value.judgeModel === 'string' ? value.judgeModel.trim() : ''
  if (!provider || !model) return '固定模型必须同时填写提供方和模型'
  return null
}

/** 规则摘要短句：状态页和设置页共用，避免两边各写一份文案。 */
export function ruleLines(raw) {
  const config = normalizeSettings(raw)
  return [
    `每 ${config.intervalHours} 小时自动检查一次；开启后按间隔检查，下一个计划时间显示在运行页。`,
    `滚动 24 小时最多成功跟 ${config.dailyLimit} 栋，每轮最多 ${config.roundLimit} 栋。`,
    `只看楼尾最后一句在 ${config.lookbackHours} 小时内的楼（含边界）。`,
    '复读成立：楼尾最近两句来自不同账号，仅去首尾空白后原文相同；主评论也算第一句。',
    '「哈哈哈哈」等常见反应需最近三句相同且来自三个不同账号连续复读。',
    '专用账号已参与、已发送或待确认的楼跳过；不同主评论下相同原文互不影响。',
    '实际提及、针对个人的辱骂、骚扰和围攻一律跳过，模型须引用本楼证据。',
    '发送文本保留原句用字和标点；模型只判断，不改写文案。',
  ]
}
