import { findCandidate } from './candidate.mjs'
import { bumpSkip, coverageStatus, createSkipCounts, skipKeyOf } from './coverage.mjs'
import { asRoundError, evidenceOf, linkOf, resultOf, sourceError } from './round-result.mjs'
import { buildSelection, COMMON_REACTION_REASON, contextOf, normalizeRoundLimit, NOT_SELECTED_TEXT } from './select.mjs'
import { isExcluded, markPending, markReleased, markSent, quotaOf } from './state.mjs'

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
 *   - auto：发送前复核开关/额度/账号/楼尾（任一失败即放弃），先落盘 pending 再发送，
 *     按回执写 successes/pending/attempted/lastSuccess（ARCH §4、§6 状态写入归属）。
 * 每轮最多发送一栋，其他候选不排队；发送失败不换下一栋。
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
    return resultOf({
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

  /**
   * 发送前复核没通过：这些楼不能继续算「拟跟」（否则 chosen 会指向没发的楼），
   * 统一移入 notSelected 并标 skipped，页面照常显示原因。
   */
  function dropPicks(reason) {
    for (const pick of picks.splice(0, picks.length)) {
      const record = evaluated.find((item) => item.bvid === pick.bvid && item.rootId === pick.rootId)
      if (record) record.status = 'skipped'
      notSelected.push({ bvid: pick.bvid, rootId: pick.rootId, reason })
      if (reason === NOT_SELECTED_TEXT.quota) skipCounts.quota += 1
    }
  }

  /**
   * 自动分支的发送前复核与发送。复核顺序固定，任一不通过都不得发送：
   * 开关 → 额度 → 账号 → 楼尾 → 候选规则。
   * 返回 result；只有本轮 signal 真的中止的 AbortError 才抛回 engine（pending 已落盘）。
   */
  async function autoFollow(best) {
    const picked = pickedByKey.get(`${best.bvid}:${best.rootId}`)
    if (!picked) {
      dropPicks(NOT_SELECTED_TEXT.recheck)
      return finish('error', '发送前复核：找不到原楼对象', {
        error: { kind: 'unknown', code: 'ROUND_STATE', message: '选中楼缺少原始读取对象', at: now },
      })
    }
    if (typeof send !== 'function') {
      // 装配层漏注入时明确报错；不能落入“未知回执”而白占一个 24 小时名额。
      dropPicks(NOT_SELECTED_TEXT.recheck)
      return finish('error', '发送模块不可用，已取消发送', {
        error: { kind: 'unknown', code: 'SEND_UNAVAILABLE', message: '没有注入 send 实现', at: now },
      })
    }

    // 1. 开关：关闭立即生效，即使楼已经选好也不发。
    report('recheck', '发送前复核：重新读取开关与额度')
    const configAfter = getConfig?.() ?? {}
    if (configAfter.autoEnabled !== true) {
      dropPicks(NOT_SELECTED_TEXT.recheck)
      return finish('none', '发送前复核：自动跟楼已关闭')
    }
    // 2. 额度：收紧立即生效；用满时把本来会跟的楼移出拟跟，页面据此解释自动模式为何跳过。
    const dailyLimitAfter = numberSetting(configAfter.dailyLimit, 3)
    const quotaAfter = quotaOf(state, now, dailyLimitAfter)
    if (quotaAfter.remaining <= 0) {
      dropPicks(NOT_SELECTED_TEXT.quota)
      return finish('quota', `发送前复核：额度已用尽（24 小时内上限 ${dailyLimitAfter} 栋，已成功 ${quotaAfter.used}、待确认 ${quotaAfter.pending}）；自动模式跳过本轮`)
    }

    // 3. 账号：登录过期或运行中换号都不发；auth 错误交给 engine 暂停。
    report('recheck', '发送前复核：核验登录账号')
    signal?.throwIfAborted?.()
    let accountAfter
    try {
      accountAfter = await verifyAccount()
    } catch (error) {
      if (signal?.aborted) throw error
      dropPicks(NOT_SELECTED_TEXT.recheck)
      return finish('error', '发送前复核：账号核验失败', { error: sourceError(error, now) })
    }
    if (!accountAfter?.ok || accountAfter.uid == null || String(accountAfter.uid) === '') {
      const accountError = accountAfter?.error ?? {
        kind: 'unknown', code: 'account-unverified', message: '发送前复核：账号核验失败', at: now,
      }
      dropPicks(NOT_SELECTED_TEXT.recheck)
      return finish('error', accountError.message ?? '发送前复核：账号核验失败', { error: accountError })
    }
    if (String(accountAfter.uid) !== accountId) {
      dropPicks(NOT_SELECTED_TEXT.recheck)
      return finish('error', '发送前复核：登录账号与运行开始时不一致', {
        error: {
          kind: 'auth',
          code: 'ACCOUNT_CHANGED',
          message: '登录账号与运行开始时不一致，请重新确认专用账号',
          at: now,
        },
      })
    }

    // 4. 重读楼尾：热评预览不能证明楼尾，必须重新翻到最后一页。
    report('recheck', `重读主评论 ${best.rootId} 的楼尾`)
    const reread = await runSource(() => source.thread(picked.video, picked.root, { signal }))
    const rereadError = reread.error ?? reread.value?.error
    if (rereadError) {
      dropPicks(NOT_SELECTED_TEXT.recheck)
      return finish('error', rereadError.message ?? '发送前复核：重读楼尾失败', { error: rereadError })
    }
    const entries = Array.isArray(reread.value?.entries) ? reread.value.entries : []
    if (reread.value?.complete !== true) {
      dropPicks(NOT_SELECTED_TEXT.recheck)
      return finish('none', '发送前复核：楼尾无法核实')
    }

    // 5. 用新楼尾重跑候选规则：转向、同人连发、账号已参与、超出回看窗口都要放弃。
    const confirmed = findCandidate({
      entries,
      complete: true,
      tags: Array.isArray(picked.video?.tags) ? picked.video.tags : [],
      accountId,
    }, now, numberSetting(configAfter.lookbackHours, 72))
    if (!confirmed) {
      dropPicks(NOT_SELECTED_TEXT.recheck)
      return finish('none', '发送前复核未通过：楼尾已变化')
    }
    // 发送文本取重读后的末句：新来的人仍接原句时用他的原文，保留用字、标点与表情。
    best.text = confirmed.text
    best.lastAt = confirmed.lastAt
    best.author = entries.at(-1)?.author ?? best.author
    const record = evaluated.find((item) => item.bvid === best.bvid && item.rootId === best.rootId)
    if (record) {
      record.text = best.text
      record.lastAt = best.lastAt
      record.author = best.author
    }

    // 6. 先复核暂停，再落盘 pending：运行期间 maintain 可能刚判定登录过期/需人工验证，
    //    暂停后发送就绕过了「暂停中不自动跟楼」的约束。
    if (state.auto?.paused) {
      const paused = state.auto.paused
      dropPicks(NOT_SELECTED_TEXT.recheck)
      return finish('none', `发送前复核：自动跟楼已暂停（${paused.reason || paused.kind || '需要处理'}）`)
    }

    // 7. 先落盘 pending 再发送：进程在发送途中退出也能在重启后核实，不重复发言。
    markPending(state, {
      bvid: best.bvid,
      aid: best.aid,
      rootId: best.rootId,
      link: best.link,
      text: best.text,
      attemptedAt: now,
    })
    await persist(state)

    // 8. 发送并按回执写状态；本轮只发这一栋（多栋顺序发送由 #18 承担），失败也不换下一栋重试。
    report('send', `发送回复到楼 ${best.rootId}`)
    let receipt
    try {
      receipt = await send({ video: picked.video, root: picked.root, text: best.text, signal })
    } catch (error) {
      if (error?.name === 'AbortError' && signal?.aborted) {
        // 取消也要可恢复：pending 已落盘，再落一次盘后把取消交回 engine。
        await persist(state)
        throw error
      }
      // 其他异常同样无法确认请求是否到达：按未知回执保留 pending，绝不重复发送。
      receipt = {
        status: 'unknown',
        at: now,
        error: { kind: 'unknown', code: 'SEND_THREW', message: error?.message ?? String(error), at: now },
      }
    }

    if (receipt?.status === 'sent') {
      const sentAt = Number.isFinite(Number(receipt.at)) ? Number(receipt.at) : now
      const rpid = String(receipt.rpid ?? '')
      if (record) record.status = 'sent'
      markSent(state, { bvid: best.bvid, rootId: best.rootId, rpid, link: best.link, at: sentAt })
      state.results = state.results ?? { lastAuto: null, lastTrial: null, lastSuccess: null }
      state.results.lastSuccess = { at: sentAt, link: best.link, bvid: best.bvid, rootId: best.rootId }
      await persist(state)
      return finish('chosen', '已跟楼', { send: { status: 'sent', rpid, at: sentAt } })
    }

    if (receipt?.status === 'failed') {
      // 明确失败：释放名额（该楼继续排除，由 attempted 保证），不换下一栋重试。
      if (record) record.status = 'failed'
      markReleased(state, { bvid: best.bvid, rootId: best.rootId, at: now })
      const error = receipt.error ?? { kind: 'unknown', code: 'SEND_FAILED', message: '发送失败', at: now }
      // 平台明确给出等待时长时，下一轮（含人工「立即检查」）必须等：与 engine 对
      // rate-limit 错误的处理一致，只推迟 notBefore，不算暂停。
      const retryAfterMs = Number(error.retryAfterMs)
      const waitSeconds = Number.isFinite(retryAfterMs) && retryAfterMs > 0 ? Math.ceil(retryAfterMs / 1000) : 0
      if (waitSeconds > 0) state.auto.notBefore = now + retryAfterMs
      await persist(state)
      return finish('none', `发送失败（${error.code ?? 'unknown'}），已释放名额；该楼继续排除`
        + (waitSeconds > 0 ? `；平台要求等待 ${waitSeconds} 秒` : ''), {
        send: { status: 'failed', error },
      })
    }

    // unknown 或回执形状异常：保留 pending 占额度，先落盘再返回。
    if (record) record.status = 'pending'
    await persist(state)
    return finish('chosen', '发送结果未知，已记为待确认', {
      send: { status: 'unknown', at: Number.isFinite(Number(receipt?.at)) ? Number(receipt.at) : now },
    })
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
  const { eligible } = ensureSelection(quota)
  const emptyReason = `未发现合格楼（实查 ${examined.videos} 个视频、${examined.roots} 栋主楼、${examined.threads} 栋楼尾）`

  if (runMode === 'readonly') {
    if (picks.length > 0) {
      return finish('would', `只读试跑：按楼尾从新到旧选出 ${picks.length} 栋拟跟，不会发送`)
    }
    // 有合格楼但 cap 为 0，只能是滚动额度用尽（契约 §4 的 quota）。
    if (eligible.length > 0) {
      return finish('quota', `额度已用尽（24 小时内上限 ${dailyLimit} 栋，已成功 ${quota.used}、待确认 ${quota.pending}）；自动模式会跳过本轮，只读试跑仍展示原本会选的楼`)
    }
    return finish('none', emptyReason)
  }

  if (picks.length === 0) {
    if (eligible.length > 0) {
      return finish('quota', `额度已用尽（24 小时内上限 ${dailyLimit} 栋，已成功 ${quota.used}、待确认 ${quota.pending}）；自动模式跳过本轮`)
    }
    return finish('none', emptyReason)
  }
  // #18 之前自动轮仍只发送第一栋；其余拟跟楼保留在 picks 里供页面预览。
  return autoFollow(picks[0])
}
