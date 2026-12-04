import { followPicks } from './auto-follow.mjs'
import { findCandidate } from './candidate.mjs'
import { bumpSkip, coverageStatus, createSkipCounts, isCommentsClosed, isGoneComment, skipKeyOf } from './coverage.mjs'
import { asRoundError, evidenceOf, linkOf, resultOf, sourceError } from './round-result.mjs'
import { buildSelection, COMMON_REACTION_REASON, contextOf, normalizeRoundLimit } from './select.mjs'
import { isExcluded, quotaOf } from './state.mjs'

// 与现有 repeat_review_sample 的样本预览保持一致：给模型的近期回复取最后 5 条，
// 既覆盖候选规则需要的楼尾，也不把整栋长楼塞进提示词。
const JUDGE_REPLY_LIMIT = 5
// 每视频覆盖数只用于展示（ADR 0001）：最多 20 个视频，与视频发现上限一致。
const PER_VIDEO_LIMIT = 20

function numberSetting(value, fallback) {
  const resolved = Number(value?.get?.() ?? value)
  return Number.isFinite(resolved) ? resolved : fallback
}

/**
 * 运行一轮：发现视频 → 读热门主楼 → 读楼尾 → 候选规则 → 模型判读 → 选楼 →（auto）发送。
 *
 * 只读试跑与自动检查共用全部读取/筛选/判读/选楼代码；只有「选楼后是否发送」不同：
 *   - readonly：不发送、不写 state、不 persist；
 *   - auto：按 picks 顺序逐栋复核开关/额度/账号/楼尾，先落盘 pending 再发送，
 *     按实际回执写 successes/pending/attempted/lastSuccess（ARCH §4、契约 §6）。
 * 发送循环在 lib/auto-follow.mjs；这里只在选楼后把已选好的楼交给它。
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
  const examined = { videos: 0, roots: 0, threads: 0, candidates: 0, perVideo: [] }
  // 普通未命中按真实原因入桶（契约 §5，归 #14）；model-skip/quota/round-limit 由 #16 在这里补上。
  const skipCounts = { ...createSkipCounts(), 'model-skip': 0, quota: 0, 'round-limit': 0 }
  // 选中楼的重读需要 hotRoots 返回的原始 Entry（source.thread 依赖其不可枚举的 raw 字段），
  // 因此按 bvid:rootId 留一份引用；结果区只放展示字段。
  const pickedByKey = new Map()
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
  const finish = (outcome, reason, extra = {}) => {
    ensureSelection()
    const result = resultOf({
      mode: runMode,
      at: now,
      outcome,
      examined,
      chosen: defaultChosen(outcome),
      picks,
      evaluated,
      notSelected,
      skipCounts,
      reason,
      error: extra.error ?? null,
      send: extra.send ?? null,
    })
    // 契约 §5：逐栋回执由发送循环产生；只读轮没有发送，保持空数组。
    result.sends = Array.isArray(extra.sends) ? extra.sends : []
    return result
  }

  // 先核验专用账号：账号不可用时不要浪费评论读取请求，也避免用错 UID 做“已参与”判断。
  signal?.throwIfAborted?.()
  const config = getConfig?.() ?? {}
  const lookbackHours = numberSetting(config.lookbackHours, 72)
  const dailyLimit = numberSetting(config.dailyLimit, 3)
  // 每轮上限只认 1–3；正常路径由配置校验保证，这里只防御手改坏的配置。
  const roundLimit = normalizeRoundLimit(config.roundLimit)
  const evaluated = []
  let selection = null
  let picks = []
  let notSelected = []

  // 每视频热门主楼读取目标（契约 §2）：默认 20，配置层只允许 10/20/40。
  const rootsTarget = numberSetting(config.rootsTarget, 20)

  /** 每视频覆盖行（契约 §5）：设置页与跟楼记录据此解释目标数、实读数与状态。 */
  const recordVideo = ({ video, target, read, error = false, incomplete = false }) => {
    if (examined.perVideo.length >= PER_VIDEO_LIMIT) return
    examined.perVideo.push({
      bvid: String(video?.bvid ?? ''),
      title: String(video?.title ?? ''),
      target,
      read,
      status: coverageStatus({ read, target, incomplete, error }),
    })
  }

  /**
   * 选楼是纯函数，按需计算一次：正常轮在读完候选后算，读取/账号错误中断时
   * finish 也会带上已经判读过的楼，页面仍能看到本轮查到了什么。
   */
  function ensureSelection(quota = quotaOf(state, now, dailyLimit)) {
    if (selection) return selection
    selection = buildSelection(evaluated, { roundLimit, remaining: quota.remaining, skipCounts })
    evaluated.splice(0, evaluated.length, ...selection.records)
    picks = selection.picks
    notSelected = selection.notSelected
    return selection
  }

  /** 契约 §4：chosen 保留兼容，额度用尽时仍给出本来会跟的第一栋。 */
  function defaultChosen(outcome) {
    return picks[0] ?? (outcome === 'quota' ? (selection?.ordered[0] ?? null) : null)
  }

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

  const seenRoots = new Set()

  for (const video of videos) {
    signal?.throwIfAborted?.()
    report('roots', `读取 ${video?.bvid ?? ''} 的热门主楼`)
    // 读取目标来自配置（契约 §2）：source 按目标翻页，40 档会读第二页。
    const hot = await runSource(() => source.hotRoots(video, { target: rootsTarget, signal }))
    const hotError = hot.error ?? hot.value?.error
    // 覆盖数以 source.hotRoots 的 coverage 为准：匿名账号只能读到 3 栋，
    // 页面靠这行说明「选中的楼可能早于未读到的另一栋」（ADR 0001）。
    const coverage = hot.value?.coverage ?? {}
    const target = Number.isFinite(Number(coverage.target)) ? Number(coverage.target) : rootsTarget
    if (hotError) {
      // 评论区已关闭或视频不存在（B 笔记 §5：12002/-404）：该视频没有可用主楼，
      // 按无热评处理并继续下一个视频，不能把整轮打成错误、连带丢掉后面视频的候选。
      if (isCommentsClosed(hotError.code)) {
        examined.videos += 1
        recordVideo({ video, target, read: 0 })
        bumpSkip(skipCounts, 'no-roots')
        report('roots', `${video?.bvid ?? ''} 没有可用热评（${hotError.code}），跳过`)
        continue
      }
      // 读取失败也要留下这个视频的覆盖行，不能因为提前结束本轮就静默丢掉。
      recordVideo({ video, target, read: 0, error: true })
      bumpSkip(skipCounts, 'read-error')
      return finish('error', hotError.message ?? '读取热门主楼失败', { error: hotError })
    }
    examined.videos += 1
    const roots = Array.isArray(hot.value?.roots) ? hot.value.roots : []
    const read = Number.isFinite(Number(coverage.read)) ? Number(coverage.read) : roots.length
    if (roots.length === 0) bumpSkip(skipCounts, 'no-roots')
    report('roots', `${video?.bvid ?? ''} 读到 ${roots.length} 栋主楼`)

    // 楼尾不完整只影响本视频的覆盖状态；其余楼仍照常计数与判读。
    let incomplete = false
    for (const root of roots) {
      signal?.throwIfAborted?.()
      const rootId = String(root?.id ?? '')
      // rpid 全局唯一：同一栋楼被多个视频的热评列表带出时，本轮只读一次、只判一次。
      if (!rootId || seenRoots.has(rootId)) continue
      seenRoots.add(rootId)
      // 主评论已从热评列表读到，计入实查范围；即使随后因历史记录跳过，覆盖数也要如实反映。
      examined.roots += 1
      // 已发过或待确认的楼在读楼尾前就排除，避免重复读、重复判，也避免同一栋被接第二次。
      if (isExcluded(state, { bvid: video?.bvid, rootId })) {
        bumpSkip(skipCounts, 'already-attempted')
        continue
      }
      report('threads', `读取主评论 ${rootId} 的楼尾`)

      const threadResult = await runSource(() => source.thread(video, root, { signal }))
      const threadError = threadResult.error ?? threadResult.value?.error
      if (threadError) {
        // 热评列表里还挂着、读楼尾时已消失的楼（B 笔记 §5：12006 没有该评论、-404 无此项）：
        // 跳过这一栋继续读其他楼/视频，按读取失败计数；其它读取错误才结束本轮（ADR 0002）。
        if (isGoneComment(threadError.code)) {
          bumpSkip(skipCounts, 'read-error')
          report('threads', `主评论 ${rootId} 已不存在，跳过`)
          continue
        }
        // 已读到的楼尾失败同样要留下覆盖行，并说明这个视频的实读为什么不可信。
        bumpSkip(skipCounts, 'read-error')
        recordVideo({ video, target, read, error: true })
        return finish('error', threadError.message ?? '读取楼尾失败', { error: threadError })
      }
      examined.threads += 1

      const entries = Array.isArray(threadResult.value?.entries) ? threadResult.value.entries : []
      // 只有明确 complete === true 才当完整楼尾；缺字段按“预览不足”处理，避免拿预览误判楼尾。
      const complete = threadResult.value?.complete === true
      if (!complete) incomplete = true
      const candidate = findCandidate({
        entries,
        complete,
        tags: Array.isArray(video?.tags) ? video.tags : [],
        accountId,
      }, now, lookbackHours)
      if (!candidate) {
        // 分类基于真实判定原因（楼尾过旧/同人/文本不同/提及/账号已参与/数据不可信）；
        // 楼尾不完整在此也计入 incomplete，并且不拿去判读。
        bumpSkip(skipCounts, skipKeyOf({
          entries, complete, tags: Array.isArray(video?.tags) ? video.tags : [], accountId,
        }, now, lookbackHours))
        continue
      }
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
      const accepted = follow && (!commonReaction || candidate.threeAuthors)
      // 模型认为常见反应但证据不足属于硬规则未命中；单纯“模型判断不跟”归 #16 的 model-skip。
      if (!accepted && follow) bumpSkip(skipCounts, 'common-reaction')
      const reason = accepted
        ? (typeof verdict.reason === 'string' && verdict.reason) || '模型判断可以接梗'
        : !follow
          ? (typeof verdict.reason === 'string' && verdict.reason) || '模型判断不跟'
          : COMMON_REACTION_REASON
      // evaluated 收下所有「通过硬规则并进入模型判读」的楼：跳过原因与上下文都要能回溯，
      // 选楼阶段只决定其中哪些进入 picks。
      evaluated.push({
        bvid: video?.bvid,
        aid: video?.aid,
        rootId: candidate.rootId,
        link,
        text: candidate.text,
        rootText: typeof entries[0]?.text === 'string' ? entries[0].text : '',
        lastAt: candidate.lastAt,
        author: entries.at(-1)?.author ?? '',
        reason,
        evidence: evidenceOf(verdict.evidence),
        decision: accepted ? 'follow' : 'skip',
        context: contextOf(entries),
        status: 'candidate',
        place: 0,
      })
      if (!accepted) continue
      pickedByKey.set(`${video?.bvid}:${candidate.rootId}`, { video, root })
    }
    // 覆盖行放在视频处理完之后：楼尾不完整要反映到状态里（ok/short/incomplete/empty）。
    recordVideo({ video, target, read, incomplete })
  }

  const quota = quotaOf(state, now, dailyLimit)
  const { ordered } = ensureSelection(quota)
  const emptyReason = `未发现合格楼（实查 ${examined.videos} 个视频、${examined.roots} 栋主楼、${examined.threads} 栋楼尾）`

  if (runMode === 'readonly') {
    if (picks.length > 0) {
      return finish('would', `只读试跑：按楼尾从新到旧选出 ${picks.length} 栋拟跟，不会发送`)
    }
    // 有合格楼但 cap 为 0，只能是滚动额度用尽（契约 §4 的 quota）。
    if (ordered.length > 0) {
      return finish('quota', `额度已用尽（24 小时内上限 ${dailyLimit} 栋，已成功 ${quota.used}、待确认 ${quota.pending}）；自动模式会跳过本轮，只读试跑仍展示原本会选的楼`)
    }
    return finish('none', emptyReason)
  }

  if (picks.length === 0) {
    if (ordered.length > 0) {
      return finish('quota', `额度已用尽（24 小时内上限 ${dailyLimit} 栋，已成功 ${quota.used}、待确认 ${quota.pending}）；自动模式跳过本轮`)
    }
    return finish('none', emptyReason)
  }
  // 契约 §6：按 picks 顺序逐栋复核并发送；命中停止条件后剩余候选不再发送。
  const followed = await followPicks({
    now,
    state,
    persist,
    getConfig,
    verifyAccount,
    source,
    send,
    signal,
    picks,
    evaluated,
    notSelected,
    skipCounts,
    pickedByKey,
    accountId,
    report,
    runSource,
  })
  return finish(followed.outcome, followed.reason, {
    error: followed.error,
    send: followed.send,
    sends: followed.sends,
  })
}
