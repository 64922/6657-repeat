// 审查修复的回归测试（合成数据）：每视频覆盖数（ADR 0001）、发送失败后的平台等待、
// 发送前暂停复核、模型证据落结果。全部假 source/judge/send、固定时钟，不联网不发送。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runRound } from '../lib/round.mjs'
import { emptyState, toResultView } from '../lib/state.mjs'

const NOW = Date.parse('2026-12-03T12:00:00.000Z')
const HOUR = 3600_000
const CONFIG = { intervalHours: 6, dailyLimit: 3, lookbackHours: 72, autoEnabled: true }
const ACCOUNT = { ok: true, uid: '10001', nickname: '专用号' }
const TEXT = '原句 [doge]，接！'

function makeVideo(index) {
  return { bvid: `BV1review${index}`, aid: 1000 + index, title: `合成视频 ${index}`, tags: ['玩机器'] }
}

function makeState() {
  const state = emptyState()
  state.login = { boundUid: ACCOUNT.uid, nickname: ACCOUNT.nickname, lastVerifiedAt: NOW - HOUR, status: 'ok' }
  return state
}

function makeThread(rootId, lines, complete = true) {
  return {
    entries: lines.map((line, index) => ({
      id: index === 0 ? String(rootId) : `${rootId}-${index}`,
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

/** 复读成立的一栋楼：主评论 + 两个不同账号的相同末句。 */
function repeatThread(rootId, text = TEXT) {
  return makeThread(rootId, [
    { author: 'root-author', text: `主楼：${text}`, at: NOW - 3 * HOUR },
    { author: '2001', text: ` ${text} `, at: NOW - 2 * HOUR },
    { author: '2002', text, at: NOW - HOUR },
  ])
}

function hotRoot(rootId, text = '主楼') {
  return { id: rootId, rootId: '0', author: 'root-author', text, at: NOW - 3 * HOUR, hasMention: false }
}

function makeSource({ videos, roots = () => [], threads = {}, coverage = () => ({}) }) {
  return {
    async discover() {
      return { videos, coverage: { searched: videos.length, tagged: videos.length, videos: videos.length } }
    },
    async hotRoots(video) {
      const list = roots(video)
      return { roots: list, coverage: { target: 10, read: list.length, ...coverage(video) } }
    },
    async thread(video, root) {
      return threads[`${video.bvid}:${root.id}`] ?? repeatThread(root.id)
    },
  }
}

function makeJudge(decision = {}) {
  const judge = async (input) => {
    judge.calls.push(input)
    const picked = typeof decision === 'function' ? decision(input) : decision
    return { follow: true, commonReaction: false, reason: '合成判读：复读成立', ...picked }
  }
  judge.calls = []
  return judge
}

function makePersist() {
  const persist = async (state) => { persist.calls.push(structuredClone(state)) }
  persist.calls = []
  return persist
}

async function run({
  mode = 'readonly',
  state = makeState(),
  source,
  judge,
  send,
  persist = makePersist(),
  getConfig = () => CONFIG,
  verifyAccount = async () => ACCOUNT,
} = {}) {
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
    onProgress: () => {},
  })
  return { result, state, persist }
}

test('每个视频的主楼覆盖数记入 examined.perVideo，最多保留 20 条', async () => {
  const videos = Array.from({ length: 21 }, (_, index) => makeVideo(index))
  const source = makeSource({
    videos,
    // 第 N 个视频的读取数用 bvid 末尾数字区分；覆盖值必须来自 source.hotRoots。
    coverage: (video) => ({ inSource: true, read: Number(video.bvid.slice(-1)) }),
  })
  const { result } = await run({ source, judge: makeJudge() })

  assert.equal(result.outcome, 'none')
  assert.equal(result.examined.videos, 21)
  assert.equal(result.examined.perVideo.length, 20, 'perVideo 最多 20 条')
  assert.deepEqual(result.examined.perVideo[0], {
    bvid: 'BV1review0', title: '合成视频 0', target: 10, read: 0, status: 'empty',
  })
  assert.deepEqual(result.examined.perVideo[1], {
    bvid: 'BV1review1', title: '合成视频 1', target: 10, read: 1, status: 'short',
  })
  assert.equal(result.examined.perVideo[19].bvid, 'BV1review19')

  // 展示视图保留每视频覆盖；旧结果缺字段时补空数组，客户端不用判 undefined。
  assert.deepEqual(toResultView(result).examined.perVideo, result.examined.perVideo)
  const legacy = toResultView({ mode: 'readonly', examined: { videos: 1, roots: 0, threads: 0, candidates: 0 } })
  assert.deepEqual(legacy.examined.perVideo, [])
})

test('发送失败且平台给出等待时长：写 auto.notBefore、落盘，reason 说明等待', async () => {
  const video = makeVideo(1)
  const source = makeSource({
    videos: [video],
    roots: () => [hotRoot('6001')],
    threads: { [`${video.bvid}:6001`]: repeatThread('6001') },
  })
  const state = makeState()
  const persist = makePersist()
  const sendError = { kind: 'rate-limit', code: -509, message: '请求过于频繁', at: NOW, retryAfterMs: 3000 }
  const { result } = await run({
    mode: 'auto',
    state,
    source,
    judge: makeJudge(),
    persist,
    send: async () => ({ status: 'failed', error: sendError }),
  })

  assert.equal(result.outcome, 'none')
  assert.equal(result.send.status, 'failed')
  assert.equal(state.auto.notBefore, NOW + 3000)
  assert.match(result.reason, /平台要求等待/)
  assert.match(result.reason, /3 秒/)
  // 释放名额与平台等待必须在同一次落盘里可见。
  const saved = persist.calls.at(-1)
  assert.equal(saved.auto.notBefore, NOW + 3000)
  assert.deepEqual(saved.pending, [])
  assert.equal(saved.attempted.at(-1).outcome, 'released')
})

test('运行中 maintain 置暂停：写 pending 前复核，0 次发送且 reason 写暂停原因', async () => {
  const video = makeVideo(2)
  const source = makeSource({
    videos: [video],
    roots: () => [hotRoot('6101')],
    threads: { [`${video.bvid}:6101`]: repeatThread('6101') },
  })
  const state = makeState()
  const persist = makePersist()
  const sendCalls = []
  let verifyCalls = 0
  const verifyAccount = async () => {
    verifyCalls += 1
    // 第二轮核验发生在发送前；期间 maintain 已判定需要人工验证。
    if (verifyCalls === 2) state.auto.paused = { kind: 'verification', reason: '需要人工验证', at: NOW }
    return ACCOUNT
  }
  const { result } = await run({
    mode: 'auto',
    state,
    source,
    judge: makeJudge(),
    persist,
    verifyAccount,
    send: async (input) => {
      sendCalls.push(input)
      return { status: 'sent', rpid: '1', at: NOW }
    },
  })

  assert.equal(result.outcome, 'none')
  // 契约 §4：chosen 表示本轮排序第一的楼，暂停未发送也不改口径。
  assert.equal(result.chosen.rootId, '6101')
  assert.match(result.reason, /已暂停/)
  assert.match(result.reason, /需要人工验证/)
  assert.equal(sendCalls.length, 0)
  assert.deepEqual(state.pending, [])
  assert.deepEqual(state.auto.paused, { kind: 'verification', reason: '需要人工验证', at: NOW })
  assert.equal(persist.calls.length, 0)
})

test('模型证据保存到 chosen 与 modelSkipped，并由结果视图保留', async () => {
  const video = makeVideo(3)
  const source = makeSource({
    videos: [video],
    roots: () => [hotRoot('7001', '跟这句'), hotRoot('7002', '跳过这句')],
    threads: {
      [`${video.bvid}:7001`]: repeatThread('7001', '跟这句'),
      [`${video.bvid}:7002`]: repeatThread('7002', '跳过这句'),
    },
  })
  const judge = makeJudge((input) => (input.root.includes('跟这句')
    ? { follow: true, reason: '复读成立', evidence: ['两条独立账号复读', 42, '', '楼内无攻击'] }
    : { follow: false, reason: '有人身攻击', evidence: ['回复里点名辱骂'] }))
  const { result } = await run({ source, judge })

  assert.equal(result.outcome, 'would')
  assert.deepEqual(result.chosen.evidence, ['两条独立账号复读', '楼内无攻击'])
  assert.equal(result.modelSkipped.length, 1)
  assert.deepEqual(result.modelSkipped[0].evidence, ['回复里点名辱骂'])

  const view = toResultView(result)
  assert.deepEqual(view.chosen.evidence, result.chosen.evidence)
  assert.deepEqual(view.modelSkipped[0].evidence, ['回复里点名辱骂'])
})
