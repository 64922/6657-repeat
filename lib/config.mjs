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
})

const NUMBER_KEYS = ['intervalHours', 'dailyLimit', 'lookbackHours']
const KNOWN_KEYS = Object.keys(DEFAULTS)

/** volatile 字段可能是 { get() } 引用；读取异常按缺省值处理，坏引用不应拖垮插件。 */
function readValue(value) {
  try {
    return typeof value?.get === 'function' ? value.get() : value
  } catch {
    return undefined
  }
}

function isPositiveInteger(value) {
  return Number.isSafeInteger(value) && value > 0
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
  return { ok: true, patch }
}

/** 规则摘要短句：状态页和设置页共用，避免两边各写一份文案。 */
export function ruleLines(raw) {
  const config = normalizeSettings(raw)
  return [
    `每 ${config.intervalHours} 小时自动检查一次；首次开启会立即检查。`,
    `滚动 24 小时最多成功跟 ${config.dailyLimit} 栋，每轮最多 1 栋。`,
    `只看楼尾最后一句在 ${config.lookbackHours} 小时内的楼（含边界）。`,
    '复读成立：楼尾最近两句来自不同账号，仅去首尾空白后原文相同；主评论也算第一句。',
    '「哈哈哈哈」等常见反应需最近三句相同且来自三个不同账号连续复读。',
    '专用账号已参与、已发送或待确认的楼跳过；不同主评论下相同原文互不影响。',
    '实际提及、针对个人的辱骂、骚扰和围攻一律跳过，模型须引用本楼证据。',
    '发送文本保留原句用字和标点；模型只判断，不改写文案。',
  ]
}
