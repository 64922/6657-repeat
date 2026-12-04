// 轮次结果对象与错误规整（ARCH §3.3 / 契约 §5）。
//
// 为什么单独成模块：round.mjs 已接近 500 行上限，而这些函数只负责把轮次内已算好的
// 结果拼成冻结形状；拆开后 round.mjs 只留读取/判读/发送分支，字段口径也只有一处。

const MODEL_SKIP_LIMIT = 3

export function linkOf(bvid, rootId) {
  return `https://www.bilibili.com/video/${bvid}#reply${rootId}`
}

/** 模型证据只保留非空字符串并限制条数：异常输出不能把 state.json 撑大；页面最多展示 2 条。 */
export function evidenceOf(value) {
  return Array.isArray(value)
    ? value.filter((item) => typeof item === 'string' && item.trim()).slice(0, 5)
    : []
}

/** source/verifyAccount 意外抛错时的统一错误码；普通异常不能变成 1970 式静默跳过。 */
export function sourceError(error, now) {
  return { kind: 'unknown', code: 'SOURCE_ERROR', message: error?.message ?? String(error), at: now }
}

/** 只兜底抛出的异常；source 正常返回的 error 必须原样透传，便于页面显示原始 code/at。 */
export function asRoundError(error, now) {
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
 * ARCH §3.3 + 契约 §5 的 result。nextDueAt 由 engine 填；modelSkipped 取 evaluated 里
 * 前三条「模型判为跳过」的楼，保留旧展示口径。
 */
export function resultOf({
  mode,
  at,
  outcome,
  examined,
  chosen,
  picks,
  evaluated,
  notSelected,
  skipCounts,
  reason,
  error = null,
  send = null,
}) {
  return {
    mode,
    startedAt: at,
    finishedAt: at,
    outcome,
    examined: { ...examined },
    // 分类计数快照：轮次里后续不会再改 skipCounts；复制一份避免调用方改动内部状态。
    skipCounts: { ...skipCounts },
    chosen,
    picks,
    evaluated,
    notSelected,
    modelSkipped: evaluated
      .filter((record) => record.decision === 'skip')
      .slice(0, MODEL_SKIP_LIMIT)
      .map(({ bvid, rootId, link, text, reason: skipReason, evidence }) => ({ bvid, rootId, link, text, reason: skipReason, evidence })),
    reason,
    error,
    send,
    nextDueAt: null,
  }
}
