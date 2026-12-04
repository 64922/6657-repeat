// 工单 #9：无人值守流程的端到端模拟回执验收。
//
// 用真实的 lib/engine.mjs + lib/round.mjs + lib/state.mjs + lib/scheduler.mjs +
// lib/pending.mjs 装配一条完整链路，只替换外部世界：假 source（视频/主楼/楼尾）、
// 假 judge（判读）、假 send（记录每次发送的 bvid/aid/rootId/message/时间）与固定时钟；
// 状态文件落在临时目录。不联网、不发送任何公开评论、不碰真实 DSH 数据目录。
//
// 覆盖：自动轮发送一次且对象/原句正确、发送前楼尾变化放弃、未知回执占额度并在
// 新进程核实成功、24 小时释放但继续排除、重启去重、登录过期暂停后同 UID 恢复原节奏、
// 平台等待阻断定时与人工 auto。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createEngine } from '../lib/engine.mjs'
import { readJson, writeJsonAtomic } from '../lib/home.mjs'
import { resolvePending } from '../lib/pending.mjs'
import { runRound } from '../lib/round.mjs'
import { emptyState, isExcluded, normalizeState, quotaOf } from '../lib/state.mjs'

const NOW = Date.parse('2026-12-03T12:00:00.000Z')
const HOUR = 3600_000
const MINUTE = 60_000
const DAY = 24 * HOUR
const UID = '10001'
const NICK = '合成专用号'
const BVID = 'BV1e2e6657'
const AID = 9001
const ROOT_ID = '5001'
const TEXT = '原句 [doge]，接！'
const LINK = `https://www.bilibili.com/video/${BVID}#reply${ROOT_ID}`
const CONFIG = { autoEnabled: true, intervalHours: 6, dailyLimit: 3, lookbackHours: 72, dshHome: '' }
const VIDEO = { bvid: BVID, aid: AID, title: '【玩机器】合成端到端样本', tags: ['玩机器', 'CS2'] }

/** 主评论 + 两条同文回复：楼尾复读成立，发送文本取末句原文。 */
function threadEntries({ tail = TEXT } = {}) {
  return [
    { id: ROOT_ID, rootId: '0', author: 'author-root', text: '主楼：这波走位像开挂', at: NOW - 3 * HOUR, hasMention: false },
    { id: `${ROOT_ID}-r1`, rootId: ROOT_ID, author: 'author-1', text: ` ${TEXT} `, at: NOW - 2 * HOUR, hasMention: false },
    { id: `${ROOT_ID}-r2`, rootId: ROOT_ID, author: 'author-2', text: tail, at: NOW - HOUR, hasMention: false },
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

/** 外部世界：平台侧当前楼尾、待确认核实用的子回复、账号状态与发送回执。 */
function makeWorld(clock) {
  return {
    clock,
    account: { ok: true, uid: UID, nickname: NICK },
    videos: [VIDEO],
    roots: [rootEntry()],
    thread: threadEntries(),
    threadReads: 0,
    onThreadRead: null,
    replies: [],
    pendingReads: [],
    sends: [],
    receipt: null,
    judge: { follow: true, commonReaction: false, reason: '合成判读：楼尾复读成立' },
  }
}

function depsOf(world) {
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
        world.threadReads += 1
        // 模拟「发送前重读楼尾」时平台已经有新回复：第二次读取前改写世界状态。
        world.onThreadRead?.(world.threadReads)
        return {
          entries: structuredClone(world.thread),
          complete: true,
          coverage: { replies: world.thread.length - 1, read: world.thread.length - 1 },
        }
      },
    },
    async judge() {
      return structuredClone(world.judge)
    },
    async send({ video, root, text }) {
      world.sends.push({
        bvid: video.bvid,
        aid: video.aid,
        rootId: String(root.id),
        text,
        at: world.clock.current,
      })
      const receipt = world.receipt
      world.receipt = null
      if (receipt) return { ...receipt, at: receipt.at ?? world.clock.current }
      return { status: 'sent', rpid: 'rpid-e2e', at: world.clock.current }
    },
  }
}

/** 每次调用等价于「新进程」：重新读 state.json、重新 createEngine，世界状态保留。 */
function openProcess({ file, world, config = CONFIG }) {
  const state = normalizeState(readJson(file, emptyState()))
  const persisted = []
  const engine = createEngine({
    getConfig: () => config,
    state,
    persist: async (snapshot) => {
      persisted.push(structuredClone(snapshot))
      writeJsonAtomic(file, snapshot)
    },
    makeDeps: async () => depsOf(world),
    runRound,
    maintainPending: async ({ state: current, now: at, persist, signal }) => resolvePending({
      client: {
        async threadReplies(params) {
          world.pendingReads.push({ aid: params.aid, root: params.root })
          return { ok: true, replies: structuredClone(world.replies), complete: true }
        },
      },
      uid: current.login?.boundUid ? String(current.login.boundUid) : '',
      state: current,
      now: at,
      persist,
      signal,
    }),
    now: () => world.clock.current,
  })
  return { engine, state, persisted }
}

function seedState(file, { lastCheckStartedAt = NOW - 6 * HOUR, paused = null, notBefore = null } = {}) {
  const state = emptyState()
  state.login = { boundUid: UID, nickname: NICK, lastVerifiedAt: NOW - HOUR, status: 'ok' }
  state.auto = { lastCheckStartedAt, nextDueAt: null, paused, notBefore, lastOutcome: null }
  writeJsonAtomic(file, state)
  return state
}

function tempFile(t, name = 'state.json') {
  const dir = mkdtempSync(join(tmpdir(), 'repeat-e2e-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return join(dir, name)
}

async function waitForFile(file, predicate, label = '状态文件') {
  const deadline = Date.now() + 2000
  while (!predicate(readJson(file, null))) {
    assert.ok(Date.now() < deadline, `等待超时：${label}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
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

test('自动轮：恰好发送 1 次，视频/主楼/原句与状态记录正确', async (t) => {
  const file = tempFile(t)
  const clock = { current: NOW }
  seedState(file)
  const world = makeWorld(clock)
  const { engine } = openProcess({ file, world })

  const result = await engine.start('auto', { wait: true })

  assert.equal(result.outcome, 'chosen')
  assert.equal(result.mode, 'auto')
  assert.equal(world.sends.length, 1)
  assert.deepEqual(world.sends[0], { bvid: BVID, aid: AID, rootId: ROOT_ID, text: TEXT, at: NOW })
  assert.deepEqual(result.chosen.text, TEXT)
  assert.deepEqual(result.send, { status: 'sent', rpid: 'rpid-e2e', at: NOW })

  const saved = normalizeState(readJson(file, null))
  assert.equal(saved.successes.length, 1)
  assert.deepEqual(saved.successes[0], { at: NOW, bvid: BVID, rootId: ROOT_ID, rpid: 'rpid-e2e', link: LINK })
  assert.deepEqual(saved.results.lastSuccess, { at: NOW, link: LINK, bvid: BVID, rootId: ROOT_ID })
  assert.equal(saved.attempted.at(-1).outcome, 'sent')
  assert.deepEqual(quotaOf(saved, NOW, 3), { limit: 3, used: 1, pending: 0, remaining: 2, windowHours: 24 })
  assert.equal(saved.auto.lastCheckStartedAt, NOW)
  assert.equal(saved.auto.nextDueAt, NOW + 6 * HOUR)
  assert.equal(saved.results.lastAuto.outcome, 'chosen')
  // 展示链路：落盘的结果视图也带拟跟顺序（客户端从 /status 直接读 picks）。
  assert.equal(saved.results.lastAuto.picks.length, 1)
  assert.equal(saved.results.lastAuto.picks[0].rootId, ROOT_ID)
})

test('发送前楼尾变化：放弃本轮，0 次发送、不写 pending', async (t) => {
  const file = tempFile(t)
  const clock = { current: NOW }
  seedState(file)
  const world = makeWorld(clock)
  world.onThreadRead = (count) => {
    // 第一次读楼尾时还是复读；发送前重读时楼尾已经换了内容。
    if (count === 2) world.thread = threadEntries({ tail: '楼尾换了一句，不再复读' })
  }
  const { engine } = openProcess({ file, world })

  const result = await engine.start('auto', { wait: true })

  assert.equal(result.outcome, 'none')
  assert.match(result.reason, /楼尾已变化/)
  assert.equal(world.threadReads, 2)
  assert.equal(world.sends.length, 0)
  const saved = normalizeState(readJson(file, null))
  assert.deepEqual(saved.pending, [])
  assert.deepEqual(saved.successes, [])
  assert.deepEqual(saved.attempted, [])
})

test('未知回执：pending 占额度；新进程 maintain 核实到账号回复 → 成功按原发送时间计', async (t) => {
  const file = tempFile(t)
  const clock = { current: NOW }
  seedState(file)
  const world = makeWorld(clock)
  world.receipt = { status: 'unknown' }
  const first = openProcess({ file, world })

  const result = await first.engine.start('auto', { wait: true })
  assert.equal(result.send.status, 'unknown')
  assert.equal(world.sends.length, 1)

  let saved = normalizeState(readJson(file, null))
  assert.equal(saved.pending.length, 1)
  assert.equal(saved.pending[0].attemptedAt, NOW)
  assert.equal(saved.pending[0].expiresAt, NOW + DAY)
  assert.equal(saved.attempted.at(-1).outcome, 'pending')
  assert.deepEqual(quotaOf(saved, NOW, 3), { limit: 3, used: 0, pending: 1, remaining: 2, windowHours: 24 })

  // 平台其实收到了回复：5 分钟后线程里出现专用账号的同文回复。
  clock.current = NOW + 5 * MINUTE
  const ctime = Math.floor(NOW / 1000) + 30
  world.replies = [ownReply({ ctime })]
  const second = openProcess({ file, world })

  const summary = await second.engine.maintain(clock.current)

  assert.equal(summary.confirmed.length, 1)
  assert.deepEqual(summary.confirmed[0], { bvid: BVID, rootId: ROOT_ID, rpid: 'rpid-own', at: ctime * 1000, link: LINK })
  assert.equal(world.pendingReads.length, 1)

  saved = normalizeState(readJson(file, null))
  assert.deepEqual(saved.pending, [])
  assert.equal(saved.successes.length, 1)
  assert.equal(saved.successes[0].at, ctime * 1000)
  assert.equal(saved.results.lastSuccess.at, ctime * 1000)
  assert.equal(saved.attempted.at(-1).outcome, 'sent')
  // 额度按原发送时间计：5 分钟后仍只占 1 个名额。
  assert.deepEqual(quotaOf(saved, clock.current, 3), { limit: 3, used: 1, pending: 0, remaining: 2, windowHours: 24 })
  // 原发送时间 + 24 小时后自然释放；若按「确认时刻」计，这里仍会是 used=1。
  assert.equal(quotaOf(saved, clock.current + 24 * HOUR, 3).used, 0)
})

test('24 小时无回复：释放名额、该楼继续排除，后续自动轮不再发送', async (t) => {
  const file = tempFile(t)
  const clock = { current: NOW }
  seedState(file)
  const world = makeWorld(clock)
  world.receipt = { status: 'unknown' }
  const first = openProcess({ file, world })
  await first.engine.start('auto', { wait: true })
  assert.equal(world.sends.length, 1)

  // 超过 24 小时仍没有账号回复：maintain 释放 pending。
  clock.current = NOW + DAY + MINUTE
  const second = openProcess({ file, world })
  const summary = await second.engine.maintain(clock.current)

  assert.deepEqual(summary.released, [{ bvid: BVID, rootId: ROOT_ID, at: NOW }])
  let saved = normalizeState(readJson(file, null))
  assert.deepEqual(saved.pending, [])
  assert.equal(saved.attempted.at(-1).outcome, 'released')
  assert.equal(isExcluded(saved, { bvid: BVID, rootId: ROOT_ID }), true)
  assert.deepEqual(quotaOf(saved, clock.current, 3), { limit: 3, used: 0, pending: 0, remaining: 3, windowHours: 24 })

  // 下一次自动检查仍跳过这栋楼：0 次新发送。
  clock.current = NOW + DAY + 7 * HOUR
  const third = openProcess({ file, world })
  const result = await third.engine.start('auto', { wait: true })

  assert.equal(result.outcome, 'none')
  assert.equal(result.examined.roots, 1)
  assert.equal(result.examined.threads, 0)
  assert.equal(world.sends.length, 1)
  saved = normalizeState(readJson(file, null))
  assert.equal(isExcluded(saved, { bvid: BVID, rootId: ROOT_ID }), true)
})

test('重启后同一栋不会再次发送：发送计数始终为 1', async (t) => {
  const file = tempFile(t)
  const clock = { current: NOW }
  seedState(file)
  const world = makeWorld(clock)

  const first = openProcess({ file, world })
  await first.engine.start('auto', { wait: true })
  assert.equal(world.sends.length, 1)

  // 7 小时后（已到下一计划轮）重启进程：state.json 里的 sent 记录必须挡住重复发送。
  clock.current = NOW + 7 * HOUR
  const second = openProcess({ file, world })
  const result = await second.engine.start('auto', { wait: true })

  assert.equal(result.outcome, 'none')
  assert.equal(result.examined.threads, 0)
  assert.equal(world.sends.length, 1)
  assert.equal(normalizeState(readJson(file, null)).successes.length, 1)
})

test('自动检查暂停（登录过期）→ 同 UID 恢复后仍按原节奏，不补发不重复', async (t) => {
  const file = tempFile(t)
  const clock = { current: NOW }
  seedState(file)
  const world = makeWorld(clock)
  world.account = { ok: false, error: { kind: 'auth', code: -101, message: '账号未登录', at: NOW } }
  const process = openProcess({ file, world })

  // 到点自动检查：账号核验失败 → 记录错误轮并暂停。
  assert.equal(process.engine.checkDue(NOW).started, true)
  await waitForFile(file, (state) => state?.auto?.lastOutcome != null, '暂停轮落盘')
  let saved = normalizeState(readJson(file, null))
  assert.equal(saved.auto.paused.kind, 'login-expired')
  assert.equal(saved.auto.lastCheckStartedAt, NOW)
  assert.equal(saved.results.lastAuto.outcome, 'error')
  assert.equal(world.sends.length, 0)

  // 暂停期间即使到点也不会启动新轮。
  const blocked = process.engine.checkDue(NOW + 6 * HOUR)
  assert.equal(blocked.started, false)
  assert.equal(blocked.paused.kind, 'login-expired')

  // 同一 UID 重新登录 → 解除暂停，节奏仍按上次自动检查的开始时间 + 间隔。
  assert.deepEqual(await process.engine.onLoginVerified({ uid: UID, nickname: NICK }), { resumed: true })
  assert.equal(process.state.auto.paused, null)
  const early = process.engine.checkDue(NOW + HOUR)
  assert.equal(early.started, false)
  assert.equal(early.nextDueAt, NOW + 6 * HOUR)

  // 到点后账号已恢复：正常跑一轮并只发送一次。
  world.account = { ok: true, uid: UID, nickname: NICK }
  clock.current = NOW + 6 * HOUR
  assert.equal(process.engine.checkDue(clock.current).started, true)
  await waitForFile(file, (state) => state?.auto?.lastCheckStartedAt === clock.current, '恢复后的自动轮')
  saved = normalizeState(readJson(file, null))
  assert.equal(saved.auto.paused, null)
  assert.equal(saved.results.lastAuto.outcome, 'chosen')
  assert.equal(world.sends.length, 1)
})

test('发送明确失败（平台给等待时长）：释放名额并落盘 notBefore，人工 auto 被挡、只读试跑仍可跑', async (t) => {
  const file = tempFile(t)
  const clock = { current: NOW }
  seedState(file)
  const world = makeWorld(clock)
  world.receipt = {
    status: 'failed',
    error: { kind: 'rate-limit', code: -509, message: '请求过于频繁', at: NOW, retryAfterMs: 90_000 },
  }
  const process = openProcess({ file, world })

  const result = await process.engine.start('auto', { wait: true })
  assert.equal(result.outcome, 'none')
  assert.equal(result.send.status, 'failed')
  assert.match(result.reason, /平台要求等待/)
  assert.equal(world.sends.length, 1, '失败也不换下一栋重试')

  // 释放名额与平台等待都已在同一份 state.json 里：下一轮不能被人工按钮绕过。
  const saved = normalizeState(readJson(file, null))
  assert.equal(saved.auto.notBefore, NOW + 90_000)
  assert.deepEqual(saved.pending, [])
  assert.equal(saved.attempted.at(-1).outcome, 'released')
  const denied = process.engine.start('auto')
  assert.equal(denied.started, false)
  assert.match(denied.error, /平台要求等待至/)

  // 只读试跑只读不发送，不受等待约束；该楼已排除，本轮不会再次选中。
  const trial = await process.engine.start('readonly', { wait: true })
  assert.equal(trial.outcome, 'none')
  assert.equal(world.sends.length, 1)
})

test('平台等待（notBefore）：阻断定时与人工 auto，只读试跑仍可跑', async (t) => {
  const file = tempFile(t)
  const clock = { current: NOW }
  seedState(file, { lastCheckStartedAt: NOW - 7 * HOUR, notBefore: NOW + 90_000 })
  const world = makeWorld(clock)
  const process = openProcess({ file, world })

  // 定时通道：到期时间被平台等待推后。
  const scheduled = process.engine.checkDue(NOW)
  assert.equal(scheduled.started, false)
  assert.equal(scheduled.nextDueAt, NOW + 90_000)

  // 人工「立即检查」也不能绕过平台等待。
  const manual = process.engine.start('auto')
  assert.equal(manual.started, false)
  assert.match(manual.error, /平台要求等待至/)
  assert.equal(world.sends.length, 0)

  // 只读试跑只读，不受等待影响；仍展示原本会选的楼且不发送。
  const trial = await process.engine.start('readonly', { wait: true })
  assert.equal(trial.outcome, 'would')
  assert.equal(trial.chosen.rootId, ROOT_ID)
  assert.equal(trial.picks.length, 1, '只读试跑的拟跟顺序要能直达客户端')
  assert.equal(world.sends.length, 0)

  // 等待结束（含边界）后自动检查恢复。
  clock.current = NOW + 90_000
  assert.equal(process.engine.checkDue(clock.current).started, true)
  await waitForFile(file, (state) => state?.auto?.lastOutcome === 'chosen', '等待结束后的自动轮')
  assert.equal(world.sends.length, 1)
})
