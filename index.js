// 插件装配层：只负责把配置、家目录、状态、登录、engine、路由、工具接起来。
//
// 为什么所有业务都下沉到 lib/*：这里任何一处抛错都会让插件不激活；
// apply 里只做「读 -> 建 -> 注册」，并把可选服务（connection/settings/credentials）
// 用 ctx.inject 或 ctx.get 软获取，缺了也照常加载（设置页降级、工具仍可用）。
// 工具定义在 lib/tools.mjs、宿主接线（路由/设置页/定时器）在 lib/wiring.mjs，
// 这里只保留装配顺序与依赖注入，避免单文件超过 500 行。

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import Schema from '@deepseek-ai/schemastery'
import { DEFAULTS, normalizeSettings } from './lib/config.mjs'
import { createDiagnostics } from './lib/diagnostics.mjs'
import { createEngine } from './lib/engine.mjs'
import { pluginHome, readJson, writeJsonAtomic } from './lib/home.mjs'
import { createJudgeForModel, SAMPLE_JUDGE } from './lib/judge.mjs'
import { createLogin } from './lib/login.mjs'
import { resolveModel } from './lib/model.mjs'
import { createBiliClient } from './lib/net.mjs'
import { resolvePending } from './lib/pending.mjs'
import { appendRoundRecord, confirmRecordRound, readRecords, recordsFile, recordsSummary, sessionScope } from './lib/records.mjs'
import { runRound } from './lib/round.mjs'
import { createSend } from './lib/send.mjs'
import { createBiliSource } from './lib/source.mjs'
import { emptyState, normalizeState } from './lib/state.mjs'
import { createStatus } from './lib/status.mjs'
import { registerTools } from './lib/tools.mjs'
import { createSettingsService, declareSettingsPage, startTickers, wireRoutes } from './lib/wiring.mjs'

export const name = 'dsh-6657-repeat'
export const inject = ['tools']

const packageJson = (() => {
  try {
    return JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'))
  } catch {
    return { version: '0.0.0' }
  }
})()
const VERSION = String(packageJson.version ?? '0.0.0')

const positiveSetting = (value, label) => Schema.natural().min(1).default(value)
  .description(label).extra('volatile', true)

/**
 * 每个字段都 `.extra('volatile', true)`：DSH 的 settings.update() 只认 volatile 字段，
 * 改完不重启插件；设置页是这个 Config 的唯一编辑入口（configure auto:false 关掉原生表单）。
 * 不写 `.max()`：schema 校验失败会让整条插件不激活，范围由 lib/config.mjs 的 validatePatch 保证。
 * 默认值统一取自 lib/config.mjs 的 DEFAULTS，避免 schema 与 normalizeSettings 两处漂移。
 */
export const Config = Schema.object({
  autoEnabled: Schema.boolean().default(DEFAULTS.autoEnabled).description('启用自动跟楼').extra('volatile', true),
  intervalHours: positiveSetting(DEFAULTS.intervalHours, '自动检查间隔（小时）'),
  dailyLimit: positiveSetting(DEFAULTS.dailyLimit, '滚动 24 小时内最多成功跟楼数'),
  lookbackHours: positiveSetting(DEFAULTS.lookbackHours, '楼尾回看窗口（小时）'),
  dshHome: Schema.string().default(DEFAULTS.dshHome).description('DSH 数据目录（空 = 自动检测；非空必须是绝对路径）')
    .extra('volatile', true),
  // 公开版新增字段（契约 §2）。schema 只声明默认值与类型，范围由 lib/config.mjs 保证：
  // 这里写 .max() 之类会让旧版本手改的 YAML 直接拒绝激活整个插件。
  roundLimit: Schema.natural().min(1).default(DEFAULTS.roundLimit).description('每轮最多跟楼栋数（1-3）')
    .extra('volatile', true),
  rootsTarget: Schema.natural().min(1).default(DEFAULTS.rootsTarget).description('每视频热门主楼读取目标（10/20/40）')
    .extra('volatile', true),
  judgeModelMode: Schema.string().default(DEFAULTS.judgeModelMode).description('判读模型：follow 跟随 DSH，fixed 固定')
    .extra('volatile', true),
  judgeProvider: Schema.string().default(DEFAULTS.judgeProvider).description('固定判读模型的提供方').extra('volatile', true),
  judgeModel: Schema.string().default(DEFAULTS.judgeModel).description('固定判读模型的模型 id').extra('volatile', true),
  recordsWorkspace: Schema.string().default(DEFAULTS.recordsWorkspace).description('展示跟楼记录的工作区绝对路径（空 = 不注册视图）')
    .extra('volatile', true),
}).description('自动跟楼规则：默认每轮最多跟 1 栋。')

export function apply(ctx, config = Config({})) {
  const log = (level, message) => {
    try {
      ctx.logger?.[level]?.(`[6657-repeat] ${message}`)
    } catch {
      // 日志是诊断附属品，不能反向影响插件。
    }
  }

  // 保存成功后用一层本地覆盖立即回读新值：真实宿主里 volatile 引用会同步更新，
  // 这里只是让「刚保存完马上 GET /status」在引用未刷新时也看到同一个答案。
  let overlay = null
  const getConfig = () => {
    const base = normalizeSettings(config)
    return overlay ? { ...base, ...overlay } : base
  }
  const setConfigOverlay = (patch) => {
    overlay = { ...(overlay ?? {}), ...patch }
  }

  const home = pluginHome(ctx, getConfig)
  const stateFile = join(home.dir, 'state.json')
  const state = normalizeState(readJson(stateFile, emptyState()))
  const diagnostics = []

  const persist = async (snapshot) => {
    const value = snapshot && typeof snapshot === 'object' ? snapshot : state
    const copy = { ...value }
    // running 是进程内事实，不落盘；重启后由历史记录重新判断。
    delete copy.running
    writeJsonAtomic(stateFile, copy)
  }

  const login = createLogin({ ctx, dir: home.dir, state, persist })

  // 旧版明文凭证文件已停用（ADR 0005）：只在启动时上报一条可操作的诊断，不读取也不删除。
  if (login.legacyFilePresent()) {
    const line = '检测到旧版明文凭据文件，已停用，请删除后重新扫码'
    diagnostics.push(line)
    log('warn', line)
  }

  /**
   * #7 待确认回执核实：由 engine.maintain 每 60 秒调用。没有绑定 UID 时无法判断
   * 账号是否已参与，直接跳过（不读凭证、不联网）；其余情况只读楼尾，不发送。
   * client 的时钟用本次维护时间，和 resolvePending 的 24 小时到期判断保持同一时刻。
   */
  const WARN_PENDING_EVENTS = new Set(['pending-error', 'pending-auth', 'pending-record-error'])
  const maintainPending = async ({ state: current, now: at, persist: save, signal } = {}) => {
    const target = current ?? state
    const uid = target.login?.boundUid ? String(target.login.boundUid) : ''
    if (!uid) return { skipped: true, confirmed: [], released: [], errors: [] }
    const cookie = await login.cookieHeader()
    const client = createBiliClient({ getCookie: () => cookie, now: () => at })
    return resolvePending({
      client,
      uid,
      state: target,
      now: at,
      persist: save,
      signal,
      // 核实成功要把 records.json 里该栋候选从 pending 改成 sent（#20）；#7 的 maintain 不感知。
      confirmRecord: (entry) => confirmRecordRound({ dir: home.dir, ...entry }),
      // 只记录事件、楼键与错误码；text/link/cookie 都不进日志。
      log: (event) => {
        const level = WARN_PENDING_EVENTS.has(event.event) ? 'warn' : 'info'
        log(level, `待确认核实 ${event.event} ${event.bvid ?? ''}:${event.rootId ?? ''}${event.code != null ? ` code=${event.code}` : ''}`)
      },
    })
  }

  /** cordis 里 `ctx.<service>` 未声明 inject 会抛错；可选服务统一走 ctx.get()，测试替身才允许读属性。 */
  const service = (name) => {
    try {
      return ctx.get?.(name) ?? ctx[name]
    } catch {
      return undefined
    }
  }

  // ---- 跟楼记录（#20，契约 §9）----
  // 历史落独立文件；engine 只追加、status 只读摘要、路由按需读明细，三者共用同一个 path。
  const recordsPath = recordsFile(home.dir)

  /**
   * 宿主工作区注册表。取不到/服务缺失时给空数组：设置页允许留空，客户端也不会据此
   * 注册「跟楼记录」标签（宁可不显示，也别在别的会话上乱显示）。
   */
  const hostWorkspaces = () => {
    try {
      const list = service('workspaceRegistry')?.list?.()
      return Array.isArray(list) ? list : []
    } catch {
      return []
    }
  }
  /** /workspaces 只暴露 path/name；sessionIds 是宿主内部事实，不进页面响应。 */
  const listWorkspaces = () => hostWorkspaces().map((workspace) => ({
    path: String(workspace?.path ?? ''),
    name: String(workspace?.name ?? workspace?.title ?? ''),
  }))
  const readRecordRounds = (limit) => readRecords(recordsPath, { limit })
  const sessionScopeOf = (session) => sessionScope({
    scope: getConfig().recordsWorkspace,
    session,
    workspaces: hostWorkspaces(),
  })

  /**
   * 判读依赖的唯一装配点（#13）：真实轮次与样例试判都从这里拿 model + judge，
   * 保证「页面显示的组合」「样例试判」「真实轮次」用的是同一份解析结果。
   * 固定模型解析不到时 createJudgeForModel 立刻抛 MODEL_UNAVAILABLE（不读 B 站、不回退）；
   * 跟随模式缺模型服务时返回调用即抛错的判读函数，让账号核验等前置步骤先报错。
   */
  const judgeFor = async () => {
    const model = await resolveModel(ctx, getConfig())
    const llm = service('llm')
    const stream = typeof llm?.stream === 'function' ? llm.stream.bind(llm) : null
    return { model, judge: createJudgeForModel({ model, stream }) }
  }

  const makeDeps = async ({ signal } = {}) => {
    // 先解析判读模型：固定模型不可用时立刻结束本轮，不为一次注定失败的判读去读 B 站。
    const { judge } = await judgeFor()
    // 每轮开始时取一次 cookie；轮内不会被设置页改写（设置不碰凭证）。
    const cookie = await login.cookieHeader()
    const client = createBiliClient({ getCookie: () => cookie })
    const source = createBiliSource({ client })
    const verifyAccount = async () => {
      const result = await login.verify({ signal })
      // 凭证里的账号和绑定账号不一致时不能继续：否则「已参与」判断会看错号。
      if (result.ok && result.match === false) {
        return {
          ok: false,
          error: {
            kind: 'auth',
            code: 'ACCOUNT_MISMATCH',
            message: '登录账号与绑定账号不一致，请重新扫码登录专用账号',
            at: Date.now(),
          },
        }
      }
      return result
    }
    // 发送层：csrf 每次发送前从凭证读取（未登录返回空串，send 会拒绝并回 failed）；
    // 时间用真实时钟，round 只在自己的固定时钟上计算。线上端点/参数已按 bilibili-api
    // 源码实现（WBI/dm 参数在 query、业务字段在 form），但真实发送未实测，验收标记为待验。
    const send = createSend({ client, getCsrf: () => login.csrf(), now: () => Date.now() })
    return { source, judge, send, verifyAccount }
  }

  const engine = createEngine({
    getConfig,
    state,
    persist,
    makeDeps,
    runRound,
    maintainPending,
    // 记录追加失败由 engine 记 warn（不影响本轮结果），这里不重复兜错。
    appendRecord: (result) => appendRoundRecord(recordsPath, result),
    log,
  })

  const settingsService = createSettingsService(ctx, {
    name,
    getConfig,
    setConfigOverlay,
    engine,
    log,
  })

  const diagnosticsService = createDiagnostics({
    ctx,
    version: VERSION,
    home,
    state,
    env: process.env,
  })

  const status = createStatus({
    ctx,
    getConfig,
    home,
    login,
    engine,
    state,
    version: VERSION,
    settingsInfo: settingsService.settingsInfo,
    errors: diagnostics,
    diagnostics: diagnosticsService,
    recordsInfo: () => recordsSummary(recordsPath),
    now: () => Date.now(),
  })

  /** /diagnostics 与 /status 共用同一份报告口径；模型/设置/凭据都现取一次。 */
  async function getDiagnostics() {
    return diagnosticsService.report({
      settings: await settingsService.settingsInfo(),
      // 与 status / 真实轮次同一入口：固定模式也要按配置解析，不能退回跟随组合（#13）。
      model: await resolveModel(ctx, getConfig()),
      account: login.status(),
      credentials: await login.credentialsInfo(),
      state,
    })
  }

  /**
   * 样例试判（#13）：只调用判读、不读 B 站、不发送、不写 state。
   * 用内置样例固定输入，这样设置页点一次就能验证「当前模型选择现在能不能判读」；
   * 失败（模型不可用 / 判读抛错）由路由统一折成 {ok:false,error}。
   */
  async function judgeSample() {
    const { model, judge } = await judgeFor()
    const decision = await judge({
      title: SAMPLE_JUDGE.title,
      root: SAMPLE_JUDGE.root,
      replies: SAMPLE_JUDGE.replies,
      threeAuthors: SAMPLE_JUDGE.threeAuthors,
    })
    return {
      ok: true,
      sample: {
        title: SAMPLE_JUDGE.title,
        root: SAMPLE_JUDGE.root,
        recent: [...SAMPLE_JUDGE.recent],
      },
      decision: {
        follow: decision.follow === true,
        commonReaction: decision.commonReaction === true,
        reason: decision.reason,
        evidence: decision.evidence,
      },
      // 只给组合与来源；凭证、token 一律不出现在响应里。
      model: { provider: model.provider, model: model.model, source: model.source },
    }
  }

  registerTools(ctx, { state, getConfig, engine })

  const deps = {
    log,
    diagnostics,
    login,
    engine,
    getStatus: status,
    saveConfig: settingsService.saveConfig,
    getDiagnostics,
    judgeSample,
    getRecords: readRecordRounds,
    getWorkspaces: listWorkspaces,
    getSessionScope: sessionScopeOf,
  }
  wireRoutes(ctx, deps)
  declareSettingsPage(ctx)

  // ---- 卸载：中止进行中的一轮/核实，避免退出后还在读网络/写状态 ----
  ctx.effect(() => () => {
    engine.stop()
  }, '6657-repeat: 卸载中止运行中的一轮与待确认核实')

  startTickers(ctx, { engine, log, service })

  log('info', `v${VERSION} 已加载；状态目录 ${home.dir}（${home.source === 'override' ? '设置覆盖' : '自动检测'}）`)
}
