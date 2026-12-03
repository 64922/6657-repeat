// 单轮互斥、运行状态与结果落盘。
//
// 为什么独立成模块：runRound 只管「跑一轮」，但「谁能跑、正在跑什么、跑完写到哪」
// 是跨入口（设置页 /run、工具 repeat_run、首页开关 kick）共享的约束：
//   - 任何模式同一时刻只允许一轮（单飞）；
//   - auto 模式必须先启用；
//   - 自动轮按开始时间重排下次检查，只读试跑不影响自动计划；
//   - 账号失效/需人工验证时暂停，人工处理后可 resume。
//
// 归属边界（lead 2026-12-03 澄清）：successes / pending / attempted / lastSuccess
// 属于「自动发送」的持久记录，由 round 在 #6 的发送分支里写；#7 的 maintain 通过
// 注入的 maintainPending 核实迟到回执并写同一批记录。engine 只写 results 展示槽
// 与 auto 调度字段，避免两处重复记状态。

import { normalizeSettings } from './config.mjs'
import { prune, recordResult, toResultView } from './state.mjs'

const HOUR = 3600_000
// RoundError.kind → 暂停原因；未知错误（限流/网络）只记录，交给下一轮重试。
const PAUSE_KINDS = { auth: 'login-expired', verification: 'verification' }

const emptyExamined = () => ({ videos: 0, roots: 0, threads: 0, candidates: 0 })

export function createEngine({ getConfig, state, persist, makeDeps, runRound, maintainPending, now = Date.now }) {
  if (!state || typeof state !== 'object') throw new TypeError('createEngine 需要可变的 state 工作副本')

  let activeController = null
  // maintain 与「运行一轮」是两条独立通道：单飞互斥只防 60 秒定时器与启动调用重叠，
  // 不占 state.running，也不阻塞自动轮。
  let maintaining = false
  let maintainController = null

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
    } catch {
      // 状态文件写失败不能把宿主带走；下一轮写点还会重试。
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
    if (runMode === 'auto' && currentConfig().autoEnabled !== true) {
      return { started: false, error: '请先启用自动跟楼' }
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
    return final
  }

  function mergeResult(result, mode, startedAt) {
    const config = currentConfig()
    const finishedAt = Number.isFinite(Number(result.finishedAt)) ? Number(result.finishedAt) : Number(now())
    // 到期时间按“本次开始时间 + 当前间隔”重算：运行中改了间隔也即时生效（ARCH §2）。
    const nextDueAt = mode === 'auto' ? startedAt + config.intervalHours * HOUR : null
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
      state.auto.nextDueAt = nextDueAt
      state.auto.lastOutcome = merged.outcome ?? null
    }

    const pauseKind = merged.error && PAUSE_KINDS[merged.error.kind]
    if (pauseKind) {
      // 失败轮也要留下结果；暂停只影响下一轮是否还能自动开始。
      state.auto.paused = {
        kind: pauseKind,
        reason: String(merged.error.message ?? merged.reason ?? ''),
        at: Number.isFinite(Number(merged.error.at)) ? Number(merged.error.at) : finishedAt,
      }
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

  /** 人工验证完成/重新登录同一 UID 后清除暂停。不自动重排 nextDueAt，调度交给 #8。 */
  async function resume() {
    state.auto.paused = null
    await persistState()
    return { ok: true }
  }

  /** 首次开启开关时由路由调用，立即跑一次自动检查。 */
  function kick() {
    return start('auto')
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
            // 核实回执时登录失效同样要暂停自动跟楼；暂停原因与一轮内的映射保持一致。
            const pauseKind = PAUSE_KINDS[outcome.error.kind]
            if (pauseKind) {
              state.auto.paused = {
                kind: pauseKind,
                reason: String(outcome.error.message ?? ''),
                at,
              }
            }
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

  return { start, resume, kick, stop, status, maintain }
}
