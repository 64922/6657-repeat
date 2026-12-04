// 脱敏诊断报告。
//
// 为什么单独成模块：/status 要自检清单、设置页要复制文本、真实验收要能把这
// 些内容直接贴到工单里；三处必须共用同一份口径，而且只能挑安全字段。
//
// 硬约束：报告里绝不出现 cookie、SESSDATA、bili_jct、csrf、二维码 key、token。
// 因此这里不整体序列化 ctx/state/配置，只逐项挑出允许展示的标量。

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const UNKNOWN = '未知'
const LEGACY_WARNING = '检测到旧版明文凭据文件，已停用，请删除后重新扫码'

/** UID 脱敏：前 3 + *** + 后 3（契约 §8.3）。 */
export function maskUid(value) {
  const uid = String(value ?? '').trim()
  if (!uid) return ''
  return `${uid.slice(0, 3)}***${uid.slice(-3)}`
}

const OUTCOME_TEXT = {
  would: '试跑选中',
  chosen: '已跟楼',
  none: '跳过（没有合格楼）',
  quota: '跳过（额度已用尽）',
  error: '出错',
}

function formatTime(value) {
  const at = Number(value)
  if (!Number.isFinite(at) || at <= 0) return ''
  return new Date(at).toLocaleString('zh-CN', { hour12: false })
}

function lookupService(ctx, name) {
  try {
    return ctx?.get?.(name)
  } catch {
    return undefined
  }
}

/**
 * DSH 版本：优先宿主提供的字段；没有就读取安装目录的 package.json。
 * 为什么读 package.json：Electron 主进程能读 asar 内文件，这是不新增依赖的可靠来源。
 * 读不到就写「未知」，不根据 productName 或环境变量猜版本。
 */
function detectDshVersion({ ctx, env, readFile }) {
  for (const name of ['dshVersion', 'appVersion']) {
    const value = lookupService(ctx, name)
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  const installDir = typeof env?.DSH_INSTALL_DIR === 'string' ? env.DSH_INSTALL_DIR.trim() : ''
  if (!installDir) return UNKNOWN
  try {
    const parsed = JSON.parse(readFile(join(installDir, 'package.json')))
    const version = parsed?.version
    return typeof version === 'string' && version.trim() ? version.trim() : UNKNOWN
  } catch {
    return UNKNOWN
  }
}

const maskUidOrNone = (uid) => (uid ? maskUid(uid) : '')

export function createDiagnostics({
  ctx,
  version,
  home,
  state,
  env = process.env,
  readFile = readFileSync,
  exists = existsSync,
  now = Date.now,
}) {
  const host = {
    dsh: detectDshVersion({ ctx, env, readFile }),
    node: process.versions.node ?? null,
    electron: process.versions.electron ?? null,
    platform: process.platform,
  }

  async function report({
    settings = {},
    model = {},
    account = {},
    credentials = {},
    state: snapshot = state,
  } = {}) {
    const at = Number(now())
    const service = credentials?.service === 'ok' ? 'ok' : 'missing'
    const recordPresent = credentials?.recordPresent === true
    const legacyFilePresent = credentials?.legacyFilePresent === true
    const settingsWritable = settings?.writable === true
    const bound = account?.bound ?? null
    const modelAvailable = model?.available !== false && Boolean(model?.provider && model?.model)
    const modelText = modelAvailable
      ? `${model.provider} / ${model.model}`
      : '没有可用的模型路由'
    const nodeOk = typeof globalThis.fetch === 'function'

    let credentialsDetail
    if (service === 'ok') {
      credentialsDetail = recordPresent ? '凭据服务可用，已保存登录凭证' : '凭据服务可用，尚未保存登录凭证'
    } else {
      credentialsDetail = '缺少凭据服务：已暂停绑定与发送。请换到带凭据服务的桌面 profile，或安装/启用凭据服务后重启 DSH'
    }
    if (legacyFilePresent) credentialsDetail = `${credentialsDetail}；${LEGACY_WARNING}`

    const stateDirOk = Boolean(home?.dir) && Boolean(exists(home.dir))
    const accountDetail = bound
      ? `${bound.nickname || '（未取到昵称）'} · UID ${maskUidOrNone(bound.uid)}`
      : '未绑定 B 站账号'
    const settingsDetail = settingsWritable ? '可写' : '只读：DSH 设置服务不可用'
    const credentialsState = service === 'ok'
      ? `可用（${recordPresent ? '已保存登录凭证' : '尚未保存登录凭证'}）`
      : '缺少（已暂停绑定与发送）'

    const checks = [
      { id: 'credentials', label: '凭据服务', ok: service === 'ok', detail: credentialsDetail },
      { id: 'settings', label: '设置服务', ok: settingsWritable, detail: settingsDetail },
      { id: 'state-dir', label: '数据目录', ok: stateDirOk, detail: home?.dir || '未解析到数据目录' },
      { id: 'llm', label: '模型', ok: modelAvailable, detail: modelText },
      { id: 'account', label: '绑定账号', ok: Boolean(bound), detail: accountDetail },
      {
        id: 'node',
        label: 'Node 运行时',
        ok: nodeOk,
        detail: `Node ${host.node || UNKNOWN}${host.electron ? ` / Electron ${host.electron}` : ''}${nodeOk ? '' : '：缺少内置 fetch'}`,
      },
    ]

    const lines = [
      '自动跟楼（dsh-6657-repeat）脱敏诊断',
      `生成时间：${formatTime(at) || '—'}`,
      `插件版本：${version || UNKNOWN}`,
      `DSH 版本：${host.dsh}`,
      `Node：${host.node || UNKNOWN}`,
      `Electron：${host.electron || '未运行在 Electron'}`,
      `平台：${host.platform || UNKNOWN}`,
      `数据目录：${home?.dir || UNKNOWN}`,
      `绑定账号：${bound ? `${bound.nickname || '（未取到昵称）'}（UID ${maskUidOrNone(bound.uid) || UNKNOWN}）` : '未绑定'}`,
      `凭据服务：${credentialsState}${legacyFilePresent ? `；${LEGACY_WARNING}` : ''}`,
      `设置服务：${settingsDetail}`,
      `模型：${modelText}${model?.source ? `（来源：${model.source}）` : ''}`,
      `最近一轮：${recentText(snapshot)}`,
      '自检：',
      ...checks.map((check) => `- [${check.ok ? '正常' : '异常'}] ${check.label}：${check.detail}`),
    ]

    return { text: lines.join('\n'), checks }
  }

  return { host, report }
}

/** 最近一轮只挑展示字段（模式/结果/时间），不把 reason 或原始错误整体带进诊断。 */
function recentText(snapshot) {
  const auto = snapshot?.results?.lastAuto ?? null
  const trial = snapshot?.results?.lastTrial ?? null
  const result = auto ?? trial
  if (!result) return '没有运行记录'
  const mode = result.mode === 'readonly' ? '只读试跑' : '自动检查'
  const outcome = OUTCOME_TEXT[result.outcome] ?? result.outcome ?? '未知结果'
  const finishedAt = formatTime(result.finishedAt)
  return `${mode} · ${outcome}${finishedAt ? ` · ${finishedAt}` : ''}`
}
