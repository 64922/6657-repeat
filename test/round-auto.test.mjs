import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runRound } from '../lib/round.mjs'
import { quotaOf } from '../lib/state.mjs'

const fixture = JSON.parse(readFileSync(new URL('./fixtures/round-auto.json', import.meta.url), 'utf8'))
const NOW = Date.parse(fixture.nowIso)
const HOUR = 3600_000
const MINUTE = 60_000
const VIDEO = fixture.video
const PICKED_TEXT = ' 原句 [doge]，接！ '
const PICKED_LINK = `https://www.bilibili.com/video/${VIDEO.bvid}#reply5001`

/** 历史 state 的相对时间物化；每个测试各自克隆，避免共享可变对象。 */
function history() {
  const state = structuredClone(fixture.history)
  state.login = {
    boundUid: fixture.account.uid,
    nickname: fixture.account.nickname,
    status: 'ok',
    lastVerifiedAt: NOW - HOUR,
  }
  state.auto = { lastCheckStartedAt: NOW - 6 * HOUR, nextDueAt: NOW, paused: null, lastOutcome: 'none' }
  state.results = { lastAuto: null, lastTrial: null, lastSuccess: null }
  state.successes = state.successes.map(({ agoHours, ...item }) => ({ ...item, at: NOW - agoHours * HOUR }))
  state.pending = state.pending.map(({ attemptedAgoHours, expiresInHours, ...item }) => ({
    ...item, attemptedAt: NOW - attemptedAgoHours * HOUR, expiresAt: NOW + expiresInHours * HOUR,
  }))
  state.attempted = state.attempted.map(({ agoHours, ...item }) => ({ ...item, at: NOW - agoHours * HOUR }))
  return state
}

function makeThread(rootId, lines, complete = true) {
  return {
    entries: lines.map((line, index) => ({
      id: line.id ?? (index === 0 ? String(rootId) : `${rootId}-${index}`),
      rootId: index === 0 ? '0' : String(rootId),
      author: line.author,
      text: line.text,
      at: line.at,
      hasMention: line.hasMention ?? false,
    })),
    complete,
    coverage: { replies: lines.length - 1, read: lines.length - 1 },
  }
}

function hotRoot(rootId, text = `主楼 ${rootId}`) {
  return { id: rootId, rootId: '0', author: 'root-author', text, at: NOW - 4 * HOUR, hasMention: false }
}

/** 正常楼：5001 是待跟的楼；5002 是更旧的合格楼；5003 账号已手动参与，规则层排除。 */
function normalThreads() {
  const picked = makeThread('5001', [
    { author: '1001', text: '这波走位像开挂', at: NOW - 3 * HOUR },
    { author: '1002', text: '原句 [doge]，接！', at: NOW - 2 * HOUR },
    { author: '1003', text: PICKED_TEXT, at: NOW - HOUR },
  ])
  return {
    [`${VIDEO.bvid}:5001`]: { first: picked, next: picked },
    [`${VIDEO.bvid}:5002`]: makeThread('5002', [
      { author: '1004', text: '另一栋楼', at: NOW - 5 * HOUR },
      { author: '1005', text: '另一句', at: NOW - 4 * HOUR },
      { author: '1006', text: '另一句', at: NOW - 3 * HOUR },
    ]),
    [`${VIDEO.bvid}:5003`]: makeThread('5003', [
      { author: '1007', text: '手动回过的楼', at: NOW - 2 * HOUR },
      { author: fixture.account.uid, text: '我自己回过了', at: NOW - HOUR },
    ]),
  }
}

function normalRoots() {
  return [hotRoot('5001', '这波走位像开挂'), hotRoot('5002', '另一栋楼'), hotRoot('5003', '手动回过的楼')]
}

/** 合成 source：按 rootId 返回预置线程；first/next 用于模拟「发送前重读楼尾」。 */
function makeSource({ roots = [hotRoot('5001', '这波走位像开挂')], threads = {} } = {}) {
  const calls = { discover: 0, hotRoots: [], thread: [] }
  return {
    calls,
    async discover() {
      calls.discover += 1
      return { videos: [VIDEO], coverage: { searched: 1, tagged: 1, videos: 1 } }
    },
    async hotRoots() {
      calls.hotRoots.push(VIDEO.bvid)
      return { roots, coverage: { target: 10, read: roots.length } }
    },
    async thread(video, root) {
      const key = `${video.bvid}:${root.id}`
      calls.thread.push(key)
      const count = calls.thread.filter((item) => item === key).length
      const spec = threads[key]
      if (!spec) return { entries: [], complete: true, coverage: { replies: 0, read: 0 } }
      if (spec.first || spec.next) return count === 1 ? spec.first : spec.next
      return spec
    },
  }
}

function makeJudge(decisions = {}) {
  const judge = async (input) => {
    judge.calls.push(input)
    return decisions[input.root] ?? { follow: false, commonReaction: false, reason: '脚本化判读：未提供决定' }
  }
  judge.calls = []
  return judge
}

/** 假 send/persist 共享 events，用来断言「pending 落盘先于发送」的调用顺序。 */
function makeSend(receipt) {
  const events = []
  const send = async (input) => {
    send.calls.push(input)
    events.push('send')
    return typeof receipt === 'function' ? receipt(input) : receipt
  }
  send.calls = []
  return { send, events }
}

function makePersist(events) {
  const persist = async (state) => {
    // 快照必须克隆：round 后续还会改同一个 state。
    persist.calls.push(structuredClone(state))
    events.push('persist')
  }
  persist.calls = []
  return persist
}

async function runOnce({
  getConfig = () => fixture.config,
  mode = 'auto',
  state = history(),
  source,
  judge,
  receipt = { status: 'sent', rpid: '777', at: NOW },
  persist,
  verifyAccount,
  onProgress = () => {},
  signal,
} = {}) {
  const { send, events } = makeSend(receipt)
  const persistSpy = persist ?? makePersist(events)
  let verifyCalls = 0
  const verify = verifyAccount ?? (async () => fixture.account)
  const result = await runRound({
    mode,
    now: NOW,
    getConfig,
    state,
    persist: persistSpy,
    verifyAccount: async () => {
      verifyCalls += 1
      return verify(verifyCalls)
    },
    source,
    judge,
    send,
    onProgress,
    signal,
  })
  return {
    result,
    state,
    send,
    events,
    persistCalls: persistSpy.calls ?? [],
    verifyCalls: () => verifyCalls,
    source,
  }
}

test('正常自动轮：只发送选中的一栋，message 原句原样，pending 先落盘再发送', async () => {
  const source = makeSource({ roots: normalRoots(), threads: normalThreads() })
  const judge = makeJudge({
    这波走位像开挂: { follow: true, commonReaction: false, reason: '楼尾仍在接同一句' },
    另一栋楼: { follow: true, commonReaction: false, reason: '可以接' },
  })
  const progress = []
  const run = await runOnce({ source, judge, onProgress: (item) => progress.push(item) })
  const { result, state, send, events } = run

  assert.equal(result.mode, 'auto')
  assert.equal(result.outcome, 'chosen')
  assert.equal(result.error, null)
  assert.deepEqual(result.send, { status: 'sent', rpid: '777', at: NOW })
  assert.equal(result.chosen.rootId, '5001')
  assert.equal(result.chosen.text, PICKED_TEXT)
  assert.equal(result.chosen.lastAt, NOW - HOUR)
  assert.equal(result.chosen.author, '1003')

  // 每轮最多一栋：命中 5001 后不再对 5002/5003 发送，其他候选不排队。
  assert.equal(send.calls.length, 1, '一轮只能发送一次')
  assert.equal(send.calls[0].root.id, '5001')
  assert.deepEqual(send.calls[0].video, VIDEO)
  assert.equal(send.calls[0].text, PICKED_TEXT, 'message 必须与重读后的原句完全一致')
  assert.equal(source.calls.thread.filter((key) => key.endsWith(':5002')).length, 1)
  assert.equal(source.calls.thread.filter((key) => key.endsWith(':5003')).length, 1)

  // 先落盘 pending，再发送，最后落盘成功回执。
  assert.deepEqual(events, ['persist', 'send', 'persist'])
  assert.equal(run.persistCalls[0].pending.length, 1)
  assert.equal(run.persistCalls[0].pending[0].rootId, '5001')
  assert.equal(run.persistCalls[0].pending[0].attemptedAt, NOW)
  assert.equal(run.persistCalls[1].pending.length, 0)

  assert.equal(state.pending.length, 0)
  const sentSuccess = state.successes.filter((item) => item.rootId === '5001')
  assert.deepEqual(sentSuccess, [{ at: NOW, bvid: VIDEO.bvid, rootId: '5001', rpid: '777', link: PICKED_LINK }])
  const sentAttempt = state.attempted.filter((item) => item.rootId === '5001')
  assert.deepEqual(sentAttempt, [{ bvid: VIDEO.bvid, rootId: '5001', at: NOW, outcome: 'sent' }])
  assert.deepEqual(state.results.lastSuccess, { at: NOW, link: PICKED_LINK, bvid: VIDEO.bvid, rootId: '5001' })

  // ARCH §3.4：自动轮要有复核与发送阶段。
  const phases = new Set(progress.map((item) => item.phase))
  assert.ok(phases.has('recheck'), '缺少 recheck 进度')
  assert.ok(phases.has('send'), '缺少 send 进度')
})

test('发送前楼尾转向：放弃发送、记为 none，state 不变', async () => {
  const threads = normalThreads()
  const initial = threads[`${VIDEO.bvid}:5001`].first
  threads[`${VIDEO.bvid}:5001`] = {
    first: initial,
    next: makeThread('5001', [
      ...initial.entries.slice(0, -1).map((entry) => ({ author: entry.author, text: entry.text, at: entry.at })),
      { author: '1008', text: '开始互相攻击', at: NOW - 10 * MINUTE },
    ]),
  }
  const source = makeSource({ roots: [hotRoot('5001', '这波走位像开挂')], threads })
  const judge = makeJudge({ 这波走位像开挂: { follow: true, commonReaction: false, reason: '可以接' } })
  const run = await runOnce({ source, judge })
  const before = history()

  assert.equal(run.result.outcome, 'none')
  // 契约 §4：chosen 表示本轮排序第一的楼，复核未通过也不改口径。
  assert.equal(run.result.chosen.rootId, '5001')
  assert.equal(run.result.send, null)
  assert.match(run.result.reason, /发送前复核未通过：楼尾已变化/)
  assert.deepEqual(run.result.notSelected, [
    { bvid: VIDEO.bvid, rootId: '5001', reason: '发送前复核未通过' },
  ])
  assert.equal(run.send.calls.length, 0)
  assert.equal(run.persistCalls.length, 0)
  assert.deepEqual(run.state, before)
})

test('发送前新来的人仍接原句（新 UID、同文）：继续发送，文本取重读后的末句', async () => {
  const threads = normalThreads()
  const initial = threads[`${VIDEO.bvid}:5001`].first
  const newText = '原句 [doge]，接！'
  threads[`${VIDEO.bvid}:5001`] = {
    first: initial,
    next: makeThread('5001', [
      ...initial.entries.map((entry) => ({ author: entry.author, text: entry.text, at: entry.at })),
      { author: '1009', text: newText, at: NOW - 5 * MINUTE },
    ]),
  }
  const source = makeSource({ roots: [hotRoot('5001', '这波走位像开挂')], threads })
  const judge = makeJudge({ 这波走位像开挂: { follow: true, commonReaction: false, reason: '可以接' } })
  const run = await runOnce({ source, judge })

  assert.equal(run.result.outcome, 'chosen')
  assert.equal(run.send.calls.length, 1)
  assert.equal(run.send.calls[0].text, newText)
  assert.equal(run.result.chosen.text, newText)
  assert.equal(run.result.chosen.author, '1009')
  assert.equal(run.result.chosen.lastAt, NOW - 5 * MINUTE)
})

test('发送前开关关闭：不发送、chosen 仍指向拟跟第一栋、不写 state', async () => {
  let configCalls = 0
  const source = makeSource({ roots: normalRoots(), threads: normalThreads() })
  const judge = makeJudge({
    这波走位像开挂: { follow: true, commonReaction: false, reason: '可以接' },
    另一栋楼: { follow: true, commonReaction: false, reason: '可以接' },
  })
  const before = history()
  const run = await runOnce({
    source,
    judge,
    state: before,
    getConfig: () => (++configCalls === 1 ? fixture.config : { ...fixture.config, autoEnabled: false }),
  })

  assert.equal(run.result.outcome, 'none')
  assert.equal(run.result.chosen.rootId, '5001')
  assert.equal(run.result.send, null)
  assert.match(run.result.reason, /发送前复核：自动跟楼已关闭/)
  assert.equal(run.send.calls.length, 0)
  assert.equal(run.persistCalls.length, 0)
  // 复核在重读楼尾之前结束：每个 root 只被初读一次。
  for (const key of source.calls.thread) {
    assert.equal(source.calls.thread.filter((item) => item === key).length, 1)
  }
})

test('发送前额度收紧到已用满：outcome quota，保留本来会选的楼，不发送', async () => {
  const state = history()
  state.successes.push({
    at: NOW - 2 * HOUR, bvid: 'BV1recent', rootId: '222', rpid: '902', link: 'https://example.invalid/recent',
  })
  let configCalls = 0
  const source = makeSource({ roots: [hotRoot('5001', '这波走位像开挂')], threads: normalThreads() })
  const judge = makeJudge({ 这波走位像开挂: { follow: true, commonReaction: false, reason: '可以接' } })
  const run = await runOnce({
    source,
    judge,
    state,
    getConfig: () => (++configCalls === 1 ? fixture.config : { ...fixture.config, dailyLimit: 1 }),
  })

  assert.equal(run.result.outcome, 'quota')
  assert.equal(run.result.chosen.rootId, '5001')
  assert.equal(run.result.chosen.text, PICKED_TEXT)
  assert.equal(run.result.send, null)
  assert.match(run.result.reason, /额度/)
  assert.match(run.result.reason, /自动模式跳过本轮/)
  assert.equal(run.send.calls.length, 0)
  assert.equal(run.persistCalls.length, 0)
})

test('发送前账号核验失败：outcome error（auth），不发送；运行中换号同样停下', async () => {
  const authError = { kind: 'auth', code: 'LOGIN_EXPIRED', message: '登录已过期，请重新扫码', at: NOW }
  const source = makeSource({ roots: [hotRoot('5001', '这波走位像开挂')], threads: normalThreads() })
  const judge = makeJudge({ 这波走位像开挂: { follow: true, commonReaction: false, reason: '可以接' } })

  const failed = await runOnce({
    source, judge, verifyAccount: (call) => (call === 1 ? fixture.account : { ok: false, error: authError }),
  })
  assert.equal(failed.result.outcome, 'error')
  assert.deepEqual(failed.result.error, authError)
  assert.equal(failed.result.chosen.rootId, '5001')
  assert.equal(failed.send.calls.length, 0)
  assert.equal(failed.persistCalls.length, 0)

  const switched = await runOnce({
    source, judge, verifyAccount: (call) => (call === 1 ? fixture.account : { ok: true, uid: '999999', nickname: '别的号' }),
  })
  assert.equal(switched.result.outcome, 'error')
  assert.equal(switched.result.error.kind, 'auth')
  assert.equal(switched.result.error.code, 'ACCOUNT_CHANGED')
  assert.equal(switched.result.error.at, NOW)
  assert.equal(switched.send.calls.length, 0)
})

test('发送前楼尾重读不完整：outcome none，说明无法核实，不发送', async () => {
  const threads = normalThreads()
  const initial = threads[`${VIDEO.bvid}:5001`].first
  threads[`${VIDEO.bvid}:5001`] = { first: initial, next: { ...initial, complete: false } }
  const source = makeSource({ roots: [hotRoot('5001', '这波走位像开挂')], threads })
  const judge = makeJudge({ 这波走位像开挂: { follow: true, commonReaction: false, reason: '可以接' } })
  const run = await runOnce({ source, judge })

  assert.equal(run.result.outcome, 'none')
  assert.equal(run.result.chosen.rootId, '5001')
  assert.match(run.result.reason, /楼尾无法核实/)
  assert.equal(run.send.calls.length, 0)
  assert.equal(run.persistCalls.length, 0)
})

test('发送前楼尾重读报错：outcome error，保留原始错误，不发送', async () => {
  const readError = { kind: 'rate-limit', code: -509, message: '请求过于频繁', at: NOW, retryAfterMs: 3000 }
  const threads = normalThreads()
  const initial = threads[`${VIDEO.bvid}:5001`].first
  threads[`${VIDEO.bvid}:5001`] = {
    first: initial,
    next: { entries: [], complete: false, coverage: { replies: 0, read: 0 }, error: readError },
  }
  const source = makeSource({ roots: [hotRoot('5001', '这波走位像开挂')], threads })
  const judge = makeJudge({ 这波走位像开挂: { follow: true, commonReaction: false, reason: '可以接' } })
  const run = await runOnce({ source, judge })

  assert.equal(run.result.outcome, 'error')
  assert.deepEqual(run.result.error, readError)
  assert.equal(run.result.chosen.rootId, '5001')
  assert.equal(run.send.calls.length, 0)
  assert.equal(run.persistCalls.length, 0)
})

test('回执 unknown：pending 占额度并保留，重跑同一栋被排除，不重复发送', async () => {
  const unknownError = { kind: 'unknown', code: 'TIMEOUT', message: '请求超时', at: NOW }
  const receipt = { status: 'unknown', at: NOW, error: unknownError }
  const source = makeSource({ roots: [hotRoot('5001', '这波走位像开挂')], threads: normalThreads() })
  const judge = makeJudge({ 这波走位像开挂: { follow: true, commonReaction: false, reason: '可以接' } })
  const state = history()
  const run = await runOnce({ source, judge, state, receipt })

  assert.equal(run.result.outcome, 'chosen')
  // ARCH §3.3：result.send 的 unknown 只带 at，不把底层错误塞进冻结契约。
  assert.deepEqual(run.result.send, { status: 'unknown', at: NOW })
  assert.equal(run.send.calls.length, 1)
  assert.deepEqual(run.events, ['persist', 'send', 'persist'])
  assert.equal(state.pending.length, 1)
  assert.deepEqual(state.pending[0], {
    id: `${VIDEO.bvid}:5001`, bvid: VIDEO.bvid, aid: VIDEO.aid, rootId: '5001',
    link: PICKED_LINK, text: PICKED_TEXT, attemptedAt: NOW, expiresAt: NOW + 24 * HOUR,
  })
  assert.deepEqual(
    state.attempted.filter((item) => item.rootId === '5001'),
    [{ bvid: VIDEO.bvid, rootId: '5001', at: NOW, outcome: 'pending' }],
  )
  assert.equal(state.results.lastSuccess, null)
  assert.deepEqual(quotaOf(state, NOW, 3), { limit: 3, used: 0, pending: 1, remaining: 2, windowHours: 24 })

  // 同一 state 再跑一轮：pending 已让该楼排除，不会重复发送。
  const again = await runOnce({ source, judge, state, receipt })
  assert.equal(again.result.outcome, 'none')
  assert.equal(again.send.calls.length, 0)
  assert.equal(again.persistCalls.length, 0)
  assert.equal(run.send.calls.length + again.send.calls.length, 1)
})

test('发送中被取消：pending 已落盘后抛出 AbortError，重启可恢复', async () => {
  const source = makeSource({ roots: [hotRoot('5001', '这波走位像开挂')], threads: normalThreads() })
  const judge = makeJudge({ 这波走位像开挂: { follow: true, commonReaction: false, reason: '可以接' } })
  const state = history()
  const controller = new AbortController()
  const events = []
  const persist = makePersist(events)
  const send = async () => {
    controller.abort()
    throw Object.assign(new Error('已取消'), { name: 'AbortError' })
  }
  await assert.rejects(
    runRound({
      mode: 'auto', now: NOW, getConfig: () => fixture.config, state, persist, send,
      verifyAccount: async () => fixture.account, source, judge, signal: controller.signal,
    }),
    { name: 'AbortError' },
  )
  assert.equal(state.pending.length, 1)
  assert.equal(state.pending[0].rootId, '5001')
  assert.deepEqual(events, ['persist', 'persist'])
})

test('回执 failed：释放名额并记 released，outcome none 且 reason 带错误码', async () => {
  const sendError = { kind: 'rate-limit', code: -509, message: '请求过于频繁', at: NOW, retryAfterMs: 2000 }
  const receipt = { status: 'failed', error: sendError }
  const source = makeSource({ roots: [hotRoot('5001', '这波走位像开挂')], threads: normalThreads() })
  const judge = makeJudge({ 这波走位像开挂: { follow: true, commonReaction: false, reason: '可以接' } })
  const state = history()
  const run = await runOnce({ source, judge, state, receipt })

  assert.equal(run.result.outcome, 'none')
  assert.deepEqual(run.result.send, { status: 'failed', error: sendError })
  // 契约 §4：chosen = picks[0]，发送失败也不改「本轮选中哪栋」。
  assert.equal(run.result.chosen.rootId, '5001')
  assert.equal(run.result.evaluated.find((item) => item.rootId === '5001').status, 'failed')
  assert.match(run.result.reason, /-509/)
  assert.deepEqual(run.events, ['persist', 'send', 'persist'])
  assert.equal(state.pending.length, 0)
  assert.equal(state.successes.filter((item) => item.rootId === '5001').length, 0)
  assert.deepEqual(
    state.attempted.filter((item) => item.rootId === '5001'),
    [{ bvid: VIDEO.bvid, rootId: '5001', at: NOW, outcome: 'released' }],
  )
  assert.equal(quotaOf(state, NOW, 3).remaining, 3)
})

test('额度滚动：successes 里 24 小时外的不占额度，仍可发送', async () => {
  const state = history()
  // 历史里唯一的成功在 26 小时前；dailyLimit 收紧到 1 仍应剩 1 个名额。
  state.successes.push({
    at: NOW - 25 * HOUR, bvid: 'BV1older', rootId: '333', rpid: '903', link: 'https://example.invalid/older',
  })
  const source = makeSource({ roots: [hotRoot('5001', '这波走位像开挂')], threads: normalThreads() })
  const judge = makeJudge({ 这波走位像开挂: { follow: true, commonReaction: false, reason: '可以接' } })
  const run = await runOnce({
    source, judge, state, getConfig: () => ({ ...fixture.config, dailyLimit: 1 }),
  })

  assert.equal(run.result.outcome, 'chosen')
  assert.equal(run.send.calls.length, 1)
  assert.equal(quotaOf(state, NOW, 1).used, 1)
})

test('只读模式（回归）：选楼但不发送、不写 state、不 persist，send 恒为 null', async () => {
  const source = makeSource({ roots: normalRoots(), threads: normalThreads() })
  const judge = makeJudge({
    这波走位像开挂: { follow: true, commonReaction: false, reason: '可以接' },
    另一栋楼: { follow: true, commonReaction: false, reason: '可以接' },
  })
  const state = history()
  const before = structuredClone(state)
  const run = await runOnce({ source, judge, state, mode: 'readonly' })

  assert.equal(run.result.outcome, 'would')
  assert.equal(run.result.send, null)
  assert.equal(run.result.chosen.rootId, '5001')
  assert.equal(run.result.chosen.text, PICKED_TEXT)
  assert.equal(run.send.calls.length, 0)
  assert.equal(run.persistCalls.length, 0)
  assert.deepEqual(state, before)
})
