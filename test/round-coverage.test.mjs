// #14 每视频覆盖目标/实读/状态与逐楼未命中分类的测试。
// 从 round-readonly.test.mjs 拆出，保证单文件 ≤500 行（契约 §1）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runRound } from '../lib/round.mjs'

const fixture = JSON.parse(readFileSync(new URL('./fixtures/round-readonly.json', import.meta.url), 'utf8'))
const NOW = Date.parse(fixture.nowIso)
const HOUR = 3600_000
const VIDEO_A = fixture.videos.a
const VIDEO_B = fixture.videos.b

/** 历史 state 的时间也是相对 now 的，物化后每个测试互不共享可变对象。 */
function history() {
  const state = structuredClone(fixture.history)
  state.login.lastVerifiedAt = NOW - state.login.verifiedAgoHours * HOUR
  state.auto.lastCheckStartedAt = NOW - state.auto.lastCheckAgoHours * HOUR
  state.auto.nextDueAt = NOW - state.auto.nextDueAgoHours * HOUR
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

function hotRoot(rootId) {
  return { id: rootId, rootId: '0', author: 'root-author', text: '主楼', at: NOW - 4 * HOUR, hasMention: false }
}

/** 合成快照 source：只按调用顺序返回预置数据，并在 errors 指定的位置返回 RoundError。 */
function makeSource({ videos, roots = {}, threads = {}, errors = {} }) {
  const calls = { discover: 0, hotRoots: [], thread: [], rootTargets: [] }
  return {
    calls,
    async discover() {
      calls.discover += 1
      if (errors.discover) return { error: errors.discover }
      return { videos, coverage: { searched: videos.length, tagged: videos.length, videos: videos.length } }
    },
    async hotRoots(video, options = {}) {
      calls.hotRoots.push(video.bvid)
      calls.rootTargets.push(options.target)
      if (errors.hotRoots?.[video.bvid]) return { error: errors.hotRoots[video.bvid] }
      const list = roots[video.bvid] ?? []
      return { roots: list, coverage: { target: options.target ?? 20, read: list.length } }
    },
    async thread(video, root) {
      const key = `${video.bvid}:${root.id}`
      calls.thread.push(key)
      if (errors.thread?.[key]) return { error: errors.thread[key] }
      return threads[key] ?? { entries: [], complete: true, coverage: { replies: 0, read: 0 } }
    },
  }
}

/** 脚本化模型：按主评论原文返回预置判断，记录每次输入以便断言上下文形状。 */
function makeJudge(decisions = {}) {
  const judge = async (input) => {
    judge.calls.push(input)
    const decision = decisions[input.root]
    return decision ?? { follow: false, commonReaction: false, reason: '脚本化判读：未提供决定' }
  }
  judge.calls = []
  return judge
}

function makeSend() {
  const send = async (input) => {
    send.calls.push(input)
    return { status: 'sent', rpid: '999', at: NOW }
  }
  send.calls = []
  return send
}

function makePersist() {
  const persist = async (state) => { persist.calls.push(state) }
  persist.calls = []
  return persist
}

async function runRoundFor({ source, judge, state = history(), send = makeSend(), persist = makePersist(), verifyAccount = async () => fixture.account, onProgress = () => {}, signal, mode = 'readonly', getConfig = () => fixture.config }) {
  const result = await runRound({
    mode,
    now: NOW,
    getConfig,
    state,
    persist,
    verifyAccount,
    source,
    judge,
    send,
    onProgress,
    signal,
  })
  return { result, state, send, persist }
}

test('热评读取失败：失败视频记为 error、已查数量保留，再按错误策略结束本轮', async () => {
  const readError = { kind: 'rate-limit', code: -509, message: '请求过于频繁', at: NOW }
  const source = makeSource({
    videos: [VIDEO_A, VIDEO_B],
    roots: { [VIDEO_A.bvid]: [hotRoot('5101')] },
    threads: {
      [`${VIDEO_A.bvid}:5101`]: makeThread('5101', [
        { author: '1001', text: '已读梗', at: NOW - 2 * HOUR },
        { author: '1002', text: '已读梗', at: NOW - 1 * HOUR },
      ]),
    },
    errors: { hotRoots: { [VIDEO_B.bvid]: readError } },
  })
  const judge = makeJudge({ 已读梗: { follow: false, commonReaction: false, reason: '先不接' } })
  const { result, send } = await runRoundFor({ source, judge })

  assert.equal(result.outcome, 'error')
  assert.deepEqual(result.error, readError)
  // 失败视频不能静默消失：已成功的视频照常计数，失败视频单独一行 error。
  assert.deepEqual(result.examined, {
    videos: 1,
    roots: 1,
    threads: 1,
    candidates: 1,
    perVideo: [
      { bvid: VIDEO_A.bvid, title: VIDEO_A.title, target: 20, read: 1, status: 'short' },
      { bvid: VIDEO_B.bvid, title: VIDEO_B.title, target: 20, read: 0, status: 'error' },
    ],
  })
  assert.equal(result.skipCounts['read-error'], 1)
  assert.equal(send.calls.length, 0)
})

test('每视频覆盖状态：读满 ok、实读不足 short、无可见热评 empty、楼尾不完整 incomplete', async () => {
  const video = (kind) => ({ bvid: `BV1st${kind}`, aid: 9000, title: `状态${kind}`, tags: ['玩机器'] })
  const [okVideo, incompleteVideo, shortVideo, emptyVideo] = ['ok', 'incomplete', 'short', 'empty'].map(video)
  const source = makeSource({
    videos: [okVideo, incompleteVideo, shortVideo, emptyVideo],
    roots: {
      [okVideo.bvid]: Array.from({ length: 10 }, (_, i) => hotRoot(`70${i}`)),
      [incompleteVideo.bvid]: ['7101', '7102', '7103'].map(hotRoot),
      [shortVideo.bvid]: ['7201', '7202', '7203'].map(hotRoot),
      [emptyVideo.bvid]: [],
    },
    threads: {
      [`${incompleteVideo.bvid}:7101`]: makeThread('7101', [
        { author: '1001', text: '楼尾梗', at: NOW - 2 * HOUR },
        { author: '1002', text: '楼尾梗', at: NOW - 1 * HOUR },
      ], false),
    },
  })
  const { result } = await runRoundFor({ source, judge: makeJudge(), getConfig: () => ({ ...fixture.config, rootsTarget: 10 }) })

  assert.deepEqual(result.examined.perVideo, [
    { bvid: okVideo.bvid, title: okVideo.title, target: 10, read: 10, status: 'ok' },
    // 楼尾不完整优先于“实读不足”展示：这栋楼根本不能判读。
    { bvid: incompleteVideo.bvid, title: incompleteVideo.title, target: 10, read: 3, status: 'incomplete' },
    { bvid: shortVideo.bvid, title: shortVideo.title, target: 10, read: 3, status: 'short' },
    { bvid: emptyVideo.bvid, title: emptyVideo.title, target: 10, read: 0, status: 'empty' },
  ])
  assert.deepEqual(source.calls.rootTargets, [10, 10, 10, 10], '每视频读取目标来自配置')
  assert.equal(result.skipCounts.incomplete, 1)
  assert.equal(result.skipCounts['no-roots'], 1)
})

test('rootsTarget 配置为 40 时按 40 栋读取并记入覆盖目标', async () => {
  const source = makeSource({
    videos: [VIDEO_A],
    roots: { [VIDEO_A.bvid]: ['8401', '8402'].map(hotRoot) },
  })
  const { result } = await runRoundFor({
    source, judge: makeJudge(), getConfig: () => ({ ...fixture.config, rootsTarget: 40 }),
  })
  assert.deepEqual(source.calls.rootTargets, [40])
  assert.deepEqual(result.examined.perVideo[0], {
    bvid: VIDEO_A.bvid, title: VIDEO_A.title, target: 40, read: 2, status: 'short',
  })
})

test('普通未命中分类：楼尾过旧与常见反应各计 1，模型跳过不混进 #14 的桶', async () => {
  const source = makeSource({
    videos: [VIDEO_A],
    roots: { [VIDEO_A.bvid]: ['8301', '8302', '8303'].map(hotRoot) },
    threads: {
      [`${VIDEO_A.bvid}:8301`]: makeThread('8301', [
        { author: '1001', text: '旧梗', at: NOW - 101 * HOUR },
        { author: '1002', text: '旧梗', at: NOW - 100 * HOUR },
      ]),
      [`${VIDEO_A.bvid}:8302`]: makeThread('8302', [
        { author: '1001', text: '常见梗', at: NOW - 2 * HOUR },
        { author: '1002', text: '常见梗', at: NOW - 1 * HOUR },
      ]),
      [`${VIDEO_A.bvid}:8303`]: makeThread('8303', [
        { author: '1003', text: '模型跳过梗', at: NOW - 2 * HOUR },
        { author: '1004', text: '模型跳过梗', at: NOW - 1 * HOUR },
      ]),
    },
  })
  const judge = makeJudge({
    常见梗: { follow: true, commonReaction: true, reason: '这是常见反应' },
    模型跳过梗: { follow: false, commonReaction: false, reason: '先不接' },
  })
  const { result } = await runRoundFor({ source, judge })

  assert.equal(result.skipCounts['tail-too-old'], 1)
  assert.equal(result.skipCounts['common-reaction'], 1, '常见反应缺少三人证据按硬规则计数')
  assert.equal(result.skipCounts['model-skip'], 1, '只有“模型判断不跟”进 model-skip；常见反应缺证据已在 common-reaction 计数')
  assert.equal(result.modelSkipped.length, 2, '模型跳过仍保留在旧展示字段')
})

test('已参与、预览不足、楼尾转向、同人连发、实际提及不进入候选', async () => {
  const state = history()
  // 只保留本测试要验证的排除记录，避免历史成功/待确认把额度占满而改变结果类型。
  state.successes = []
  state.pending = []
  state.attempted.push({ bvid: VIDEO_A.bvid, rootId: '8101', at: NOW - 1 * HOUR, outcome: 'released' })
  state.pending.push({
    id: 'pending-8102', bvid: VIDEO_A.bvid, aid: VIDEO_A.aid, rootId: '8102',
    link: 'https://example.invalid', text: '待确认', attemptedAt: NOW - 30 * 60_000, expiresAt: NOW + 23 * HOUR,
  })
  const source = makeSource({
    videos: [VIDEO_A],
    roots: {
      [VIDEO_A.bvid]: ['8101', '8102', '8103', '8104', '8105', '8106', '8107', '8108'].map(hotRoot),
    },
    threads: {
      [`${VIDEO_A.bvid}:8103`]: makeThread('8103', [
        { author: '1001', text: '预览梗', at: NOW - 2 * HOUR },
        { author: '1002', text: '预览梗', at: NOW - 1 * HOUR },
      ], false),
      [`${VIDEO_A.bvid}:8104`]: makeThread('8104', [
        { author: '1001', text: '转向梗', at: NOW - 3 * HOUR },
        { author: '1002', text: '转向梗', at: NOW - 2 * HOUR },
        { author: '1003', text: '开始互相攻击', at: NOW - 1 * HOUR },
      ]),
      [`${VIDEO_A.bvid}:8105`]: makeThread('8105', [
        { author: '1001', text: '连发梗', at: NOW - 2 * HOUR },
        { author: '1001', text: '连发梗', at: NOW - 1 * HOUR },
      ]),
      [`${VIDEO_A.bvid}:8106`]: makeThread('8106', [
        { author: fixture.account.uid, text: '参与梗', at: NOW - 2 * HOUR },
        { author: '1002', text: '参与梗', at: NOW - 1 * HOUR },
      ]),
      [`${VIDEO_A.bvid}:8107`]: makeThread('8107', [
        { author: '1001', text: '提及梗', at: NOW - 2 * HOUR },
        { author: '1002', text: '提及梗', at: NOW - 1 * HOUR, hasMention: true },
      ]),
      [`${VIDEO_A.bvid}:8108`]: makeThread('8108', [
        { author: '1001', text: '有效梗', at: NOW - 2 * HOUR },
        { author: '1002', text: '有效梗', at: NOW - 1 * HOUR },
      ]),
    },
  })
  const judge = makeJudge({ 有效梗: { follow: true, commonReaction: false, reason: '可以接' } })
  const { result } = await runRoundFor({ source, judge, state })
  assert.equal(result.outcome, 'would')
  assert.equal(result.chosen.rootId, '8108')
  assert.deepEqual(source.calls.thread, [
    `${VIDEO_A.bvid}:8103`, `${VIDEO_A.bvid}:8104`, `${VIDEO_A.bvid}:8105`,
    `${VIDEO_A.bvid}:8106`, `${VIDEO_A.bvid}:8107`, `${VIDEO_A.bvid}:8108`,
  ])
  assert.equal(judge.calls.length, 1)
  assert.deepEqual(result.examined, { videos: 1, roots: 8, threads: 6, candidates: 1, perVideo: [{ bvid: VIDEO_A.bvid, title: VIDEO_A.title, target: 20, read: 8, status: 'incomplete' }] })
  // 每栋楼只按真实原因入桶：排除记录、楼尾不完整、转向、同人连发、账号已参与、实际提及各 1。
  assert.deepEqual(result.skipCounts, {
    incomplete: 1,
    'tail-too-old': 0,
    'same-author': 1,
    'text-differs': 1,
    'common-reaction': 0,
    'account-participated': 1,
    'already-attempted': 2,
    mention: 1,
    'read-error': 0,
    'no-roots': 0,
    // #16 负责的三类未命中，与 #14 的普通桶共用同一份 skipCounts。
    'model-skip': 0,
    quota: 0,
    'round-limit': 0,
  })
})
