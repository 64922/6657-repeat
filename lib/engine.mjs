// 单轮互斥、运行状态与结果落盘。
//
// 为什么独立成模块：runRound 只管「跑一轮」，但「谁能跑、正在跑什么、跑完写到哪」
// 是跨入口（设置页 /run、工具 repeat_run、定时 tick）共享的约束：
//   - 任何模式同一时刻只允许一轮（单飞）；
//   - auto 模式必须先启用，且不能在暂停中开始；
//   - 自动轮按开始时间重排下次检查，只读试跑不影响自动计划；
//   - 账号失效/需人工验证时暂停，人工处理后可 resume；
//   - 平台给出等待时长时只推迟下一轮（auto.notBefore），不算暂停。
//
// 到期计算与暂停映射放在 lib/scheduler.mjs（纯函数）：checkDue 与 /status 用的是
// 同一套规则，避免展示口径和启动口径各算一套。
//
// 归属边界（lead 2026-12-03 澄清）：successes / pending / attempted / lastSuccess
// 属于「自动发送」的持久记录，由 round 在 #6 的发送分支里写；#7 的 maintain 通过
// 注入的 maintainPending 核实迟到回执并写同一批记录。engine 只写 results 展示槽
// 与 auto 调度字段，避免两处重复记状态。

import { normalizeSettings } from './config.mjs'
import { isDue, nextDueAt as dueAfter, nextWakeAt, pauseFromResult } from './scheduler.mjs'
import { prune, recordResult, toResultView } from './state.mjs'

const emptyExamined = () => ({ videos: 0, roots: 0, threads: 0, candidates: 0 })

/** 平台等待的展示时间；与状态页/设置页用同一时区格式，便于用户对照。 */
const formatTime = (value) => {
  const date = new Date(Number(value))
  return Number.isFinite(date.getTime()) ? date.toLocaleString('zh-CN', { hour12: false }) : String(value)
}

export function createEngine({ getConfig, state, persist, makeDeps, runRound, maintainPending, appendRecord, now = Date.now, log } = {}) {
  if (!state || typeof state !== 'object') throw new TypeError('createEngine 需要可变的 state 工作副本')

  let activeController = null
  // maintain 与「运行一轮」是两条独立通道：单飞互斥只防 60 秒定时器与启动调用重叠，
  // 不占 state.running，也不阻塞自动轮。
  let maintaining = false
  let maintainController = null

  // 时间戳兜底到当前时钟：调用方漏传/传坏时不能把调度算成 NaN。
  const stamp = (value) => {
    const number = Number(value)
    return value == null || value === '' || !Number.isFinite(number) ? Number(now()) : number
  }

  const currentConfig = () => {
    try {
      return normalizeSettings(getConfig?.())
    } catch {
      return normalizeSettings({})
    }
  }

  // 落盘快照不带 running：运行状态属于进程内事实，重启后必须从 state.json 的
  // 历史记录重新判断，不能把上次的“正在运行”当成真的还在跑。
  const snapshot = () => {
    const copy = { ...state }
    delete copy.running
    return copy
  }

  const persistState = async () => {
    try {
      await persist?.(snapshot())
    } catch (error) {
      // 状态文件写失败不能把宿主带走；但必须留下诊断，否则额度/待确认记录会无声丢失。
      log?.('warn', `状态落盘失败：${error?.message ?? error}`)
    }
  }

  function status() {
    if (!state.running) return null
    const { mode, startedAt, maySend, progress } = state.running
    return { mode, startedAt, maySend, progress: progress ? { ...progress } : null }
  }

  function start(mode = 'readonly', { wait = false } = {}) {
    const runMode = mode === 'auto' ? 'auto' : mode === 'readonly' ? 'readonly' : null
    if (!runMode) return { started: false, error: 'mode 必须是 readonly 或 auto' }
    if (runMode === 'auto') {
      if (currentConfig().autoEnabled !== true) {
        return { started: false, error: '请先启用自动跟楼' }
      }
      // 暂停（登录过期/错号/待人工验证）必须先处理：自动轮不能一边暂停一边被按钮绕过。
      if (state.auto?.paused) {
        const reason = state.auto.paused.reason || state.auto.paused.kind || '自动跟楼已暂停'
        return { started: false, paused: state.auto.paused, error: `自动跟楼已暂停：${reason}` }
      }
      // 平台要求等待时人工点「立即检查」也不能绕过（与 checkDue 的 isDue 同一条件）；
      // 只读试跑只读不发送，不受影响。
      const waitUntil = Number(state.auto?.notBefore)
      if (Number.isFinite(waitUntil) && waitUntil > Number(now())) {
        return { started: false, error: `平台要求等待至 ${formatTime(waitUntil)}` }
      }
    }
    if (state.running) {
      return { started: false, running: status(), error: '已有一轮正在运行，请等它结束' }
    }

    const startedAt = Number(now())
    const controller = new AbortController()
    activeController = controller
    state.running = { mode: runMode, startedAt, progress: null, maySend: runMode === 'auto' }

    const execution = execute({ mode: runMode, startedAt, signal: controller.signal })
    if (wait) return execution
    // 后台轮次：execute 已把可预期异常收成结果，这里再兜一次未预期异常，避免 unhandled rejection。
    void execution.catch(() => {})
    return { started: true, mode: runMode }
  }

  async function execute({ mode, startedAt, signal }) {
    let result = null
    let aborted = false
    try {
      const deps = await makeDeps({ mode, signal })
      signal.throwIfAborted?.()
      const raw = await runRound({
        mode,
        now: startedAt,
        getConfig: currentConfig,
        state,
        persist: persistState,
        verifyAccount: deps?.verifyAccount,
        source: deps?.source,
        judge: deps?.judge,
        send: deps?.send,
        onProgress: (progress) => {
          // 只更新仍属于本轮的快照；停止后迟到的进度不能复活 running。
          if (state.running) state.running.progress = progress
        },
        signal,
      })
      if (!raw || typeof raw !== 'object') {
        const error = new Error('runRound 未返回结果对象')
        error.code = 'ENGINE_NO_RESULT'
        throw error
      }
      result = raw
    } catch (error) {
      if (signal.aborted || error?.name === 'AbortError') aborted = true
      else result = failureResult({ mode, startedAt, error })
    } finally {
      state.running = null
      activeController = null
    }

    const final = aborted
      ? {
          mode,
          aborted: true,
          outcome: 'error',
          startedAt,
          finishedAt: Number(now()),
          examined: emptyExamined(),
          chosen: null,
          modelSkipped: [],
          reason: '本轮已取消',
          error: { kind: 'unknown', code: 'ABORTED', message: '本轮已取消', at: startedAt },
          send: null,
          nextDueAt: null,
        }
      : mergeResult(result, mode, startedAt)

    await persistState()
    // 跟楼记录（#20）是只读历史：独立文件、放在状态落盘之后追加。记录失败只留 warn，
    // 绝不回滚或改变本轮结果——用户已经看到的发送回执不能因为历史文件写不进去而消失。
    if (typeof appendRecord === 'function') {
      try {
        await appendRecord(final)
      } catch (error) {
        log?.('warn', `跟楼记录追加失败：${error?.message ?? error}`)
      }
    }
    return final
  }

  function mergeResult(result, mode, startedAt) {
    const config = currentConfig()
    const finishedAt = Number.isFinite(Number(result.finishedAt)) ? Number(result.finishedAt) : Number(now())
    // 到期时间按“本次开始时间 + 当前间隔”重算：运行中改了间隔也即时生效（ARCH §2）。
    const nextDueAt = mode === 'auto' ? dueAfter({ lastCheckStartedAt: startedAt, intervalHours: config.intervalHours }) : null
    const merged = {
      ...result,
      mode,
      startedAt: Number.isFinite(Number(result.startedAt)) ? Number(result.startedAt) : startedAt,
      finishedAt,
      nextDueAt,
    }

    // 只读轮只写 lastTrial；自动轮只写 lastAuto。两者都不碰 lastSuccess。
    recordResult(state, mode, toResultView(merged))
    if (mode === 'auto') {
      state.auto.lastCheckStartedAt = startedAt
      // 用户在轮次进行中关闭自动跟楼时，收尾不能把计划时间写回来（契约 §3：关闭清 nextDueAt）。
      state.auto.nextDueAt = config.autoEnabled === true ? nextDueAt : null
      state.auto.lastOutcome = merged.outcome ?? null
    }

    // 登录失效/账号不一致/需人工验证 → 暂停；失败轮也要留下结果，暂停只挡下一轮。
    const paused = pauseFromResult(merged, finishedAt)
    if (paused) state.auto.paused = paused

    // 平台给出等待时长（RoundError.retryAfterMs）时不暂停，只把下一轮推迟到等待结束。
    // 仅自动轮生效：手动试跑不能推迟自动计划（规格 #1）。
    const retryAfterMs = Number(merged.error?.retryAfterMs)
    if (mode === 'auto' && merged.error?.kind === 'rate-limit' && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
      state.auto.notBefore = finishedAt + retryAfterMs
    }
    return merged
  }

  function failureResult({ mode, startedAt, error }) {
    const at = Number(now())
    const message = String(error?.message ?? error ?? '本轮失败')
    return {
      mode,
      startedAt,
      finishedAt: at,
      outcome: 'error',
      examined: emptyExamined(),
      chosen: null,
      modelSkipped: [],
      reason: message,
      error: { kind: 'unknown', code: error?.code ?? 'ENGINE_FAILURE', message, at },
      send: null,
      nextDueAt: null,
    }
  }

  /**
   * 配置保存后的调度同步：只维护 auto.enabledAt / nextDueAt，**不启动任何一轮**。
   * 关闭 → 开启：写 enabledAt = now、nextDueAt = enabledAt + 间隔（契约 §3：停用很久后
   * 再开启不能拿旧的 lastCheckStartedAt 当基准，否则计划落在过去、下一个 tick 就开跑）；
   * 改间隔：在同一个启用周期内按「上次检查 ?? 开启时间」重算；关闭清 nextDueAt 保留 enabledAt。
   * 返回 changed=false 表示与调度无关的配置变化，此时不写盘。
   */
  async function syncConfig({ before, after, now: at } = {}) {
    const previous = normalizeSettings(before)
    const next = normalizeSettings(after)
    const toggled = previous.autoEnabled !== (next.autoEnabled === true)
    const intervalChanged = previous.intervalHours !== next.intervalHours
    if (!toggled && !intervalChanged) {
      return {
        ok: true,
        changed: false,
        enabledAt: state.auto.enabledAt ?? null,
        nextDueAt: state.auto.nextDueAt ?? null,
      }
    }

    if (next.autoEnabled !== true) {
      // 关闭：保留 enabledAt（开启时间属于历史事实），只清空计划。
      state.auto.nextDueAt = null
    } else if (toggled) {
      state.auto.enabledAt = stamp(at)
      state.auto.nextDueAt = dueAfter({
        enabledAt: state.auto.enabledAt,
        intervalHours: next.intervalHours,
      })
    } else {
      state.auto.nextDueAt = dueAfter({
        lastCheckStartedAt: state.auto.lastCheckStartedAt,
        enabledAt: state.auto.enabledAt,
        intervalHours: next.intervalHours,
      })
    }
    await persistState()
    return {
      ok: true,
      changed: true,
      enabledAt: state.auto.enabledAt ?? null,
      nextDueAt: state.auto.nextDueAt ?? null,
    }
  }

  /**
   * 人工验证完成/点击「已处理，恢复」后清除暂停。
   * 只清 paused，保留平台等待 notBefore（等待是平台要求，人工点击不能缩短它）。
   */
  async function resume() {
    state.auto.paused = null
    await persistState()
    return { ok: true }
  }

  /**
   * 登录轮询成功后的恢复：同 UID 解除登录相关暂停（登录过期/错号/缺少凭据服务）并清掉
   * 平台等待，回到原节奏；不同 UID 说明扫的是别的号，保持 wrong-account 暂停（凭证由 login 层拒绝保存）。
   * credentials 暂停的成因是当前 profile 缺凭据服务；换到带服务的 profile 后重新扫码成功，
   * 说明保存链路已恢复，必须自动解除，否则页面会一直停在「缺少凭据服务」。
   * 平台要求的人工验证不能靠重新扫码绕过，仍由 /resume 手动恢复。
   */
  async function onLoginVerified(account = {}) {
    const at = Number(now())
    const boundUid = state.login?.boundUid == null ? '' : String(state.login.boundUid)
    if (String(account?.uid ?? '') !== boundUid) {
      state.auto.paused = { kind: 'wrong-account', reason: '扫码账号与绑定账号不一致', at }
      await persistState()
      return { resumed: false, paused: { ...state.auto.paused } }
    }
    const kind = state.auto?.paused?.kind ?? null
    const resumed = kind === null || kind === 'login-expired' || kind === 'wrong-account' || kind === 'credentials'
    if (resumed) {
      state.auto.paused = null
      state.auto.notBefore = null
    }
    await persistState()
    return resumed ? { resumed: true } : { resumed: false, paused: { ...state.auto.paused } }
  }

  /**
   * 定时 tick 的调度入口：到期就启动一轮 auto（不等待），否则给出原因/下次时间。
   * 永远不抛：调用方是 60 秒定时器与启动补跑；保存配置改走 syncConfig，不在这里触发。
   */
  function checkDue(nowValue) {
    const at = stamp(nowValue)
    if (state.running) return { started: false, running: status() }
    const config = currentConfig()
    if (config.autoEnabled !== true) return { started: false, reason: '未启用' }
    if (state.auto?.paused) return { started: false, paused: state.auto.paused }
    if (!isDue({ state, config, now: at })) {
      return { started: false, nextDueAt: nextWakeAt({ state, config }) }
    }
    const started = start('auto')
    if (!started.started) return { started: false, error: started.error ?? '未能启动自动检查' }
    return { started: true, mode: 'auto' }
  }

  /**
   * 维护通道（#7）：核实待确认回执 → 清理过期 pending → 落盘。
   *
   * 顺序不可交换：prune 会把过期 pending 记成 released，但「过期」不等于「没发出去」，
   * 线程里可能已有回复；必须先让 resolvePending 核实完再清。单飞只防 60 秒定时器与
   * 启动调用重叠，不占 state.running；不启动自动轮，也不写 auto 的调度字段（#8 负责）。
   * 返回 { confirmed, released, errors } 摘要（skipped 表示本轮没有可核实的账号）。
   */
  async function maintain(nowValue) {
    const at = Number.isFinite(Number(nowValue)) ? Number(nowValue) : Number(now())
    const summary = { confirmed: [], released: [], errors: [] }
    if (maintaining) return { ...summary, skipped: true }

    maintaining = true
    const controller = new AbortController()
    maintainController = controller
    let aborted = false
    try {
      if (typeof maintainPending === 'function') {
        let outcome
        try {
          outcome = await maintainPending({ state, now: at, persist: persistState, signal: controller.signal })
        } catch (error) {
          // 卸载/取消是控制流，不写暂停也不算读取错误；下一次维护重新开始。
          if (error?.name === 'AbortError') {
            aborted = true
          } else {
            summary.errors.push({
              kind: 'unknown',
              code: error?.code ?? 'MAINTAIN_FAILED',
              message: String(error?.message ?? error),
              at,
            })
          }
        }
        if (outcome && !aborted) {
          if (Array.isArray(outcome.confirmed)) summary.confirmed.push(...outcome.confirmed)
          if (Array.isArray(outcome.released)) summary.released.push(...outcome.released)
          if (Array.isArray(outcome.errors)) summary.errors.push(...outcome.errors)
          if (outcome.skipped) summary.skipped = true
          if (outcome.error) {
            summary.error = outcome.error
            // 核实回执时登录失效同样要暂停自动跟楼；与一轮内的映射保持一致。
            const paused = pauseFromResult({ error: outcome.error }, at)
            if (paused) state.auto.paused = paused
          }
        }
      }
      if (!aborted) {
        // 即使没有绑定账号、无法核实，也要清理已过期的 pending：额度该释放，
        // 该楼靠 attempted(released) 继续排除。
        prune(state, at)
        await persistState()
      }
      return summary
    } finally {
      maintaining = false
      if (maintainController === controller) maintainController = null
    }
  }

  function stop() {
    activeController?.abort()
    maintainController?.abort()
  }

  return { start, resume, syncConfig, checkDue, onLoginVerified, stop, status, maintain }
}
