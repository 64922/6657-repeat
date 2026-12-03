import { findCandidate } from './candidate.mjs'

const HOUR = 3600_000
const QUOTA_WINDOW_HOURS = 24
const MODEL_SKIP_LIMIT = 3
// 与现有 repeat_review_sample 的样本预览保持一致：给模型的近期回复取最后 5 条，
// 既覆盖候选规则需要的楼尾，也不把整栋长楼塞进提示词。
const JUDGE_REPLY_LIMIT = 5

function numberSetting(value, fallback) {
  const resolved = Number(value?.get?.() ?? value)
  return Number.isFinite(resolved) ? resolved : fallback
}

function linkOf(bvid, rootId) {
  return `https://www.bilibili.com/video/${bvid}#reply${rootId}`
}

/**
 * ARCH §4 的排除语义。`lib/state.mjs` 由 #2 提供；本票先按同一签名放在这里，
 * 等状态模块合入后直接替换为那里的 isExcluded，round 的调用点不变。
 */
function isExcluded(state, { bvid, rootId }) {
  const sameCell = (cell) => String(cell?.bvid) === String(bvid) && String(cell?.rootId) === String(rootId)
  return [...(state?.attempted ?? []), ...(state?.pending ?? [])].some(sameCell)
}

/** 滚动 24 小时额度：成功的跟楼与尚未确认的尝试都占名额。 */
function quotaOf(state, dailyLimit, now) {
  const since = now - QUOTA_WINDOW_HOURS * HOUR
  const used = (state?.successes ?? []).filter((item) => Number(item?.at) > since).length
  const pending = (state?.pending ?? []).filter((item) => Number(item?.attemptedAt) > since).length
  return { used, pending, remaining: Math.max(0, dailyLimit - used - pending) }
}

/** source/verifyAccount 意外抛错时的统一错误码；普通异常不能变成 1970 式静默跳过。 */
function sourceError(error, now) {
  return { kind: 'unknown', code: 'SOURCE_ERROR', message: error?.message ?? String(error), at: now }
}

/** 只兜底抛出的异常；source 正常返回的 error 必须原样透传，便于页面显示原始 code/at。 */
function asRoundError(error, now) {
  if (error && typeof error === 'object' && typeof error.kind === 'string' && Number.isFinite(error.at)) return error
  return {
    kind: 'unknown',
    code: error?.code ?? error?.name ?? 'unknown',
    message: error?.message ?? String(error),
    // 模型判读等下层可能已带自己的发生时间；没有时才用本轮 now 补齐。
    at: Number.isFinite(error?.at) ? error.at : now,
  }
}

/**
 * 运行一轮：发现视频 → 读热门主楼 → 读楼尾 → 候选规则 → 模型判读 → 选楼 → 结果。
 *
 * 本票只接线只读试跑：不发送、不写 state、不调用 persist。发送分支与发送前复核属于 #6，
 * 因此 mode: 'auto' 会明确返回 error，而不是把只读结果伪装成自动检查结果。
 * send/persist 参数按 ARCH §3.1 保留在签名里，由 #6 的发送分支使用；只读路径绝不调用。
 */
export async function runRound({
  mode,
  now,
  getConfig,
  state,
  persist,
  verifyAccount,
  source,
  judge,
  send,
  onProgress,
  signal,
} = {}) {
  const runMode = mode === 'auto' ? 'auto' : 'readonly'
  const examined = { videos: 0, roots: 0, threads: 0, candidates: 0 }
  const modelSkipped = []
  let videosTotal = 0

  const report = (phase, message) => onProgress?.({
    phase,
    videos: examined.videos,
    videosTotal,
    roots: examined.roots,
    threads: examined.threads,
    candidates: examined.candidates,
    message,
  })

  // finishedAt 也用调用方给的 now：round 不读墙上时钟，测试才能固定时钟验收。
  const finish = (outcome, reason, extra = {}) => ({
    mode: runMode,
    startedAt: now,
    finishedAt: now,
    outcome,
    examined: { ...examined },
    chosen: extra.chosen ?? null,
    modelSkipped: modelSkipped
      .slice()
      .sort((a, b) => b.lastAt - a.lastAt)
      .slice(0, MODEL_SKIP_LIMIT)
      .map(({ bvid, rootId, link, text, reason: skipReason }) => ({ bvid, rootId, link, text, reason: skipReason })),
    reason,
    error: extra.error ?? null,
    send: null,
    nextDueAt: null,
  })

  // #6 接线前不假装自动模式已检查：宁可让 engine 收到明确错误，也不产生“已选却未发”的假结果。
  if (runMode === 'auto') {
    return finish('error', '自动发送分支尚未实现（#6）', {
      error: { kind: 'unknown', code: 'auto-not-implemented', message: '自动模式发送分支待 #6 接线', at: now },
    })
  }

  // 先核验专用账号：账号不可用时不要浪费评论读取请求，也避免用错 UID 做“已参与”判断。
  signal?.throwIfAborted?.()
  const config = getConfig?.() ?? {}
  const lookbackHours = numberSetting(config.lookbackHours, 72)
  const dailyLimit = numberSetting(config.dailyLimit, 3)

  let account
  try {
    account = await verifyAccount()
  } catch (error) {
    // 只有本轮 signal 真的中止才让取消穿透；普通异常（含实现层误抛的 AbortError）都要落成结果错误。
    if (signal?.aborted) throw error
    return finish('error', '账号核验失败', { error: sourceError(error, now) })
  }
  if (!account?.ok || account.uid == null || String(account.uid) === '') {
    const accountError = account?.error ?? {
      kind: 'unknown',
      code: 'account-unverified',
      message: '账号核验失败：未返回 UID',
      at: now,
    }
    return finish('error', accountError.message ?? '账号核验失败', { error: accountError })
  }
  const accountId = String(account.uid)

  // source 方法约定返回 {error}，但实现层抛异常时也要折成结果错误，不能让异常穿透到 engine。
  // 只有 signal 真的中止才允许取消穿透；其余异常统一规整为 SOURCE_ERROR，避免普通
  // TypeError/AbortError 被误当成“用户取消”，也避免把原始 code 丢了却没有任何可诊断信息。
  const runSource = async (call, normalize = (error) => sourceError(error, now)) => {
    signal?.throwIfAborted?.()
    try {
      return { value: await call() }
    } catch (error) {
      if (signal?.aborted) throw error
      return { error: normalize(error) }
    }
  }

  report('discover', '发现本轮视频')
  const discovered = await runSource(() => source.discover({ signal }))
  const discoverError = discovered.error ?? discovered.value?.error
  if (discoverError) return finish('error', discoverError.message ?? '发现视频失败', { error: discoverError })
  const videos = Array.isArray(discovered.value?.videos) ? discovered.value.videos : []
  videosTotal = videos.length
  report('discover', `发现 ${videos.length} 个视频`)

  const eligible = []
  const seenRoots = new Set()

  for (const video of videos) {
    signal?.throwIfAborted?.()
    report('roots', `读取 ${video?.bvid ?? ''} 的热门主楼`)
    const hot = await runSource(() => source.hotRoots(video, { signal }))
    const hotError = hot.error ?? hot.value?.error
    if (hotError) return finish('error', hotError.message ?? '读取热门主楼失败', { error: hotError })
    examined.videos += 1
    const roots = Array.isArray(hot.value?.roots) ? hot.value.roots : []
    report('roots', `${video?.bvid ?? ''} 读到 ${roots.length} 栋主楼`)

    for (const root of roots) {
      signal?.throwIfAborted?.()
      const rootId = String(root?.id ?? '')
      // rpid 全局唯一：同一栋楼被多个视频的热评列表带出时，本轮只读一次、只判一次。
      if (!rootId || seenRoots.has(rootId)) continue
      seenRoots.add(rootId)
      // 主评论已从热评列表读到，计入实查范围；即使随后因历史记录跳过，覆盖数也要如实反映。
      examined.roots += 1
      // 已发过或待确认的楼在读楼尾前就排除，避免重复读、重复判，也避免同一栋被接第二次。
      if (isExcluded(state, { bvid: video?.bvid, rootId })) continue
      report('threads', `读取主评论 ${rootId} 的楼尾`)

      const threadResult = await runSource(() => source.thread(video, root, { signal }))
      const threadError = threadResult.error ?? threadResult.value?.error
      if (threadError) return finish('error', threadError.message ?? '读取楼尾失败', { error: threadError })
      examined.threads += 1

      const entries = Array.isArray(threadResult.value?.entries) ? threadResult.value.entries : []
      const candidate = findCandidate({
        entries,
        // 只有明确 complete === true 才当完整楼尾；缺字段按“预览不足”处理，避免拿预览误判楼尾。
        complete: threadResult.value?.complete === true,
        tags: Array.isArray(video?.tags) ? video.tags : [],
        accountId,
      }, now, lookbackHours)
      if (!candidate) continue
      examined.candidates += 1
      report('judge', `判读候选楼 ${candidate.rootId}`)

      const replies = entries.slice(1).slice(-JUDGE_REPLY_LIMIT)
        .map((entry) => ({ author: entry.author, text: entry.text, at: entry.at }))
      const verdictResult = await runSource(() => judge({
        title: video?.title ?? '',
        root: entries[0]?.text ?? '',
        replies,
        threeAuthors: candidate.threeAuthors,
        signal,
      }), (error) => asRoundError(error, now))
      const judgeError = verdictResult.error ?? verdictResult.value?.error
      if (judgeError) return finish('error', judgeError.message ?? '模型判读失败', { error: judgeError })

      const verdict = verdictResult.value ?? {}
      const link = linkOf(video?.bvid, candidate.rootId)
      const follow = verdict.follow === true
      const commonReaction = verdict.commonReaction === true
      // 常见反应必须三个不同账号连续复读；模型说“常见”也不能用两票放行。
      if (!follow || (commonReaction && !candidate.threeAuthors)) {
        modelSkipped.push({
          bvid: video?.bvid,
          rootId: candidate.rootId,
          link,
          text: candidate.text,
          lastAt: candidate.lastAt,
          reason: !follow
            ? (typeof verdict.reason === 'string' && verdict.reason) || '模型判断不跟'
            : '常见反应缺少三个不同账号连续复读',
        })
        continue
      }
      eligible.push({
        bvid: video?.bvid,
        aid: video?.aid,
        rootId: candidate.rootId,
        link,
        text: candidate.text,
        lastAt: candidate.lastAt,
        author: entries.at(-1)?.author ?? '',
        reason: (typeof verdict.reason === 'string' && verdict.reason) || '模型判断可以接梗',
      })
    }
  }

  const quota = quotaOf(state, dailyLimit, now)
  if (eligible.length > 0) {
    // 并列时保留先读到的楼（网页热评顺序），结果稳定；当前规则从合格楼里选末句最新的一栋。
    const best = eligible.reduce((latest, item) => (item.lastAt > latest.lastAt ? item : latest))
    if (quota.remaining > 0) {
      return finish('would', `只读试跑：选中 ${best.bvid} 的楼 ${best.rootId}，不会发送`, { chosen: best })
    }
    return finish('quota', `额度已用尽（24 小时内上限 ${dailyLimit} 栋，已成功 ${quota.used}、待确认 ${quota.pending}）；自动模式会跳过本轮，只读试跑仍展示原本会选的楼`, { chosen: best })
  }
  return finish('none', `未发现合格楼（实查 ${examined.videos} 个视频、${examined.roots} 栋主楼、${examined.threads} 栋楼尾）`)
}
