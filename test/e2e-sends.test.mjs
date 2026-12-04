// 工单 #18：逐栋发送的端到端验收。
//
// 走真实的 lib/engine.mjs → lib/round.mjs → lib/auto-follow.mjs → lib/state.mjs 落盘链路，
// 只替换外部世界：假 source/judge/send、固定时钟、临时状态文件。每次「重启」都重新读
// state.json 并新建 engine；绝不联网、不发送任何真实评论。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createEngine } from '../lib/engine.mjs'
import { readJson, writeJsonAtomic } from '../lib/home.mjs'
import { runRound } from '../lib/round.mjs'
import { emptyState, normalizeState } from '../lib/state.mjs'

const NOW = Date.parse('2026-12-04T12:00:00.000Z')
const HOUR = 3600_000
const UID = '10001'
const NICK = '合成专用号'
const TEXT = '原句 [doge]，接！'
const CONFIG = { autoEnabled: true, intervalHours: 6, dailyLimit: 3, lookbackHours: 72, roundLimit: 3 }

// 三个视频各一栋楼：楼尾从新到旧为甲 > 乙 > 丙，拟跟顺序固定是 5001、6001、7001。
const VIDEOS = [
  { bvid: 'BV1sendA', aid: 9901, title: '【玩机器】合成样本甲', tags: ['玩机器', 'CS2'] },
  { bvid: 'BV1sendB', aid: 9902, title: '【玩机器】合成样本乙', tags: ['玩机器', 'CS2'] },
  { bvid: 'BV1sendC', aid: 9903, title: '【玩机器】合成样本丙', tags: ['玩机器', 'CS2'] },
]
const ROOT_OF = { [VIDEOS[0].bvid]: '5001', [VIDEOS[1].bvid]: '6001', [VIDEOS[2].bvid]: '7001' }

function threadEntries(rootId, text, tailAt) {
  return [
    { id: rootId, rootId: '0', author: `root-${rootId}`, text: `主楼 ${rootId}`, at: tailAt - 2 * HOUR, hasMention: false },
    { id: `${rootId}-1`, rootId, author: `a-${rootId}`, text: ` ${text} `, at: tailAt - HOUR, hasMention: false },
    { id: `${rootId}-2`, rootId, author: `b-${rootId}`, text, at: tailAt, hasMention: false },
  ]
}

function makeWorld(clock) {
  return {
    clock,
    account: { ok: true, uid: UID, nickname: NICK },
    videos: structuredClone(VIDEOS),
    threads: {
      5001: threadEntries('5001', '甲复读', NOW - HOUR),
      6001: threadEntries('6001', '乙复读', NOW - 2 * HOUR),
      7001: threadEntries('7001', '丙复读', NOW - 3 * HOUR),
    },
    reads: {},
    sends: [],
    receipts: [],
  }
}

function depsOf(world) {
  return {
    async verifyAccount() {
      return structuredClone(world.account)
    },
    source: {
      async discover() {
        return { videos: structuredClone(world.videos), coverage: { searched: 1, tagged: 1, videos: world.videos.length } }
      },
      async hotRoots(video) {
        const rootId = ROOT_OF[video.bvid]
        return {
          roots: [{
            id: rootId, rootId: '0', author: `root-${rootId}`, text: `主楼 ${rootId}`, at: NOW - 4 * HOUR, hasMention: false,
          }],
          coverage: { target: 10, read: 1 },
        }
      },
      async thread(video, root) {
        world.reads[root.id] = (world.reads[root.id] ?? 0) + 1
        return { entries: structuredClone(world.threads[root.id]), complete: true, coverage: { replies: 2, read: 2 } }
      },
    },
    async judge() {
      return { follow: true, commonReaction: false, reason: '合成判读：楼尾复读成立' }
    },
    async send({ video, root, text }) {
      world.sends.push({ bvid: video.bvid, rootId: String(root.id), text, at: world.clock.current })
      const receipt = world.receipts.shift()
      return receipt ? structuredClone(receipt) : { status: 'sent', rpid: `rpid-${root.id}`, at: world.clock.current }
    },
  }
}

/** 每次调用等价于「新进程」：重新读 state.json、新建 engine；世界状态保留。 */
function openProcess({ file, world }) {
  const state = normalizeState(readJson(file, emptyState()))
  const engine = createEngine({
    getConfig: () => CONFIG,
    state,
    persist: async (snapshot) => writeJsonAtomic(file, snapshot),
    makeDeps: async () => depsOf(world),
    runRound,
    maintainPending: async () => ({ confirmed: [], released: [], errors: [] }),
    now: () => world.clock.current,
  })
  return { engine, state }
}

function seedState(file) {
  const state = emptyState()
  state.login = { boundUid: UID, nickname: NICK, lastVerifiedAt: NOW - HOUR, status: 'ok' }
  state.auto = { lastCheckStartedAt: NOW - 6 * HOUR, nextDueAt: null, paused: null, notBefore: null, lastOutcome: null }
  writeJsonAtomic(file, state)
  return state
}

function tempFile(t) {
  const dir = mkdtempSync(join(tmpdir(), 'repeat-sends-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return join(dir, 'state.json')
}

test('第一栋成功、第二栋回执未知：第三栋不发送，lastAuto.send 是第二条', async (t) => {
  const file = tempFile(t)
  const clock = { current: NOW }
  seedState(file)
  const world = makeWorld(clock)
  world.receipts = [
    { status: 'sent', rpid: 'rpid-A', at: NOW },
    { status: 'unknown', at: NOW },
  ]
  const { engine } = openProcess({ file, world })

  const result = await engine.start('auto', { wait: true })

  assert.equal(result.outcome, 'chosen')
  assert.deepEqual(result.sends.map((item) => item.status), ['sent', 'unknown'])
  assert.deepEqual(world.sends.map((item) => item.rootId), ['5001', '6001'])
  assert.equal(world.reads['7001'], 1, '第三栋只被首轮读到，没有进入发送前复核')

  const saved = normalizeState(readJson(file, null))
  assert.deepEqual(saved.results.lastAuto.sends, result.sends)
  assert.deepEqual(saved.results.lastAuto.send, { status: 'unknown', at: NOW }, 'lastAuto.send 取第二条回执')
  assert.deepEqual(saved.successes.map((item) => item.rootId), ['5001'])
  assert.equal(saved.results.lastSuccess.rootId, '5001')
  assert.deepEqual(saved.pending.map((item) => item.rootId), ['6001'])
})

test('第二栋明确失败带等待时长：本轮停止、写 notBefore，后续运行等够时间才发第三栋', async (t) => {
  const file = tempFile(t)
  const clock = { current: NOW }
  seedState(file)
  const world = makeWorld(clock)
  world.receipts = [
    { status: 'sent', rpid: 'rpid-A', at: NOW },
    {
      status: 'failed',
      error: { kind: 'rate-limit', code: -509, message: '请求过于频繁', at: NOW, retryAfterMs: 90_000 },
    },
  ]
  const { engine } = openProcess({ file, world })

  const result = await engine.start('auto', { wait: true })

  assert.equal(result.outcome, 'chosen', '第一栋已成功，本轮仍是已跟楼')
  assert.deepEqual(world.sends.map((item) => item.rootId), ['5001', '6001'])
  assert.equal(result.send.status, 'failed')
  assert.match(result.reason, /平台要求等待/)

  const saved = normalizeState(readJson(file, null))
  assert.equal(saved.auto.notBefore, NOW + 90_000)
  assert.equal(saved.results.lastAuto.sends.length, 2)

  // 等待时刻之前，人工「立即检查」与定时通道都被挡住（engine 既有门禁，新循环不能绕过）。
  const due = engine.checkDue(NOW)
  assert.equal(due.started, false, '定时通道同样被平台等待挡住')
  const denied = engine.start('auto')
  assert.equal(denied.started, false)
  assert.match(denied.error, /平台要求等待至/)
  assert.equal(world.sends.length, 2)

  // 等待结束后才补发第三栋。
  clock.current = NOW + 90_000
  const next = await engine.start('auto', { wait: true })
  assert.equal(next.outcome, 'chosen')
  assert.deepEqual(world.sends.map((item) => item.rootId), ['5001', '6001', '7001'])
})

test('重启后逐栋回执仍可见，已成功的楼不再读取也不再发送', async (t) => {
  const file = tempFile(t)
  const clock = { current: NOW }
  seedState(file)
  const world = makeWorld(clock)
  world.videos = structuredClone(VIDEOS.slice(0, 2))
  world.receipts = [
    { status: 'sent', rpid: 'rpid-A', at: NOW },
    { status: 'sent', rpid: 'rpid-B', at: NOW },
  ]
  const first = openProcess({ file, world })

  const result = await first.engine.start('auto', { wait: true })
  assert.equal(result.outcome, 'chosen')
  assert.deepEqual(result.sends.map((item) => item.rootId), ['5001', '6001'])
  assert.deepEqual(world.sends.map((item) => item.rootId), ['5001', '6001'])

  let saved = normalizeState(readJson(file, null))
  assert.deepEqual(saved.successes.map((item) => item.rootId), ['5001', '6001'])
  assert.equal(saved.attempted.filter((item) => item.outcome === 'sent').length, 2)
  assert.deepEqual(saved.results.lastAuto.sends.map((item) => item.rootId), ['5001', '6001'])

  // 7 小时后新进程：先确认落盘结果仍可读，再跑一轮确认两栋都被排除。
  clock.current = NOW + 7 * HOUR
  const second = openProcess({ file, world })
  assert.deepEqual(second.state.results.lastAuto.sends.map((item) => item.rootId), ['5001', '6001'])

  const next = await second.engine.start('auto', { wait: true })
  assert.equal(next.outcome, 'none')
  assert.equal(next.examined.threads, 0, '已成功的楼在读楼尾前就被排除')
  assert.deepEqual(next.picks, [])
  assert.equal(world.sends.length, 2, '重启后不会重复发送')
  assert.equal(world.reads['5001'], 2, '首轮与复核各读一次；重启后不再读')
  assert.equal(world.reads['6001'], 2)
})
