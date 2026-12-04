// 工单 #7：发送结果未知后的核实、释放与重启恢复。
//
// 全部离线：评论读取用假 client 返回原始楼中楼对象（member.mid / content.message / ctime / rpid），
// 时钟固定、状态文件只写临时目录，不联网、不发送评论、不碰真实 home。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createEngine } from '../lib/engine.mjs'
import { readJson, writeJsonAtomic } from '../lib/home.mjs'
import { resolvePending } from '../lib/pending.mjs'
import { confirmRecordRound, readRecords, recordsFile } from '../lib/records.mjs'
import { emptyState, isExcluded, normalizeState, quotaOf } from '../lib/state.mjs'

const NOW = Date.parse('2026-12-03T12:00:00.000Z')
const HOUR = 3600_000
const UID = '10001'
const OTHER_UID = '1009'
const BVID = 'BV1pending'
const ROOT_ID = '5001'
const TEXT = '原句 [doge]，接！'
const LINK = `https://www.bilibili.com/video/${BVID}#reply${ROOT_ID}`
const ATTEMPTED_AT = NOW - HOUR
const CONFIG = { intervalHours: 6, dailyLimit: 3, lookbackHours: 72, autoEnabled: true }

/**
 * 直接构造「发送结果未知」后的 state：pending 里记着回执丢失的那栋楼，
 * 已绑定专用账号（uid 用于比对回复作者）。
 */
function makeState(cells = [{}]) {
  const state = emptyState()
  state.login = { boundUid: UID, nickname: '专用号', lastVerifiedAt: NOW - HOUR, status: 'ok' }
  state.pending = cells.map((cell, index) => {
    const rootId = cell.rootId ?? String(5001 + index)
    const attemptedAt = cell.attemptedAt ?? ATTEMPTED_AT
    const bvid = cell.bvid ?? BVID
    return {
      id: `${bvid}:${rootId}`,
      bvid,
      aid: cell.aid ?? 1001,
      rootId,
      link: `https://www.bilibili.com/video/${bvid}#reply${rootId}`,
      text: cell.text ?? TEXT,
      attemptedAt,
      expiresAt: cell.expiresAt ?? attemptedAt + 24 * HOUR,
    }
  })
  return state
}

/** 原始楼中楼回复（ctime 为 Unix 秒），形状与 lib/net.mjs threadReplies 输出一致。 */
function rawReply({
  rpid = '9001', uid = UID, message = TEXT, ctime = Math.floor(ATTEMPTED_AT / 1000) + 30, root = ROOT_ID,
} = {}) {
  return { rpid, root, member: { mid: uid, uname: '专用号' }, content: { message }, ctime }
}

function makeClient(handler) {
  const calls = []
  return {
    calls,
    async threadReplies(params) {
      calls.push(params)
      return handler(params, calls.length)
    },
  }
}

async function callResolve({ state = makeState(), client, uid = UID, now = NOW, signal, confirmRecord } = {}) {
  const persisted = []
  const events = []
  const result = await resolvePending({
    client,
    uid,
    state,
    now,
    persist: async (snapshot) => { persisted.push(structuredClone(snapshot)) },
    signal,
    confirmRecord,
    log: (event) => events.push(event),
  })
  return { result, persisted, events }
}

/** 写一条「发送结果未知」的跟楼记录：候选 pending、逐栋回执 unknown。 */
function seedPendingRecords(dir) {
  writeFileSync(recordsFile(dir), JSON.stringify({
    version: 1,
    rounds: [{
      id: `${ATTEMPTED_AT}-auto`,
      mode: 'auto',
      startedAt: ATTEMPTED_AT,
      finishedAt: ATTEMPTED_AT + 1000,
      outcome: 'chosen',
      reason: '',
      examined: { videos: 1, roots: 1, threads: 1, candidates: 1, perVideo: [] },
      groups: [{
        bvid: BVID,
        title: '视频甲',
        target: 20,
        read: 1,
        status: 'ok',
        rounds: [{
          bvid: BVID, rootId: ROOT_ID, status: 'pending', decision: 'follow', selected: true,
          text: TEXT, link: LINK, place: 1, rpid: null,
        }],
      }],
      skipCounts: {},
      sends: [{ bvid: BVID, rootId: ROOT_ID, status: 'unknown', rpid: null, at: ATTEMPTED_AT, error: null }],
      notSelected: [],
    }],
  }), 'utf8')
}

function makeEngine(state, { maintainPending, now = () => NOW } = {}) {
  const persisted = []
  const engine = createEngine({
    getConfig: () => CONFIG,
    state,
    persist: async (snapshot) => { persisted.push(structuredClone(snapshot)) },
    makeDeps: async () => ({}),
    runRound: async () => { throw new Error('maintain 不得启动自动轮') },
    maintainPending,
    now,
  })
  return { engine, persisted }
}

/** engine 注入的 maintainPending：把真实 resolvePending 接上假 client。 */
const maintainWith = (client, uid = UID) => async ({ state, now, persist, signal }) =>
  resolvePending({ client, uid, state, now, persist, signal })

test('线程出现专用账号同文回复 → 确认成功，successes 记真实 ctime，pending 清空且 lastSuccess 更新', async () => {
  const state = makeState()
  const ctime = Math.floor(ATTEMPTED_AT / 1000) + 30
  const client = makeClient(() => ({ ok: true, replies: [rawReply({ ctime })], complete: true }))
  const { result, persisted } = await callResolve({ state, client })

  assert.equal(client.calls.length, 1)
  assert.equal(client.calls[0].aid, 1001)
  assert.equal(client.calls[0].root, ROOT_ID)
  assert.equal(client.calls[0].ps, 20)
  assert.equal(client.calls[0].maxPages, 20)

  assert.equal(result.confirmed.length, 1)
  assert.equal(result.released.length, 0)
  assert.equal(result.confirmed[0].rpid, '9001')
  assert.equal(state.pending.length, 0)
  assert.equal(state.successes.length, 1)
  assert.equal(state.successes[0].at, ctime * 1000)
  assert.equal(state.attempted[0].outcome, 'sent')
  assert.deepEqual(state.results.lastSuccess, { at: ctime * 1000, link: LINK, bvid: BVID, rootId: ROOT_ID })
  assert.equal(isExcluded(state, { bvid: BVID, rootId: ROOT_ID }), true)
  assert.ok(persisted.length >= 1)
})

test('核实成功时同步 records.json：对应轮次的 pending 候选改成 sent 并带 rpid', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'repeat-pending-records-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  seedPendingRecords(dir)

  const state = makeState()
  const ctime = Math.floor(ATTEMPTED_AT / 1000) + 30
  const client = makeClient(() => ({ ok: true, replies: [rawReply({ ctime })], complete: true }))
  const { result } = await callResolve({
    state,
    client,
    confirmRecord: (entry) => confirmRecordRound({ dir, ...entry }),
  })

  assert.equal(result.confirmed.length, 1)
  const [round] = readRecords(recordsFile(dir)).rounds
  const record = round.groups[0].rounds[0]
  assert.equal(record.status, 'sent', '核实成功后记录里的候选不再是 pending')
  assert.equal(record.rpid, '9001')
  // 逐栋回执同样改 sent，记录页不会一边显示 sent、一边显示待确认。
  assert.equal(round.sends[0].status, 'sent')
  assert.equal(round.sends[0].rpid, '9001')
  assert.equal(round.sends[0].at, ctime * 1000)
})

test('records.json 更新失败只记 warn，不影响核实成功与 state 落盘', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'repeat-pending-records-fail-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  seedPendingRecords(dir)

  const state = makeState()
  const ctime = Math.floor(ATTEMPTED_AT / 1000) + 30
  const client = makeClient(() => ({ ok: true, replies: [rawReply({ ctime })], complete: true }))
  const { result, events, persisted } = await callResolve({
    state,
    client,
    confirmRecord: () => { throw new Error('磁盘只读') },
  })

  assert.equal(result.confirmed.length, 1, '记录更新失败不能回滚核实结果')
  assert.equal(state.pending.length, 0)
  assert.equal(state.successes.length, 1)
  assert.ok(persisted.length >= 1, 'state 仍要落盘')
  assert.equal(events.some((event) => event.event === 'pending-record-error'), true, '失败只记 warn 级事件')
})

test('回复 ctime 比尝试时间早 120 秒以内仍算本次发送（容忍秒级精度与时钟偏差）', async () => {
  const state = makeState()
  const ctime = Math.floor(ATTEMPTED_AT / 1000) - 60
  const client = makeClient(() => ({ ok: true, replies: [rawReply({ ctime })], complete: true }))
  const { result } = await callResolve({ state, client })

  assert.equal(result.confirmed.length, 1)
  assert.equal(state.successes[0].at, ctime * 1000)
  assert.equal(state.pending.length, 0)
})

test('线程无对应回复且未过期 → 保留 pending，额度仍被占用', async () => {
  const state = makeState()
  const client = makeClient(() => ({
    ok: true,
    complete: true,
    replies: [
      // 同文但不是专用账号（别人复读）。
      rawReply({ rpid: '9101', uid: OTHER_UID }),
      // 同账号但不同文（账号在这栋楼说过别的话）。
      rawReply({ rpid: '9102', message: '另一个梗' }),
      // 同账号同文，但时间远早于本次尝试（之前的手动发言）。
      rawReply({ rpid: '9103', ctime: Math.floor(ATTEMPTED_AT / 1000) - 3600 }),
      // 主评论本身（rpid === rootId）。
      rawReply({ rpid: ROOT_ID, uid: OTHER_UID, message: TEXT }),
    ],
  }))
  const { result, persisted } = await callResolve({ state, client })

  assert.equal(result.confirmed.length, 0)
  assert.equal(result.released.length, 0)
  assert.equal(state.pending.length, 1)
  const quota = quotaOf(state, NOW, 3)
  assert.equal(quota.pending, 1)
  assert.equal(quota.remaining, 2)
  assert.equal(persisted.length, 0, '没有状态变化时不需要写盘')
})

test('过期且线程无回复 → released、attempted 记 released、额度释放但该楼继续排除', async () => {
  const attemptedAt = NOW - 25 * HOUR
  const state = makeState([{ attemptedAt, expiresAt: NOW - HOUR }])
  const client = makeClient(() => ({ ok: true, complete: true, replies: [rawReply({ uid: OTHER_UID })] }))
  const { result, persisted } = await callResolve({ state, client })

  assert.equal(result.released.length, 1)
  assert.equal(result.confirmed.length, 0)
  assert.equal(state.pending.length, 0)
  assert.equal(state.attempted.length, 1)
  assert.equal(state.attempted[0].outcome, 'released')
  assert.equal(state.attempted[0].at, attemptedAt)
  assert.equal(quotaOf(state, NOW, 3).pending, 0)
  assert.equal(quotaOf(state, NOW, 3).remaining, 3)
  assert.equal(isExcluded(state, { bvid: BVID, rootId: ROOT_ID }), true)
  assert.ok(persisted.length >= 1)
})

test('过期但线程已有回复 → 先确认成功，不释放（engine 先核实再 prune）', async () => {
  const attemptedAt = NOW - 25 * HOUR
  const state = makeState([{ attemptedAt, expiresAt: NOW - HOUR }])
  const ctime = Math.floor(attemptedAt / 1000) + 40
  const client = makeClient(() => ({ ok: true, complete: true, replies: [rawReply({ ctime })] }))
  const { engine } = makeEngine(state, { maintainPending: maintainWith(client) })
  const summary = await engine.maintain(NOW)

  assert.equal(summary.confirmed.length, 1)
  assert.equal(summary.released.length, 0)
  assert.equal(state.pending.length, 0)
  assert.equal(state.successes.length, 1)
  assert.equal(state.successes[0].at, ctime * 1000)
  // 成功时间已超出滚动 24 小时窗口：仍记录 lastSuccess，但不再占额度。
  assert.equal(quotaOf(state, NOW, 3).used, 0)
  assert.equal(state.results.lastSuccess.at, ctime * 1000)
  // maintain 不得改自动计划，也不得启动自动轮。
  assert.equal(state.auto.lastCheckStartedAt, null)
  assert.equal(state.auto.nextDueAt, null)
  assert.equal(state.running, undefined)
})

test('楼尾读取返回 auth 错误 → engine 暂停为登录过期，pending 保留且不再核实下一栋', async () => {
  const state = makeState([{}, { rootId: '5002' }])
  const client = makeClient(() => ({
    ok: false,
    error: { kind: 'auth', code: -101, message: '登录已过期', at: NOW },
  }))
  const { engine, persisted } = makeEngine(state, { maintainPending: maintainWith(client) })
  const summary = await engine.maintain(NOW)

  assert.equal(summary.error?.kind, 'auth')
  assert.equal(summary.error?.code, -101)
  assert.equal(client.calls.length, 1, 'auth 错误应立即停止，不再浪费后续读取')
  assert.equal(state.pending.length, 2)
  assert.deepEqual(state.auto.paused, { kind: 'login-expired', reason: '登录已过期', at: NOW })
  assert.ok(persisted.length >= 1)
})

test('网络错误 → 保留 pending、记录 errors、不暂停也不释放', async () => {
  const state = makeState()
  const client = makeClient(() => ({
    ok: false,
    error: { kind: 'unknown', code: 'NETWORK', message: '网络错误', at: NOW },
  }))
  const { engine } = makeEngine(state, { maintainPending: maintainWith(client) })
  const summary = await engine.maintain(NOW)

  assert.equal(summary.errors.length, 1)
  assert.equal(summary.errors[0].code, 'NETWORK')
  assert.equal(summary.errors[0].bvid, BVID)
  assert.equal(summary.errors[0].rootId, ROOT_ID)
  assert.equal(state.pending.length, 1)
  assert.equal(state.auto.paused, null)
  assert.equal(state.successes.length, 0)
})

test('读取抛普通异常记 errors 并保留 pending；signal 中止时抛 AbortError', async () => {
  const failing = makeClient(() => { throw new Error('boom') })
  const { result } = await callResolve({ state: makeState(), client: failing })
  assert.equal(result.errors.length, 1)
  assert.equal(result.errors[0].code, 'PENDING_ERROR')
  assert.match(result.errors[0].message, /boom/)

  const controller = new AbortController()
  controller.abort()
  const aborting = makeClient(() => {
    const error = new Error('aborted')
    error.name = 'AbortError'
    throw error
  })
  await assert.rejects(
    () => callResolve({ state: makeState(), client: aborting, signal: controller.signal }),
    (error) => error.name === 'AbortError',
  )
})

test('maintain 单飞：并发调用只跑一次，第二次直接返回 skipped', async () => {
  let release
  const gate = new Promise((resolve) => { release = resolve })
  let calls = 0
  const maintainPending = async () => {
    calls += 1
    await gate
    return { confirmed: [], released: [], errors: [] }
  }
  const state = makeState()
  const { engine } = makeEngine(state, { maintainPending })

  const first = engine.maintain(NOW)
  const second = await engine.maintain(NOW)
  assert.equal(second.skipped, true)
  assert.equal(calls, 1)

  release()
  const summary = await first
  assert.equal(summary.skipped, undefined)
  assert.equal(calls, 1)
})

test('回读失败（风控）在 24 小时内不得提前释放，待确认仍占额度', async () => {
  const attemptedAt = NOW - 23 * HOUR
  const state = makeState([{ attemptedAt, expiresAt: NOW + HOUR }])
  const client = makeClient(() => ({
    ok: false,
    error: { kind: 'rate-limit', code: -412, message: '请求被拦截', at: NOW },
  }))
  const { engine } = makeEngine(state, { maintainPending: maintainWith(client) })
  const summary = await engine.maintain(NOW)

  assert.equal(summary.errors.length, 1)
  assert.equal(summary.errors[0].code, -412)
  assert.equal(summary.released.length, 0)
  assert.equal(state.pending.length, 1)
  assert.equal(state.successes.length, 0)
  assert.equal(quotaOf(state, NOW, 3).pending, 1)
  assert.equal(quotaOf(state, NOW, 3).remaining, 2)
})

test('到期但回读失败：不凭失败写成功，按到期释放名额且该楼继续排除', async () => {
  const attemptedAt = NOW - 25 * HOUR
  const state = makeState([{ attemptedAt, expiresAt: NOW - HOUR }])
  const client = makeClient(() => ({
    ok: false,
    error: { kind: 'unknown', code: 'NETWORK', message: '网络错误', at: NOW },
  }))
  const { engine } = makeEngine(state, { maintainPending: maintainWith(client) })
  const summary = await engine.maintain(NOW)

  assert.equal(summary.errors.length, 1)
  assert.equal(summary.confirmed.length, 0)
  // 释放来自到期规则（engine 的 prune），不是把「读取失败」当成「没发出去」。
  assert.equal(summary.released.length, 0)
  assert.equal(state.pending.length, 0)
  assert.deepEqual(state.attempted, [{ bvid: BVID, rootId: ROOT_ID, at: attemptedAt, outcome: 'released' }])
  assert.equal(state.successes.length, 0)
  assert.equal(quotaOf(state, NOW, 3).remaining, 3)
  assert.equal(isExcluded(state, { bvid: BVID, rootId: ROOT_ID }), true)
})

test('文本必须完全一致：多一个空格或换个标点都不算确认成功', async () => {
  const state = makeState()
  const client = makeClient(() => ({
    ok: true,
    complete: true,
    replies: [
      rawReply({ rpid: '9201', message: `${TEXT} ` }),
      rawReply({ rpid: '9202', message: TEXT.replace('！', '!') }),
    ],
  }))
  const { result } = await callResolve({ state, client })

  assert.equal(result.confirmed.length, 0)
  assert.equal(state.pending.length, 1)
  assert.equal(state.successes.length, 0)
})

test('重启：从 state.json 回读 pending 后仍能确认，同楼保持排除（不会再次发送）', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'repeat-pending-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'state.json')
  writeJsonAtomic(file, makeState())

  // 模拟进程退出后重新启动：只剩磁盘上的 state.json。
  const state = normalizeState(readJson(file, emptyState()))
  assert.equal(state.pending.length, 1)

  const ctime = Math.floor(ATTEMPTED_AT / 1000) + 15
  const client = makeClient(() => ({ ok: true, complete: true, replies: [rawReply({ ctime })] }))
  const { engine } = makeEngine(state, { maintainPending: maintainWith(client) })
  await engine.maintain(NOW)

  assert.equal(state.pending.length, 0)
  assert.equal(state.successes[0].at, ctime * 1000)
  assert.equal(isExcluded(state, { bvid: BVID, rootId: ROOT_ID }), true)

  // 再重启一次：成功记录落盘，排除仍然成立，同一栋不会被重新选中。
  writeJsonAtomic(file, state)
  const restarted = normalizeState(readJson(file, emptyState()))
  assert.equal(isExcluded(restarted, { bvid: BVID, rootId: ROOT_ID }), true)
})

test('确认成功时同步结果区：lastAuto.send 从 unknown 改为 sent，reason 标明已核实', async () => {
  const state = makeState()
  state.results.lastAuto = {
    mode: 'auto',
    outcome: 'chosen',
    chosen: { bvid: BVID, rootId: ROOT_ID, link: LINK, text: TEXT },
    send: { status: 'unknown', at: ATTEMPTED_AT },
    reason: '发送结果未知，已记为待确认',
    examined: { videos: 1, roots: 1, threads: 1, candidates: 1, perVideo: [] },
  }
  const ctime = Math.floor(ATTEMPTED_AT / 1000) + 30
  const client = makeClient(() => ({ ok: true, replies: [rawReply({ ctime })], complete: true }))
  const { result } = await callResolve({ state, client })

  assert.equal(result.confirmed.length, 1)
  assert.deepEqual(state.results.lastAuto.send, { status: 'sent', rpid: '9001', at: ctime * 1000 })
  assert.equal(state.results.lastAuto.reason, '待确认已核实为成功')

  // rootId 不匹配的自动轮结果不归这次确认所有，不能被改写。
  const other = makeState([{}, { rootId: '5002' }])
  other.results.lastAuto = {
    mode: 'auto', outcome: 'chosen', chosen: { rootId: '5999' },
    send: { status: 'unknown', at: ATTEMPTED_AT }, reason: '发送结果未知，已记为待确认',
  }
  const otherClient = makeClient(() => ({ ok: true, complete: true, replies: [rawReply({ uid: OTHER_UID })] }))
  await callResolve({ state: other, client: otherClient })
  assert.deepEqual(other.results.lastAuto.send, { status: 'unknown', at: ATTEMPTED_AT })
  assert.equal(other.results.lastAuto.reason, '发送结果未知，已记为待确认')
})

test('多栋发送的第 2 栋 unknown 核实成功后，同步 lastAuto.sends 逐栋回执', async (t) => {
  // 真机背景：一轮跟了 2 栋，第 2 栋回执丢失；重启后核实成功。逐栋回执数组 sends
  // 必须从 unknown 改为 sent，页面才能把「待确认」清掉（契约 §7）。
  const dir = mkdtempSync(join(tmpdir(), 'repeat-pending-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'state.json')
  const state = makeState([{ rootId: '5002' }])
  const firstAt = ATTEMPTED_AT - 60_000
  const sends = [
    { bvid: BVID, rootId: '5001', status: 'sent', rpid: '8001', at: firstAt, error: null },
    { bvid: BVID, rootId: '5002', status: 'unknown', rpid: null, at: ATTEMPTED_AT, error: null },
  ]
  state.results.lastAuto = {
    mode: 'auto',
    outcome: 'chosen',
    chosen: { bvid: BVID, rootId: '5001', link: LINK, text: TEXT },
    sends,
    // 单值视图取最后一条回执（第 2 栋的 unknown），与逐栋数组口径不同。
    send: { status: 'unknown', at: ATTEMPTED_AT },
    reason: '已跟楼；发送结果未知，剩余候选不发送',
  }
  writeJsonAtomic(file, state)

  // 新进程：只从 state.json 回读，再让 maintain 读到绑定 UID 的同文回复。
  const restarted = normalizeState(readJson(file, emptyState()))
  const ctime = Math.floor(ATTEMPTED_AT / 1000) + 30
  const client = makeClient(() => ({ ok: true, complete: true, replies: [rawReply({ ctime, root: '5002' })] }))
  const { engine } = makeEngine(restarted, { maintainPending: maintainWith(client) })
  const summary = await engine.maintain(NOW)
  assert.equal(summary.confirmed.length, 1)

  const lastAuto = restarted.results.lastAuto
  assert.deepEqual(lastAuto.sends[0], sends[0], '第 1 栋已成功的回执保持不变')
  assert.deepEqual(lastAuto.sends[1], {
    bvid: BVID, rootId: '5002', status: 'sent', rpid: '9001', at: ctime * 1000, error: null,
  })
  assert.deepEqual(restarted.results.lastSuccess, {
    at: ctime * 1000, link: `https://www.bilibili.com/video/${BVID}#reply5002`, bvid: BVID, rootId: '5002',
  })
  // 单值视图匹配最后一条 sends，按既有形状同步为 sent。
  assert.deepEqual(lastAuto.send, { status: 'sent', rpid: '9001', at: ctime * 1000 })
  assert.equal(lastAuto.reason, '待确认已核实为成功')
})

test('没有绑定 UID → 直接 skipped，不读楼也不联网', async () => {
  const state = makeState()
  const client = makeClient(() => { throw new Error('没有 UID 时不该读楼') })
  const { result, persisted } = await callResolve({ state, client, uid: '' })

  assert.equal(result.skipped, true)
  assert.equal(client.calls.length, 0)
  assert.equal(state.pending.length, 1)
  assert.equal(persisted.length, 0)
})

test('无法核实账号时 maintain 仍清理过期 pending（释放名额并继续排除）', async () => {
  const state = makeState([{ attemptedAt: NOW - 25 * HOUR, expiresAt: NOW - HOUR }])
  const { engine, persisted } = makeEngine(state, { maintainPending: async () => ({ skipped: true }) })
  const summary = await engine.maintain(NOW)

  assert.equal(summary.skipped, true)
  assert.equal(state.pending.length, 0)
  assert.equal(state.attempted[0].outcome, 'released')
  assert.equal(isExcluded(state, { bvid: BVID, rootId: ROOT_ID }), true)
  assert.ok(persisted.length >= 1)
})

test('未注入 maintainPending 时 maintain 只做 prune 与落盘', async () => {
  const state = makeState([{ attemptedAt: NOW - 25 * HOUR, expiresAt: NOW - HOUR }])
  const { engine, persisted } = makeEngine(state)

  const summary = await engine.maintain(NOW)
  assert.deepEqual(summary.confirmed, [])
  assert.deepEqual(summary.released, [])
  assert.deepEqual(summary.errors, [])
  assert.equal(state.pending.length, 0)
  assert.ok(persisted.length >= 1)
})
