// /status 视图模型。
//
// 为什么独立成模块：设置页只读这一个接口，5 秒轮询一次；字段必须一次算好，
// 而且不能在轮询里做网络请求。唯一例外是登录态的 60 秒缓存校验
// （login.verifyCached 自己负责节流），否则登录过期后页面永远停在旧徽标。
//
// 这个模块只做组合，不再改业务状态：state/config 由 engine、login、round 维护。

import { normalizeSettings, ruleLines } from './config.mjs'
import { SKIP_KEYS, SKIP_LABELS } from './coverage.mjs'
import { resolveModel } from './model.mjs'
import { nextWakeAt } from './scheduler.mjs'
import { quotaOf } from './state.mjs'

export function createStatus({
  ctx,
  getConfig,
  home,
  login,
  engine,
  state,
  version,
  settingsInfo,
  errors = [],
  diagnostics,
  recordsInfo,
  now = Date.now,
}) {
  return async function status() {
    const at = Number(now())
    const config = { ...normalizeSettings(getConfig?.()) }

    let settingsWritable = false
    let revision = null
    const notes = [...errors]
    try {
      const settings = await settingsInfo?.()
      settingsWritable = settings?.writable === true
      const raw = settings?.revision
      revision = raw == null || raw === '' || !Number.isFinite(Number(raw)) ? null : Number(raw)
      if (Array.isArray(settings?.errors)) notes.push(...settings.errors)
    } catch (error) {
      notes.push(`读取 DSH 设置状态失败：${error?.message ?? error}`)
    }

    // 60 秒缓存的登录校验：失败只是暂时读不到，不改变页面其余部分。
    try {
      await login?.verifyCached?.()
    } catch {
      // 网络错误/宿主缺服务时保持上一次的 state.login 展示。
    }

    let running = null
    try {
      running = engine?.status?.() ?? null
    } catch {
      running = null
    }

    // 凭据服务状态：读不到/缺方法都按缺失处理，与 login.verify 的暂停口径一致。
    let credentials = { service: 'missing', recordPresent: false, legacyFilePresent: false }
    try {
      const info = await login?.credentialsInfo?.()
      if (info && typeof info === 'object') credentials = info
    } catch {
      // 读凭据服务失败不阻塞状态页；缺失由诊断与账号区显式说明。
    }

    const account = login?.status?.() ?? { bound: null, status: 'none', checkedAt: null }
    // 实际组合来自解析结果（不是配置字面值）：跟随/固定/回退/不可用都在 model.mjs 判定，
    // 设置页只展示这一份，避免页面与真实轮次各说一套（#13）。
    const model = await resolveModel(ctx, config)

    let checks = []
    const host = diagnostics?.host ?? {
      dsh: '未知',
      node: process.version,
      electron: process.versions.electron ?? null,
      platform: process.platform,
    }
    try {
      const report = await diagnostics?.report?.({
        settings: { writable: settingsWritable },
        model,
        account,
        credentials,
        state,
      })
      if (Array.isArray(report?.checks)) checks = report.checks
    } catch {
      // 自检失败不能把整张状态页打挂；缺的检查项由页面显示「未知」。
    }

    // 跟楼记录摘要（契约 §10）：只读历史文件的轻量投影；文件损坏/读失败按空记录，
    // 历史不可读不能连带状态页失败。
    let records = { total: 0, latestId: null, latestAt: null }
    try {
      const info = await recordsInfo?.()
      if (info && Number.isFinite(Number(info.total))) {
        records = {
          total: Number(info.total),
          latestId: info.latestId ?? null,
          latestAt: info.latestAt ?? null,
        }
      }
    } catch {
      // 保持零值；页面仍能打开记录页并重试。
    }

    // 滚动额度（含本轮上限 roundCap）：设置页只渲染这份结果，不重复计算。
    const quota = quotaOf(state, at, config.dailyLimit)

    return {
      ok: true,
      now: at,
      plugin: {
        version,
        node: process.version,
        dshHome: home?.base ?? '',
        stateDir: home?.dir ?? '',
        dshHomeSource: home?.source ?? 'auto',
      },
      config: { ...config, revision },
      // 规则摘要的单一来源：设置页优先渲染这里，避免本地再抄一份文案（#9）。
      rules: ruleLines(config),
      // 未命中原因键与文案的单一来源（coverage.mjs）；客户端只按这份标签渲染，
      // 不再维护 13 键表与中文文案（契约 §10）。
      skipLabels: SKIP_KEYS.map((key) => ({ key, label: SKIP_LABELS[key] })),
      settingsWritable,
      credentials,
      diagnostics: { host, checks },
      // 跟楼记录（#20）：与 /records 同一份文件，只透出摘要供设置页显示入口状态。
      records,
      account,
      model,
      running,
      schedule: {
        enabled: config.autoEnabled === true,
        enabledAt: state?.auto?.enabledAt ?? null,
        lastCheckStartedAt: state?.auto?.lastCheckStartedAt ?? null,
        // 下次唤醒由「上次开始时间 ?? 开启时间 + 间隔」与平台等待（notBefore）共同决定；
        // 与 engine.checkDue 用同一个纯函数，页面展示和实际启动不会漂移。
        nextDueAt: nextWakeAt({ state, config }),
        // 从未成功开始过自动检查：设置页据此显示「首次检查：<nextDueAt>」。
        firstRun: (state?.auto?.lastCheckStartedAt ?? null) === null,
        paused: state?.auto?.paused ?? null,
        waitUntil: state?.auto?.notBefore ?? null,
      },
      // 本轮上限 = min(每轮上限, 剩余滚动额度)，在宿主一次算好：client 只显示这个值，
      // 不再按配置与剩余额度自己取小（ADR 0004）。
      quota: { ...quota, roundCap: Math.min(config.roundLimit, quota.remaining) },
      results: {
        lastAuto: state?.results?.lastAuto ?? null,
        lastTrial: state?.results?.lastTrial ?? null,
        lastSuccess: state?.results?.lastSuccess ?? null,
      },
      errors: notes,
    }
  }
}
