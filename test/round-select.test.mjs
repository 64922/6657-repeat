// 跨视频选楼与多栋只读预览（工单 #16，契约 §4/§5）。
//
// 全部走 runRound 这个公开入口验收：假 source/judge/send、固定时钟，
// 断言用户能看到的拟跟顺序、未选原因与「只读试跑发送数为 0」。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runRound } from '../lib/round.mjs'

const fixture = JSON.parse(readFileSync(new URL('./fixtures/round-readonly.json', import.meta.url), 'utf8'))
const NOW = Date.parse(fixture.nowIso)
const HOUR = 3600_000
const MINUTE = 60_000
const VIDEO_A = fixture.videos.a
const VIDEO_B = fixture.videos.b
// 第三个视频只用于验证「每轮上限 3 栋」；bvid/aid 均为合成占位。
const VIDEO_C = { bvid: 'BV1Cthird01', aid: 770003, title: '合成视频丙', tags: ['玩机器'] }

/** 历史 state 的相对时间物化；每个测试独立克隆，避免共享可变对象。 */
function history() {
  const state = structuredClone(fixture.history)
  state.successes = state.successes.map(({ agoHours, ...item }) => ({ ...item, at: NOW - agoHours * HOUR }))
  state.pending = state.pending.map(({ attemptedAgoHours, expiresInHours, ...item }) => ({
    ...item, attemptedAt: NOW - attemptedAgoHours * HOUR, expiresAt: NOW + expiresInHours * HOUR,
  }))
  return state
}

/** 清空历史成功与待确认：fixture 默认只剩 1 个滚动名额，多栋选题需要更宽的额度。 */
function roomyState() {
  const state = history()
  state.successes = []
  state.pending = []
  return state
}

function withRoundLimit(roundLimit) {
  return { ...fixture.config, roundLimit }
}

const idsOf = (rows) => rows.map((row) => `${row.bvid}:${row.rootId}`)

/** #16 只负责这三个分类键；其余普通未命中键归 #14，合并后共用一个 skipCounts。 */
function assertSkipCounts(result, expected) {
  const counts = result.skipCounts
  assert.deepEqual(
    { 'model-skip': counts['model-skip'], quota: counts.quota, 'round-limit': counts['round-limit'] },
    expected,
  )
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

/** 复读成立的楼：主评论 + 两条不同账号的同文回复；tailAt 为末句时间。 */
function repeatThread(rootId, { rootText = `主楼 ${rootId}`, text = '复读原句', tailAt }) {
  return makeThread(rootId, [
    { author: `root-${rootId}`, text: rootText, at: tailAt - 2 * HOUR },
    { author: `a-${rootId}`, text: ` ${text} `, at: tailAt - HOUR },
    { author: `b-${rootId}`, text, at: tailAt },
  ])
}

/** 合成快照 source：按预置数据返回；三条线各有一栋楼，用于验收顺序与截断。 */
function makeSource({ videos, roots = {}, threads = {} }) {
  const calls = { discover: 0, hotRoots: [], thread: [] }
  return {
    calls,
    async discover() {
      calls.discover += 1
      return { videos, coverage: { searched: videos.length, tagged: videos.length, videos: videos.length } }
    },
    async hotRoots(video) {
      calls.hotRoots.push(video.bvid)
      const list = roots[video.bvid] ?? []
      return { roots: list, coverage: { target: 10, read: list.length } }
    },
    async thread(video, root) {
      const key = `${video.bvid}:${root.id}`
      calls.thread.push(key)
      return threads[key] ?? { entries: [], complete: true, coverage: { replies: 0, read: 0 } }
    },
  }
}

/** 脚本化模型：按主评论原文返回预置判断。 */
function makeJudge(decisions = {}) {
  const judge = async (input) => {
    judge.calls.push(input)
    return decisions[input.root] ?? { follow: false, commonReaction: false, reason: '脚本化判读：未提供决定' }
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
  const persist = async () => { persist.calls.push(1) }
  persist.calls = []
  return persist
}

async function runRoundFor({
  source,
  judge,
  state = roomyState(),
  config = fixture.config,
  send = makeSend(),
  persist = makePersist(),
  mode = 'readonly',
}) {
  const result = await runRound({
    mode,
    now: NOW,
    getConfig: () => config,
    state,
    persist,
    verifyAccount: async () => fixture.account,
    source,
    judge,
    send,
    onProgress: () => {},
  })
  return { result, state, send, persist }
}

/** 三个视频各一栋合格楼：A 最新（1 小时前）、B 次新（2 小时前）、C 第三新（3 小时前）。 */
function tripleSource() {
  const source = makeSource({
    videos: [VIDEO_A, VIDEO_B, VIDEO_C],
    roots: {
      [VIDEO_A.bvid]: [hotRoot('5201')],
      [VIDEO_B.bvid]: [hotRoot('6201')],
      [VIDEO_C.bvid]: [hotRoot('7201')],
    },
    threads: {
      [`${VIDEO_A.bvid}:5201`]: repeatThread('5201', { rootText: '甲主楼', text: '甲复读', tailAt: NOW - HOUR }),
      [`${VIDEO_B.bvid}:6201`]: repeatThread('6201', { rootText: '乙主楼', text: '乙复读', tailAt: NOW - 2 * HOUR }),
      [`${VIDEO_C.bvid}:7201`]: repeatThread('7201', { rootText: '丙主楼', text: '丙复读', tailAt: NOW - 3 * HOUR }),
    },
  })
  const judge = makeJudge({
    甲主楼: { follow: true, commonReaction: false, reason: '甲可以接' },
    乙主楼: { follow: true, commonReaction: false, reason: '乙可以接' },
    丙主楼: { follow: true, commonReaction: false, reason: '丙可以接' },
  })
  return { source, judge }
}

test('跨视频选楼：A 视频两栋最新、B 视频一栋第三新时选 A＋B，同一视频只取一栋', async () => {
  const source = makeSource({
    videos: [VIDEO_A, VIDEO_B],
    roots: { [VIDEO_A.bvid]: [hotRoot('5101'), hotRoot('5102')], [VIDEO_B.bvid]: [hotRoot('6101')] },
    threads: {
      [`${VIDEO_A.bvid}:5101`]: repeatThread('5101', { rootText: '甲最新', text: '最新复读', tailAt: NOW - 10 * MINUTE }),
      [`${VIDEO_A.bvid}:5102`]: repeatThread('5102', { rootText: '甲稍旧', text: '稍旧复读', tailAt: NOW - HOUR }),
      [`${VIDEO_B.bvid}:6101`]: repeatThread('6101', { rootText: '乙第三', text: '第三复读', tailAt: NOW - 2 * HOUR }),
    },
  })
  const judge = makeJudge({
    甲最新: { follow: true, commonReaction: false, reason: '楼尾仍在接同一句' },
    甲稍旧: { follow: true, commonReaction: false, reason: '同视频稍旧' },
    乙第三: { follow: true, commonReaction: false, reason: '跨视频第三新' },
  })
  const { result, send } = await runRoundFor({ source, judge, config: withRoundLimit(2) })

  assert.equal(result.outcome, 'would')
  assert.deepEqual(idsOf(result.picks), [`${VIDEO_A.bvid}:5101`, `${VIDEO_B.bvid}:6101`])
  assert.equal(result.picks[0].reason, '楼尾仍在接同一句')
  // evaluated 按楼尾时间降序，同视频的两栋都保留判读记录。
  assert.deepEqual(result.evaluated.map((item) => item.rootId), ['5101', '5102', '6101'])
  assert.deepEqual(result.notSelected, [
    { bvid: VIDEO_A.bvid, rootId: '5102', reason: '同一视频已有更新的楼尾' },
  ])
  assert.equal(result.chosen.rootId, '5101')
  assert.equal(send.calls.length, 0, '只读试跑永不发送')
})

test('每轮跟楼上限 1/2/3 按楼尾从新到旧截断，未入选楼写明超出每轮上限', async () => {
  for (const limit of [1, 2, 3]) {
    const { source, judge } = tripleSource()
    const { result, send } = await runRoundFor({ source, judge, config: withRoundLimit(limit) })

    assert.equal(result.outcome, 'would')
    assert.equal(result.picks.length, limit, `上限 ${limit} 时应拟跟 ${limit} 栋`)
    assert.deepEqual(result.picks.map((item) => item.rootId), ['5201', '6201', '7201'].slice(0, limit))
    assert.equal(result.notSelected.length, 3 - limit)
    for (const item of result.notSelected) assert.equal(item.reason, '超出每轮上限')
    assertSkipCounts(result, { 'model-skip': 0, quota: 0, 'round-limit': 3 - limit })
    assert.equal(send.calls.length, 0)
  }
})

test('每轮上限受剩余滚动额度约束：剩 1 栋只拟跟一栋，剩 0 栋时 outcome quota 并保留本来会跟的第一栋', async () => {
  // fixture 历史：1 次 2 小时前成功 + 1 栋待确认 → 滚动名额只剩 1。
  const limited = await runRoundFor({ ...tripleSource(), state: history(), config: withRoundLimit(3) })
  assert.equal(limited.result.outcome, 'would')
  assert.deepEqual(idsOf(limited.result.picks), [`${VIDEO_A.bvid}:5201`])
  assert.deepEqual(limited.result.notSelected.map((item) => item.reason), ['剩余额度不足', '剩余额度不足'])
  assertSkipCounts(limited.result, { 'model-skip': 0, quota: 2, 'round-limit': 0 })
  assert.equal(limited.send.calls.length, 0)

  const exhausted = history()
  exhausted.successes = [1, 2, 3].map((hours) => ({
    at: NOW - hours * HOUR, bvid: 'BV1done', rootId: `q${hours}`, rpid: `q${hours}`, link: 'https://example.invalid',
  }))
  exhausted.pending = []
  const empty = await runRoundFor({ ...tripleSource(), state: exhausted, config: withRoundLimit(3) })

  assert.equal(empty.result.outcome, 'quota')
  assert.deepEqual(empty.result.picks, [])
  assert.equal(empty.result.chosen.rootId, '5201', '额度用尽仍保留本来会跟的第一栋')
  assert.equal(empty.result.notSelected.length, 3)
  for (const item of empty.result.notSelected) assert.equal(item.reason, '剩余额度不足')
  assertSkipCounts(empty.result, { 'model-skip': 0, quota: 3, 'round-limit': 0 })
  assert.match(empty.result.reason, /额度/)
  assert.equal(empty.send.calls.length, 0)
})

test('只有一个视频合格时最多拟跟一栋，即使每轮上限为 3', async () => {
  const source = makeSource({
    videos: [VIDEO_A],
    roots: { [VIDEO_A.bvid]: [hotRoot('5301'), hotRoot('5302')] },
    threads: {
      [`${VIDEO_A.bvid}:5301`]: repeatThread('5301', { rootText: '主楼一', text: '同视频新', tailAt: NOW - HOUR }),
      [`${VIDEO_A.bvid}:5302`]: repeatThread('5302', { rootText: '主楼二', text: '同视频旧', tailAt: NOW - 2 * HOUR }),
    },
  })
  const judge = makeJudge({
    主楼一: { follow: true, commonReaction: false, reason: '可接' },
    主楼二: { follow: true, commonReaction: false, reason: '可接' },
  })
  const { result } = await runRoundFor({ source, judge, config: withRoundLimit(3) })

  assert.equal(result.picks.length, 1)
  assert.equal(result.picks[0].rootId, '5301')
  assert.deepEqual(result.notSelected.map((item) => item.reason), ['同一视频已有更新的楼尾'])
})

test('picks、evaluated、notSelected 形状固定，context 取主评论加最近四条回复并截断 500 字', async () => {
  const longRoot = '长'.repeat(600)
  const source = makeSource({
    videos: [VIDEO_A, VIDEO_B],
    roots: { [VIDEO_A.bvid]: [hotRoot('5401')], [VIDEO_B.bvid]: [hotRoot('6401')] },
    threads: {
      [`${VIDEO_A.bvid}:5401`]: makeThread('5401', [
        { author: 'root-a', text: longRoot, at: NOW - 9 * HOUR },
        { author: '3001', text: '早句一', at: NOW - 8 * HOUR },
        { author: '3002', text: '早句二', at: NOW - 7 * HOUR },
        { author: '3003', text: '早句三', at: NOW - 6 * HOUR },
        { author: '3004', text: '早句四', at: NOW - 5 * HOUR },
        { author: '3005', text: '同句', at: NOW - 4 * HOUR },
        { author: '3006', text: '同句', at: NOW - 3 * HOUR },
      ]),
      [`${VIDEO_B.bvid}:6401`]: repeatThread('6401', { rootText: '乙主楼', text: '乙复读', tailAt: NOW - 5 * HOUR }),
    },
  })
  const judge = makeJudge({
    [longRoot]: { follow: true, commonReaction: false, reason: '长楼可接', evidence: ['两条独立账号复读'] },
    乙主楼: { follow: false, commonReaction: false, reason: '楼内已争吵', evidence: ['两家对骂'] },
  })
  const { result } = await runRoundFor({ source, judge, config: withRoundLimit(2) })

  assert.equal(result.outcome, 'would')
  assert.equal(result.picks.length, 1)
  const [record] = result.evaluated
  assert.deepEqual(Object.keys(record).sort(), [
    'aid', 'author', 'bvid', 'context', 'decision', 'evidence', 'lastAt', 'link',
    'place', 'reason', 'rootId', 'rootText', 'status', 'text',
  ])
  assert.deepEqual(Object.keys(result.picks[0]).sort(), [
    'aid', 'author', 'bvid', 'evidence', 'lastAt', 'link', 'place', 'reason', 'rootId', 'rootText', 'text',
  ])
  assert.deepEqual(Object.keys(result.notSelected[0]).sort(), ['bvid', 'reason', 'rootId'])
  assert.equal(record.rootText, longRoot, 'rootText 保留完整原文，供页面展示原楼')
  assert.equal(record.text, '同句')
  assert.equal(record.author, '3006')
  assert.equal(record.lastAt, NOW - 3 * HOUR)
  assert.equal(record.decision, 'follow')
  assert.equal(record.status, 'candidate')
  assert.equal(record.place, 1)
  assert.equal(record.context.length, 5)
  assert.deepEqual(record.context.map((item) => item.author), ['root-a', '3003', '3004', '3005', '3006'])
  assert.deepEqual(Object.keys(record.context[0]).sort(), ['at', 'author', 'text'])
  assert.equal(record.context[0].text, '长'.repeat(500), 'context 文本截断到 500 字符')
  // 未选楼保留模型理由，skipCounts 记入 model-skip。
  assert.deepEqual(result.notSelected, [
    { bvid: VIDEO_B.bvid, rootId: '6401', reason: '模型跳过：楼内已争吵' },
  ])
  assert.equal(result.evaluated[1].decision, 'skip')
  assert.equal(result.evaluated[1].status, 'skipped')
  assertSkipCounts(result, { 'model-skip': 1, quota: 0, 'round-limit': 0 })
  assert.deepEqual(result.modelSkipped.map((item) => item.rootId), ['6401'])
})

test('楼尾末句时间并列时按 bvid 升序稳定排序', async () => {
  const tailAt = NOW - HOUR
  const source = makeSource({
    videos: [VIDEO_A, VIDEO_B],
    roots: { [VIDEO_A.bvid]: [hotRoot('5501')], [VIDEO_B.bvid]: [hotRoot('6501')] },
    threads: {
      [`${VIDEO_A.bvid}:5501`]: repeatThread('5501', { rootText: '甲主楼', text: '同秒复读', tailAt }),
      [`${VIDEO_B.bvid}:6501`]: repeatThread('6501', { rootText: '乙主楼', text: '同秒复读', tailAt }),
    },
  })
  const judge = makeJudge({
    甲主楼: { follow: true, commonReaction: false, reason: '可接' },
    乙主楼: { follow: true, commonReaction: false, reason: '可接' },
  })
  const { result } = await runRoundFor({ source, judge, config: withRoundLimit(2) })

  // 'BV1T…' < 'BV1Z…'，所以 B 视频排在 A 前面；place 是全局候选顺序。
  assert.deepEqual(idsOf(result.picks), [`${VIDEO_B.bvid}:6501`, `${VIDEO_A.bvid}:5501`])
  assert.deepEqual(result.picks.map((item) => item.place), [1, 2])
})

test('自动轮按拟跟顺序逐栋发送：第二栋也发送并各自记录回执', async () => {
  const source = makeSource({
    videos: [VIDEO_A, VIDEO_B],
    roots: { [VIDEO_A.bvid]: [hotRoot('5101')], [VIDEO_B.bvid]: [hotRoot('6101')] },
    threads: {
      [`${VIDEO_A.bvid}:5101`]: repeatThread('5101', { rootText: '甲最新', text: '最新复读', tailAt: NOW - HOUR }),
      [`${VIDEO_B.bvid}:6101`]: repeatThread('6101', { rootText: '乙第三', text: '第三复读', tailAt: NOW - 2 * HOUR }),
    },
  })
  const judge = makeJudge({
    甲最新: { follow: true, commonReaction: false, reason: '可接' },
    乙第三: { follow: true, commonReaction: false, reason: '可接' },
  })
  const run = await runRoundFor({ source, judge, config: withRoundLimit(2), mode: 'auto' })

  assert.equal(run.result.outcome, 'chosen')
  assert.deepEqual(idsOf(run.result.picks), [`${VIDEO_A.bvid}:5101`, `${VIDEO_B.bvid}:6101`])
  assert.equal(run.send.calls.length, 2, '按拟跟顺序逐栋发送（#18）')
  assert.deepEqual(run.send.calls.map((call) => String(call.root.id)), ['5101', '6101'])
  assert.deepEqual(run.result.sends.map((item) => item.status), ['sent', 'sent'])
  assert.equal(run.result.chosen.rootId, '5101')
  assert.equal(run.result.evaluated.find((item) => item.rootId === '5101').status, 'sent')
  assert.equal(run.result.evaluated.find((item) => item.rootId === '6101').status, 'sent')
})
