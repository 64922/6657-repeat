// 工单 #18：按拟跟顺序逐栋复核与发送（契约 §6）。
//
// 全部走 runRound 这个公开入口：假 source/judge/send、固定时钟。发送只落到假函数，
// 每个用例都断言 send 的实际调用次数，确保公开发送数为 0。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runRound } from '../lib/round.mjs'
import { emptyState, quotaOf } from '../lib/state.mjs'

const NOW = Date.parse('2026-12-04T12:00:00.000Z')
const HOUR = 3600_000
const MINUTE = 60_000
const ACCOUNT = { ok: true, uid: '10001', nickname: '合成专用号' }
const TEXT = '原句 [doge]，接！'
const CONFIG = { autoEnabled: true, intervalHours: 6, dailyLimit: 3, lookbackHours: 72, roundLimit: 3 }

// 三个视频各一栋楼：楼尾从新到旧为甲 > 乙 > 丙，因此拟跟顺序固定是 5101、6101、7101。
const VIDEOS = [
  { bvid: 'BV1seqA', aid: 8801, title: '合成视频甲', tags: ['玩机器', 'CS2'] },
  { bvid: 'BV1seqB', aid: 8802, title: '合成视频乙', tags: ['玩机器', 'CS2'] },
  { bvid: 'BV1seqC', aid: 8803, title: '合成视频丙', tags: ['玩机器', 'CS2'] },
]
const ROOTS = ['5101', '6101', '7101']
const keyOf = (video, rootId) => `${video.bvid}:${rootId}`

function makeThread(rootId, text, tailAt) {
  return {
    entries: [
      { id: String(rootId), rootId: '0', author: `root-${rootId}`, text: `主楼 ${rootId}`, at: tailAt - 2 * HOUR, hasMention: false },
      { id: `${rootId}-1`, rootId: String(rootId), author: `a-${rootId}`, text: ` ${text} `, at: tailAt - HOUR, hasMention: false },
      { id: `${rootId}-2`, rootId: String(rootId), author: `b-${rootId}`, text, at: tailAt, hasMention: false },
    ],
    complete: true,
    coverage: { replies: 2, read: 2 },
  }
}

function defaultThreads() {
  return {
    [keyOf(VIDEOS[0], ROOTS[0])]: makeThread(ROOTS[0], '甲复读', NOW - HOUR),
    [keyOf(VIDEOS[1], ROOTS[1])]: makeThread(ROOTS[1], '乙复读', NOW - 2 * HOUR),
    [keyOf(VIDEOS[2], ROOTS[2])]: makeThread(ROOTS[2], '丙复读', NOW - 3 * HOUR),
  }
}

/**
 * 合成 source：threads 的每一项可以是线程本身，也可以是 { first, next }。
 * first/next 用来模拟「发送前重读楼尾」时平台侧刚好发生了变化。
 */
function makeSource(threads = defaultThreads()) {
  const calls = { discover: 0, hotRoots: [], thread: [] }
  return {
    calls,
    threads,
    async discover() {
      calls.discover += 1
      return { videos: VIDEOS, coverage: { searched: 3, tagged: 3, videos: 3 } }
    },
    async hotRoots(video) {
      calls.hotRoots.push(video.bvid)
      const rootId = ROOTS[VIDEOS.findIndex((item) => item.bvid === video.bvid)]
      return {
        roots: [{ id: rootId, rootId: '0', author: `root-${rootId}`, text: `主楼 ${rootId}`, at: NOW - 4 * HOUR, hasMention: false }],
        coverage: { target: 10, read: 1 },
      }
    },
    async thread(video, root) {
      const key = keyOf(video, root.id)
      calls.thread.push(key)
      const spec = threads[key]
      if (!spec) return { entries: [], complete: true, coverage: { replies: 0, read: 0 } }
      if (spec.first || spec.next) {
        const count = calls.thread.filter((item) => item === key).length
        return count === 1 ? spec.first : spec.next
      }
      return spec
    },
  }
}

function makeJudge() {
  const judge = async (input) => {
    judge.calls.push(input)
    return { follow: true, commonReaction: false, reason: '楼尾仍在接同一句' }
  }
  judge.calls = []
  return judge
}

function makeState() {
  const state = emptyState()
  state.login = { boundUid: ACCOUNT.uid, nickname: ACCOUNT.nickname, lastVerifiedAt: NOW - HOUR, status: 'ok' }
  return state
}

/** 假 send：按调用顺序取预置回执；每次调用都记录在 send.calls。 */
function makeSend(receipts) {
  const send = async (input) => {
    send.calls.push(input)
    const receipt = receipts[send.calls.length - 1]
    if (!receipt) throw new Error(`缺少第 ${send.calls.length} 次发送的预置回执`)
    return typeof receipt === 'function' ? receipt(input) : receipt
  }
  send.calls = []
  return send
}

async function runOnce({
  state = makeState(),
  source = makeSource(),
  judge = makeJudge(),
  receipts = [{ status: 'sent', rpid: 'rpid-5101', at: NOW }],
  send,
  getConfig = () => CONFIG,
  verifyAccount = async () => ACCOUNT,
} = {}) {
  const events = []
  const persistCalls = []
  const sendFn = send ?? makeSend(receipts)
  const result = await runRound({
    mode: 'auto',
    now: NOW,
    getConfig,
    state,
    persist: async (snapshot) => {
      events.push('persist')
      persistCalls.push(structuredClone(snapshot))
    },
    verifyAccount,
    source,
    judge,
    send: async (input) => {
      events.push('send')
      return sendFn(input)
    },
    onProgress: () => {},
  })
  return { result, state, send: sendFn, events, persistCalls }
}

const timeoutError = { kind: 'unknown', code: 'TIMEOUT', message: '请求超时', at: NOW }

test('第一栋成功、第二栋回执未知：第三栋不发送，逐栋 sends 与最后回执正确', async () => {
  const source = makeSource()
  const run = await runOnce({
    source,
    receipts: [{ status: 'sent', rpid: 'rpid-5101', at: NOW }, { status: 'unknown', at: NOW, error: timeoutError }],
  })
  const { result, state, send } = run

  assert.equal(result.outcome, 'chosen')
  assert.equal(result.chosen.rootId, '5101', 'chosen 恒为本轮排序第一的楼')
  assert.deepEqual(result.sends, [
    { bvid: VIDEOS[0].bvid, rootId: '5101', status: 'sent', rpid: 'rpid-5101', at: NOW, error: null },
    { bvid: VIDEOS[1].bvid, rootId: '6101', status: 'unknown', rpid: null, at: NOW, error: timeoutError },
  ])
  assert.deepEqual(result.send, { status: 'unknown', at: NOW }, '第二轮回执是最后一条发送结果')
  assert.deepEqual(send.calls.map((call) => String(call.root.id)), ['5101', '6101'])
  assert.equal(result.evaluated.find((item) => item.rootId === '5101').status, 'sent')
  assert.equal(result.evaluated.find((item) => item.rootId === '6101').status, 'pending')
  assert.equal(result.evaluated.find((item) => item.rootId === '7101').status, 'candidate', '第三栋没有发送也不改状态')

  // 第三栋没有被重读：首轮读到一次后，因为待确认结束本轮而不再进入复核。
  assert.equal(source.calls.thread.filter((key) => key.endsWith(':7101')).length, 1)
  assert.deepEqual(state.pending.map((item) => item.rootId), ['6101'])
  assert.deepEqual(state.successes.map((item) => item.rootId), ['5101'])
  assert.deepEqual(quotaOf(state, NOW, 3), { limit: 3, used: 1, pending: 1, remaining: 1, windowHours: 24 })

  // 每栋发送前先落盘 pending：第 1 次与第 3 次 persist 分别是两栋的待确认快照。
  assert.equal(run.persistCalls[0].pending[0].rootId, '5101')
  assert.equal(run.persistCalls[2].pending[0].rootId, '6101')
  assert.deepEqual(run.events, ['persist', 'send', 'persist', 'persist', 'send', 'persist'])
})

test('第一栋明确失败（无等待时长）后继续第二栋并发送成功', async () => {
  const sendError = { kind: 'rate-limit', code: -509, message: '请求过于频繁', at: NOW }
  const run = await runOnce({
    receipts: [{ status: 'failed', error: sendError }, { status: 'sent', rpid: 'rpid-6101', at: NOW }],
    // 本用例只关心「失败后继续下一栋」：每轮上限 2 让候选正好是两栋。
    getConfig: () => ({ ...CONFIG, roundLimit: 2 }),
  })
  const { result, state, send } = run

  assert.equal(result.outcome, 'chosen')
  assert.equal(result.chosen.rootId, '5101')
  assert.deepEqual(result.sends.map((item) => item.status), ['failed', 'sent'])
  assert.deepEqual(result.sends[0].error, sendError)
  assert.deepEqual(result.send, { status: 'sent', rpid: 'rpid-6101', at: NOW })
  assert.equal(send.calls.length, 2)
  assert.match(result.reason, /-509/)
  assert.match(result.reason, /已跟楼/)
  assert.equal(result.evaluated.find((item) => item.rootId === '5101').status, 'failed')
  assert.equal(result.evaluated.find((item) => item.rootId === '6101').status, 'sent')
  assert.deepEqual(
    state.attempted.filter((item) => item.rootId === '5101'),
    [{ bvid: VIDEOS[0].bvid, rootId: '5101', at: NOW, outcome: 'failed' }],
  )
  assert.deepEqual(state.successes.map((item) => item.rootId), ['6101'])
})

test('第二栋发送前楼尾转向：第二栋及其后候选都不发送，第一栋成功保留', async () => {
  const source = makeSource()
  const good = source.threads[keyOf(VIDEOS[1], '6101')]
  // 重读时楼尾多了一条不同内容的新回复：最近两句不再复读。
  const changed = structuredClone(good)
  changed.entries.push({
    id: '6101-3', rootId: '6101', author: 'c-6101', text: '开始互相攻击', at: NOW - 10 * MINUTE, hasMention: false,
  })
  source.threads[keyOf(VIDEOS[1], '6101')] = { first: good, next: changed }
  const run = await runOnce({ source, receipts: [{ status: 'sent', rpid: 'rpid-5101', at: NOW }] })
  const { result, state, send } = run

  assert.equal(result.outcome, 'chosen')
  assert.equal(result.chosen.rootId, '5101')
  assert.equal(send.calls.length, 1, '第二栋复核失败后不再发送')
  assert.equal(result.sends.length, 1)
  assert.match(result.reason, /楼尾已变化/)
  assert.deepEqual(
    result.notSelected.filter((item) => item.reason === '发送前复核未通过').map((item) => item.rootId),
    ['6101', '7101'],
  )
  assert.equal(result.evaluated.find((item) => item.rootId === '6101').status, 'skipped')
  assert.equal(source.calls.thread.filter((key) => key.endsWith(':7101')).length, 1, '第三栋不再复核')
  assert.deepEqual(state.successes.map((item) => item.rootId), ['5101'])
  assert.deepEqual(state.pending, [])
})

test('第一栋发送后关闭自动跟楼：后续候选都不发送，结果保留第一栋', async () => {
  let closed = false
  const send = async (input) => {
    send.calls.push(input)
    closed = true
    return { status: 'sent', rpid: 'rpid-5101', at: NOW }
  }
  send.calls = []
  const run = await runOnce({ send, getConfig: () => ({ ...CONFIG, autoEnabled: !closed }) })
  const { result, state } = run

  assert.equal(result.outcome, 'chosen')
  assert.equal(result.chosen.rootId, '5101')
  assert.equal(send.calls.length, 1)
  assert.match(result.reason, /自动跟楼已关闭/)
  assert.deepEqual(
    result.notSelected.filter((item) => item.reason === '发送前复核未通过').map((item) => item.rootId),
    ['6101', '7101'],
  )
  assert.deepEqual(state.successes.map((item) => item.rootId), ['5101'])
})

test('第二栋发送前换号：outcome 仍是 chosen，error 保留供暂停，第一栋结果完整', async () => {
  let verifyCalls = 0
  const verifyAccount = async () => {
    verifyCalls += 1
    // 第 1 次是运行开始，第 2 次复核第一栋，第 3 次复核第二栋。
    return verifyCalls >= 3 ? { ok: true, uid: '999999', nickname: '别的号' } : ACCOUNT
  }
  const run = await runOnce({ verifyAccount })
  const { result, state } = run

  // 契约 §6：有任一 sent ⇒ chosen。error 只用于 engine 判定暂停（pauseFromResult 读 error），
  // 不能把已成功的轮次打成 error；逐栋 sends 与 successes 原样保留。
  assert.equal(result.outcome, 'chosen')
  assert.equal(result.error.code, 'ACCOUNT_CHANGED')
  assert.match(result.reason, /已跟楼/)
  assert.match(result.reason, /登录账号与运行开始时不一致/)
  assert.deepEqual(result.sends, [
    { bvid: VIDEOS[0].bvid, rootId: '5101', status: 'sent', rpid: 'rpid-5101', at: NOW, error: null },
  ])
  assert.equal(result.chosen.rootId, '5101')
  assert.equal(run.send.calls.length, 1)
  assert.deepEqual(state.successes.map((item) => item.rootId), ['5101'])
  assert.deepEqual(state.pending, [])
})

test('运行中收紧额度：下一栋起不再发送，未发楼按剩余额度记入未选且只计数一次', async () => {
  let tightened = false
  const send = async (input) => {
    send.calls.push(input)
    tightened = true
    return { status: 'sent', rpid: 'rpid-5101', at: NOW }
  }
  send.calls = []
  const run = await runOnce({ send, getConfig: () => ({ ...CONFIG, dailyLimit: tightened ? 1 : 3 }) })
  const { result, state } = run

  assert.equal(result.outcome, 'chosen')
  assert.equal(result.chosen.rootId, '5101')
  assert.equal(send.calls.length, 1)
  assert.match(result.reason, /额度/)
  const unsent = result.notSelected.filter((item) => item.reason === '剩余额度不足')
  assert.deepEqual(unsent.map((item) => item.rootId), ['6101', '7101'])
  // buildSelection 在开始时额度充足（quota=0）；中途收紧只为两栋未发楼各计一次。
  assert.equal(result.skipCounts.quota, 2)
  assert.deepEqual(quotaOf(state, NOW, 3), { limit: 3, used: 1, pending: 0, remaining: 2, windowHours: 24 })
})

test('运行中收紧每轮上限：下一栋起不再发送，未发楼按超出上限记入未选', async () => {
  let tightened = false
  const send = async (input) => {
    send.calls.push(input)
    tightened = true
    return { status: 'sent', rpid: 'rpid-5101', at: NOW }
  }
  send.calls = []
  const run = await runOnce({ send, getConfig: () => ({ ...CONFIG, roundLimit: tightened ? 1 : 3 }) })
  const { result } = run

  assert.equal(result.outcome, 'chosen')
  assert.equal(send.calls.length, 1)
  assert.deepEqual(
    result.notSelected.filter((item) => item.reason === '超出每轮上限').map((item) => item.rootId),
    ['6101', '7101'],
  )
  assert.equal(result.skipCounts['round-limit'], 2)
})
