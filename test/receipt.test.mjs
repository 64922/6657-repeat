// 工单 #17：严格回执判定与待确认恢复的端到端用例。
//
// 走真实链路 lib/send.mjs → lib/round.mjs → lib/engine.mjs → lib/state.mjs →
// lib/pending.mjs；只替换外部世界：HTTP 客户端、source、judge、账号核验与时钟。
// 状态文件落临时目录，每次「重启」都重新读 state.json 并新建 engine。
// 所有发送都经过假 client，没有任何真实网络请求（每个用例都断言请求次数）。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createEngine } from '../lib/engine.mjs'
import { readJson, writeJsonAtomic } from '../lib/home.mjs'
import { resolvePending } from '../lib/pending.mjs'
import { runRound } from '../lib/round.mjs'
import { createSend } from '../lib/send.mjs'
import { emptyState, isExcluded, normalizeState, quotaOf } from '../lib/state.mjs'

const NOW = Date.parse('2026-12-04T12:00:00.000Z')
const HOUR = 3600_000
const MINUTE = 60_000
const DAY = 24 * HOUR
const UID = '10001'
const NICK = '合成专用号'
const BVID = 'BV1receipt'
const AID = 6657
const ROOT_ID = '5001'
const TEXT = '原句 [doge]，接！'
const LINK = `https://www.bilibili.com/video/${BVID}#reply${ROOT_ID}`
const CONFIG = { autoEnabled: true, intervalHours: 6, dailyLimit: 3, lookbackHours: 72, dshHome: '' }
const VIDEO = { bvid: BVID, aid: AID, title: '【玩机器】回执端到端样本', tags: ['玩机器', 'CS2'] }
const CSRF = 'csrf-fake'
const REPLY_ADD_PREFIX = 'https://api.bilibili.com/x/v2/reply/add?'

/** 主评论 + 两条同文回复：楼尾复读成立，发送文本取末句原文。 */
function threadEntries() {
  return [
    { id: ROOT_ID, rootId: '0', author: 'author-root', text: '主楼：这波走位像开挂', at: NOW - 3 * HOUR, hasMention: false },
    { id: `${ROOT_ID}-r1`, rootId: ROOT_ID, author: 'author-1', text: ` ${TEXT} `, at: NOW - 2 * HOUR, hasMention: false },
    { id: `${ROOT_ID}-r2`, rootId: ROOT_ID, author: 'author-2', text: TEXT, at: NOW - HOUR, hasMention: false },
  ]
}

const rootEntry = () => ({
  id: ROOT_ID,
  rootId: '0',
  author: 'author-root',
  text: '主楼：这波走位像开挂',
  at: NOW - 3 * HOUR,
  hasMention: false,
})

/** 外部世界：平台当前楼尾、待确认核实读取结果、账号与发送回执。 */
function makeWorld(clock) {
  return {
    clock,
    account: { ok: true, uid: UID, nickname: NICK },
    videos: [VIDEO],
    roots: [rootEntry()],
    thread: threadEntries(),
    // 唯一的传输层替身：所有发送请求都落在这里，绝不出网。
    net: { calls: [], receipt: null },
    pendingReplies: [],
    pendingReadError: null,
    pendingReads: [],
  }
}

/** 真实 createSend 接上假 client：验证的正是 #17 的回执判定，而不是假回执。 */
function realSend(world) {
  return createSend({
    client: {
      async requestJson(url, options = {}) {
        world.net.calls.push({ url, body: options.body })
        return world.net.receipt
      },
    },
    getCsrf: () => CSRF,
    now: () => world.clock.current,
  })
}

function depsOf(world) {
  const send = realSend(world)
  return {
    async verifyAccount() {
      return structuredClone(world.account)
    },
    source: {
      async discover() {
        return { videos: world.videos, coverage: { searched: 1, tagged: 1, videos: world.videos.length } }
      },
      async hotRoots() {
        return { roots: structuredClone(world.roots), coverage: { target: 10, read: world.roots.length } }
      },
      async thread() {
        return {
          entries: structuredClone(world.thread),
          complete: true,
          coverage: { replies: world.thread.length - 1, read: world.thread.length - 1 },
        }
      },
    },
    async judge() {
      return { follow: true, commonReaction: false, reason: '合成判读：楼尾复读成立' }
    },
    send,
  }
}

/** 专用账号在楼里发出的同文回复（原始楼中楼形状，ctime 为 Unix 秒）。 */
function ownReply({ ctime }) {
  return {
    rpid: 'rpid-own',
    root: ROOT_ID,
    member: { mid: UID, uname: NICK },
    content: { message: TEXT },
    ctime,
  }
}

function pendingClient(world) {
  return {
    async threadReplies({ aid, root }) {
      world.pendingReads.push({ aid, root })
      if (world.pendingReadError) {
        return { ok: false, error: structuredClone(world.pendingReadError) }
      }
      return { ok: true, replies: structuredClone(world.pendingReplies), complete: true }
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
    maintainPending: async ({ state: current, now: at, persist, signal }) => resolvePending({
      client: pendingClient(world),
      uid: current.login?.boundUid ? String(current.login.boundUid) : '',
      state: current,
      now: at,
      persist,
      signal,
    }),
    now: () => world.clock.current,
  })
  return { engine, state }
}

function seedState(file) {
  const state = emptyState()
  state.login = { boundUid: UID, nickname: NICK, lastVerifiedAt: NOW - HOUR, status: 'ok' }
  state.auto = { lastCheckStartedAt: NOW - 6 * HOUR, nextDueAt: null, paused: null, notBefore: null, lastOutcome: null }
  writeJsonAtomic(file, state)
}

function tempFile(t) {
  const dir = mkdtempSync(join(tmpdir(), 'repeat-receipt-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return join(dir, 'state.json')
}

test('有效回复 ID 的成功回执：写成功、额度减一、重启后该楼不再发送', async (t) => {
  const file = tempFile(t)
  const clock = { current: NOW }
  seedState(file)
  const world = makeWorld(clock)
  world.net.receipt = { ok: true, code: 0, data: { rpid: 3043212039 } }
  const first = openProcess({ file, world })

  const result = await first.engine.start('auto', { wait: true })

  assert.equal(result.outcome, 'chosen')
  assert.deepEqual(result.send, { status: 'sent', rpid: '3043212039', at: NOW })
  assert.equal(world.net.calls.length, 1)
  assert.ok(world.net.calls[0].url.startsWith(REPLY_ADD_PREFIX), '发送走 reply/add 端点')
  assert.equal(world.net.calls[0].body.get('message'), TEXT)

  let saved = normalizeState(readJson(file, null))
  assert.deepEqual(saved.pending, [])
  assert.deepEqual(saved.successes, [{ at: NOW, bvid: BVID, rootId: ROOT_ID, rpid: '3043212039', link: LINK }])
  assert.deepEqual(saved.results.lastAuto.send, { status: 'sent', rpid: '3043212039', at: NOW })
  assert.deepEqual(saved.attempted.at(-1), { bvid: BVID, rootId: ROOT_ID, at: NOW, outcome: 'sent' })
  assert.deepEqual(quotaOf(saved, NOW, 3), { limit: 3, used: 1, pending: 0, remaining: 2, windowHours: 24 })

  clock.current = NOW + 7 * HOUR
  const second = openProcess({ file, world })
  const next = await second.engine.start('auto', { wait: true })
  assert.equal(next.outcome, 'none')
  assert.equal(next.examined.threads, 0)
  assert.equal(world.net.calls.length, 1, '重启后同一栋不会再次发送')
})

test('成功回执缺 rpid：待确认占额度；重启核实成功后按回复时间计成功且不再发送', async (t) => {
  const file = tempFile(t)
  const clock = { current: NOW }
  seedState(file)
  const world = makeWorld(clock)
  world.net.receipt = { ok: true, code: 0, data: {} }
  const first = openProcess({ file, world })

  const result = await first.engine.start('auto', { wait: true })

  assert.equal(result.outcome, 'chosen')
  assert.deepEqual(result.send, { status: 'unknown', at: NOW })
  assert.equal(world.net.calls.length, 1)

  let saved = normalizeState(readJson(file, null))
  assert.equal(saved.pending.length, 1)
  assert.equal(saved.pending[0].rootId, ROOT_ID)
  assert.equal(saved.pending[0].text, TEXT)
  assert.equal(saved.pending[0].attemptedAt, NOW)
  assert.equal(saved.pending[0].expiresAt, NOW + DAY)
  assert.deepEqual(saved.attempted.at(-1), { bvid: BVID, rootId: ROOT_ID, at: NOW, outcome: 'pending' })
  assert.deepEqual(saved.successes, [])
  assert.deepEqual(saved.results.lastAuto.send, { status: 'unknown', at: NOW })
  assert.deepEqual(quotaOf(saved, NOW, 3), { limit: 3, used: 0, pending: 1, remaining: 2, windowHours: 24 })
  assert.equal(isExcluded(saved, { bvid: BVID, rootId: ROOT_ID }), true)

  // 平台其实收到了回复：5 分钟后线程里出现专用账号的同文回复，重启后核实成功。
  clock.current = NOW + 5 * MINUTE
  const ctime = Math.floor(NOW / 1000) + 30
  world.pendingReplies = [ownReply({ ctime })]
  const second = openProcess({ file, world })
  const summary = await second.engine.maintain(clock.current)

  assert.equal(summary.confirmed.length, 1)
  assert.equal(world.pendingReads.length, 1)

  saved = normalizeState(readJson(file, null))
  assert.deepEqual(saved.pending, [])
  assert.equal(saved.successes.length, 1)
  assert.equal(saved.successes[0].at, ctime * 1000)
  assert.deepEqual(saved.results.lastAuto.send, { status: 'sent', rpid: 'rpid-own', at: ctime * 1000 })
  assert.equal(saved.results.lastSuccess.at, ctime * 1000)
  assert.deepEqual(saved.attempted.at(-1), { bvid: BVID, rootId: ROOT_ID, at: ctime * 1000, outcome: 'sent' })
  assert.deepEqual(quotaOf(saved, clock.current, 3), { limit: 3, used: 1, pending: 0, remaining: 2, windowHours: 24 })

  // 再重启跑一轮：该楼已排除，0 次新发送。
  clock.current = NOW + 7 * HOUR
  const third = openProcess({ file, world })
  const next = await third.engine.start('auto', { wait: true })
  assert.equal(next.outcome, 'none')
  assert.equal(next.examined.threads, 0)
  assert.equal(world.net.calls.length, 1)
})

test('成功回执 rpid 为 0：待确认；24 小时无回复则释放名额，该楼继续排除且 0 发送', async (t) => {
  const file = tempFile(t)
  const clock = { current: NOW }
  seedState(file)
  const world = makeWorld(clock)
  world.net.receipt = { ok: true, code: 0, data: { rpid: 0 } }
  const first = openProcess({ file, world })

  const result = await first.engine.start('auto', { wait: true })
  assert.equal(result.send.status, 'unknown')
  assert.equal(world.net.calls.length, 1)

  let saved = normalizeState(readJson(file, null))
  assert.equal(saved.pending.length, 1)
  assert.deepEqual(saved.successes, [])
  assert.deepEqual(saved.results.lastAuto.send, { status: 'unknown', at: NOW })

  // 24 小时后仍无对应回复：核实不到才释放，释放时间沿用原尝试时间。
  clock.current = NOW + DAY + MINUTE
  const second = openProcess({ file, world })
  const summary = await second.engine.maintain(clock.current)

  assert.deepEqual(summary.confirmed, [])
  assert.deepEqual(summary.released, [{ bvid: BVID, rootId: ROOT_ID, at: NOW }])

  saved = normalizeState(readJson(file, null))
  assert.deepEqual(saved.pending, [])
  assert.deepEqual(saved.attempted.at(-1), { bvid: BVID, rootId: ROOT_ID, at: NOW, outcome: 'released' })
  assert.equal(isExcluded(saved, { bvid: BVID, rootId: ROOT_ID }), true)
  assert.deepEqual(quotaOf(saved, clock.current, 3), { limit: 3, used: 0, pending: 0, remaining: 3, windowHours: 24 })

  // 释放后该楼仍被排除：下一轮 0 次发送。
  clock.current = NOW + DAY + 7 * HOUR
  const third = openProcess({ file, world })
  const next = await third.engine.start('auto', { wait: true })
  assert.equal(next.outcome, 'none')
  assert.equal(next.examined.roots, 1)
  assert.equal(next.examined.threads, 0)
  assert.equal(world.net.calls.length, 1)
})

test('回读失败（风控）不等于未确认：24 小时内不释放，额度继续被占用且不发送', async (t) => {
  const file = tempFile(t)
  const clock = { current: NOW }
  seedState(file)
  const world = makeWorld(clock)
  world.net.receipt = { ok: true, code: 0, data: { rpid: '0' } }
  const first = openProcess({ file, world })
  await first.engine.start('auto', { wait: true })

  clock.current = NOW + 23 * HOUR
  world.pendingReadError = { kind: 'rate-limit', code: -412, message: '请求被拦截', at: clock.current }
  const second = openProcess({ file, world })
  const summary = await second.engine.maintain(clock.current)

  assert.equal(summary.errors.length, 1)
  assert.deepEqual(summary.released, [])
  assert.equal(second.state.pending.length, 1)
  assert.equal(second.state.successes.length, 0)
  assert.equal(quotaOf(second.state, clock.current, 3).pending, 1)
  assert.equal(quotaOf(second.state, clock.current, 3).remaining, 2)
  assert.equal(isExcluded(second.state, { bvid: BVID, rootId: ROOT_ID }), true)

  // 落盘后仍是待确认：不能因为一次读取失败就提前释放名额。
  const saved = normalizeState(readJson(file, null))
  assert.equal(saved.pending.length, 1)
  assert.equal(world.net.calls.length, 1)
})
