// 宿主接线：设置读写、HTTP 路由、自带设置页声明与 60 秒定时器。
//
// 为什么单独成模块：这些都是「和 DSH 宿主打交道」的胶水，可选服务缺失
// （没有 connection/settings/timer）时插件其余功能仍要可用；集中放在 index.js
// 会把装配层推到 500 行以上，也不便单独验收注册顺序与失败兜底。

import { modelSelectionError, validatePatch } from './config.mjs'
import { createRoutes } from './routes.mjs'

/**
 * 设置读写服务：/status 的 settingsInfo 与 POST /config 共用同一套访问口径。
 * 保存成功后调用方（index.js）用本地 overlay 立即回读新值，不依赖 volatile 引用刷新。
 */
export function createSettingsService(ctx, { name, getConfig, setConfigOverlay, engine, log }) {
  function settingsAccess() {
    let settings
    let editor
    try {
      settings = ctx.get('settings')
    } catch {
      settings = undefined
    }
    try {
      editor = ctx.get('configEditor')
    } catch {
      editor = undefined
    }
    let entryId = 'repeat-review'
    try {
      const entry = editor?.entries?.().find((row) => row?.options?.name === name)
      if (entry?.options?.id) entryId = entry.options.id
    } catch {
      // 配置编辑器还没就绪时用 patch 里的 id 兜底。
    }
    return { settings, editor, entryId }
  }

  async function settingsInfo() {
    const { settings, editor, entryId } = settingsAccess()
    const writable = Boolean(settings && editor && typeof settings.update === 'function')
    if (!writable) {
      return { writable: false, revision: null, errors: ['DSH 设置服务不可用：设置页只能查看状态，无法保存'] }
    }
    let revision = null
    const errors = []
    try {
      const descriptor = settings.describe?.().find((row) => row?.ns === entryId)
      if (descriptor && Number.isFinite(Number(descriptor.revision))) revision = Number(descriptor.revision)
    } catch (error) {
      errors.push(`读取设置版本失败：${error?.message ?? error}`)
    }
    return { writable: true, revision, errors }
  }

  async function saveConfig(body) {
    const { settings, editor, entryId } = settingsAccess()
    if (!settings || !editor || typeof settings.update !== 'function') {
      return { ok: false, error: 'DSH 设置服务不可用，无法保存配置' }
    }
    const checked = validatePatch(body)
    if (!checked.ok) return checked
    const patch = checked.patch
    // 跨字段校验要用「保存后的完整配置」判断，单看 patch 会漏掉只改其中一个字段的情况。
    const modelError = modelSelectionError({ ...getConfig(), ...patch })
    if (modelError) return { ok: false, error: modelError }

    // 保存前的完整配置：engine 用它识别「关闭 → 开启」与间隔变化，重算开启时间与计划。
    const before = getConfig()

    let revision = null
    try {
      const descriptor = settings.describe?.().find((row) => row?.ns === entryId)
      if (descriptor && Number.isFinite(Number(descriptor.revision))) revision = Number(descriptor.revision)
    } catch {
      // 读不到 revision 时不带 expectedRevision 保存，仍然可用。
    }

    if (Object.keys(patch).length > 0) {
      try {
        await settings.update(entryId, patch, revision ?? undefined)
      } catch (error) {
        return { ok: false, error: `保存到 DSH 设置失败：${error?.message ?? error}` }
      }
      setConfigOverlay(patch)
    }

    let nextRevision = revision
    try {
      const descriptor = settings.describe?.().find((row) => row?.ns === entryId)
      if (descriptor && Number.isFinite(Number(descriptor.revision))) nextRevision = Number(descriptor.revision)
    } catch {
      // 版本号只用于下一次写入的乐观并发校验，读不到不影响本次结果。
    }

    const after = getConfig()
    if (Object.keys(patch).length > 0) {
      // 保存只同步计划（首次开启写开启时间、改间隔重算），绝不在这里启动一轮：
      // 首次开启应显示计划时间，到点由 60 秒定时器开始第一轮（契约 §3）。
      try {
        await engine.syncConfig({ before, after })
      } catch (error) {
        log('warn', `保存配置后的计划同步失败：${error?.message ?? error}`)
      }
    }
    return { ok: true, config: { ...after, revision: nextRevision }, revision: nextRevision }
  }

  return { settingsInfo, saveConfig }
}

/**
 * 注册 /api/6657-repeat/* 路由（可选服务：没有 connection 时插件其余功能仍可用）。
 * login 包装扫码成功回调：同 UID 重新登录要解除自动跟楼的暂停。
 */
export function wireRoutes(ctx, {
  log,
  diagnostics,
  login,
  engine,
  getStatus,
  saveConfig,
  getDiagnostics,
  judgeSample,
  getRecords,
  getWorkspaces,
  getSessionScope,
}) {
  try {
    const loginForRoutes = {
      start: () => login.start(),
      poll: async (key) => {
        const result = await login.poll(key)
        if (result?.state === 'ok' && result.account) {
          try {
            await engine.onLoginVerified(result.account)
          } catch (error) {
            log('warn', `登录成功后恢复自动跟楼失败：${error?.message ?? error}`)
          }
        }
        return result
      },
    }
    const routes = createRoutes({
      getStatus,
      saveConfig,
      startRun: (mode) => engine.start(mode),
      resume: () => engine.resume(),
      login: loginForRoutes,
      getDiagnostics,
      judgeSample,
      getRecords,
      getWorkspaces,
      getSessionScope,
    })
    const install = (scope) => {
      const connection = scope.connection
      if (!connection?.fetch?.register) {
        diagnostics.push('DSH 连接服务缺少 fetch.register：设置页无法读取状态')
        return
      }
      scope.effect(() => {
        const disposers = routes.map((route) => connection.fetch.register(route))
        return () => {
          for (const dispose of disposers) {
            try {
              const result = dispose()
              if (result?.catch) result.catch(() => {})
            } catch {
              // 卸载时路由已移除或宿主已关闭，忽略即可。
            }
          }
        }
      }, '6657-repeat: /api/6657-repeat 路由')
    }
    if (typeof ctx.inject === 'function') ctx.inject(['connection'], install)
    else install(ctx)
  } catch (error) {
    log('warn', `HTTP 路由注册失败：${error?.message ?? error}`)
  }
}

/** 声明自带设置页：关掉 DSH 按 schema 自动生成的表单，避免两套编辑入口。 */
export function declareSettingsPage(ctx) {
  if (typeof ctx.inject !== 'function') return
  ctx.inject(['settings'], (child) => {
    if (typeof child.settings?.configure !== 'function') return
    child.effect(() => child.settings.configure({ auto: false }, ctx.fiber), '6657-repeat: 自带设置页')
  })
}

/**
 * 60 秒 tick：核实待确认回执 + 自动检查到期（#7/#8 共用同一节拍）。
 *
 * 两个通道各自单飞：maintain 不占 state.running，checkDue 自行判断启用/暂停/等待/到期。
 * 重启或休眠后由启动的那次 tick 补跑一次；错过多个周期也只跑一轮（isDue 只看是否到期）。
 */
export function startTickers(ctx, { engine, log, service }) {
  const tick = () => {
    const at = Date.now()
    try {
      // maintain 内部已把可预期异常收成 errors；这里只兜未预期拒绝，避免 unhandled rejection。
      void engine.maintain(at).catch((error) => {
        log('warn', `待确认核实失败：${error?.message ?? error}`)
      })
      const check = engine.checkDue(at)
      if (check.error) log('warn', `自动检查未启动：${check.error}`)
    } catch (error) {
      // 定时器回调抛错会变成 uncaught；调度失败只记录，等下一次 tick。
      log('warn', `定时检查失败：${error?.message ?? error}`)
    }
  }
  void tick()
  // 优先用混入 Context 的 ctx.interval（测试替身与旧宿主）；cordis 当前版本未 inject 时
  // 访问 ctx.interval 会抛错，所以再退回 timer 服务的 interval() 或原生 setInterval。
  const mixedInterval = (() => {
    try {
      return typeof ctx.interval === 'function' ? ctx.interval.bind(ctx) : null
    } catch {
      return null
    }
  })()
  const timer = service('timer')
  if (mixedInterval) {
    ctx.effect(() => {
      const dispose = mixedInterval(tick, 60_000)
      return () => dispose?.()
    }, '6657-repeat: 待确认核实与自动检查定时器')
  } else if (timer && typeof timer.interval === 'function') {
    // timer 服务把句柄注册在它自己的上下文；disposer 仍要挂到本插件的 effect 上。
    ctx.effect(() => {
      const dispose = timer.interval(tick, 60_000)
      return () => dispose?.()
    }, '6657-repeat: 待确认核实与自动检查定时器')
  } else {
    // 没有 timer 服务的极简组合：手动清理，并 unref 避免定时器拖住进程退出。
    ctx.effect(() => {
      const handle = setInterval(tick, 60_000)
      handle.unref?.()
      return () => clearInterval(handle)
    }, '6657-repeat: 待确认核实与自动检查定时器')
  }
}
