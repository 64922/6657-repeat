import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  PENDING_TTL_MS,
  QUOTA_WINDOW_HOURS,
  attemptedKey,
  emptyState,
  isExcluded,
  markConfirmed,
  markFailed,
  markPending,
  markReleased,
  markSent,
  normalizeState,
  prune,
  quotaOf,
  recordResult,
  toResultView,
} from '../lib/state.mjs'

const NOW = Date.parse('2026-12-03T12:00:00.000Z')
const HOUR = 3600_000
const DAY = 24 * HOUR
const cell = (rootId, bvid = 'BV1test') => ({ bvid, rootId: String(rootId) })
const success = (hoursAgo, rootId = '1') => ({
  at: NOW - hoursAgo * HOUR,
  bvid: 'BV1test',
  rootId: String(rootId),
  rpid: `r-${rootId}`,
  link: 'https://example.invalid',
})

test('emptyState 覆盖 ARCH §4 的全部字段，normalize 后保持可用', () => {
  const state = emptyState()
  assert.deepEqual(state, {
    version: 2,
    login: { boundUid: null, nickname: null, lastVerifiedAt: null, status: 'none' },
    auto: {
      enabledAt: null,
      lastCheckStartedAt: null,
      nextDueAt: null,
      paused: null,
      notBefore: null,
      lastOutcome: null,
    },
    successes: [],
    pending: [],
    attempted: [],
    results: { lastAuto: null, lastTrial: null, lastSuccess: null },
  })
  assert.deepEqual(normalizeState(state), state)
})

test('normalizeState 容忍旧文件、缺字段与错误类型，不丢失仍合法的记录', () => {
  const state = normalizeState({
    login: { boundUid: 10001, nickname: '专用号', status: 'nonsense' },
    auto: { lastCheckStartedAt: 'yesterday', nextDueAt: NOW, paused: 'bad', lastOutcome: 'chosen' },
    successes: [
      success(2),
      { at: 'bad' },
      null,
      { ...success(3), bvid: '', rootId: '9' },
    ],
    pending: [
      { bvid: 'BV1test', rootId: '7', attemptedAt: NOW - HOUR },
      { bvid: 'BV1test', rootId: '8', attemptedAt: 'bad' },
    ],
    attempted: [{ ...cell('1'), at: NOW - DAY, outcome: 'released' }, { ...cell('2'), outcome: 'weird' }],
    results: { lastTrial: { outcome: 'none' } },
    legacyField: true,
  })

  assert.equal(state.version, 2)
  assert.equal(state.login.boundUid, '10001')
  assert.equal(state.login.nickname, '专用号')
  // 未知状态回落 none，避免界面读到没有定义的徽标。
  assert.equal(state.login.status, 'none')
  assert.equal(state.auto.lastCheckStartedAt, null)
  assert.equal(state.auto.nextDueAt, NOW)
  assert.equal(state.auto.paused, null)
  assert.equal(state.auto.lastOutcome, 'chosen')
  assert.deepEqual(state.successes.map((item) => item.rootId), ['1'])
  // 旧 pending 缺 expiresAt 时按 attemptedAt + 24h 补齐，仍可被 prune 释放。
  assert.equal(state.pending.length, 1)
  assert.equal(state.pending[0].expiresAt, NOW - HOUR + PENDING_TTL_MS)
  assert.equal(state.attempted.length, 1)
  assert.equal(state.attempted[0].outcome, 'released')
  assert.deepEqual(state.results, { lastAuto: null, lastTrial: { outcome: 'none' }, lastSuccess: null })
  assert.equal('legacyField' in state, false)
})

test('v1 → v2 迁移：缺 enabledAt 时回落到 lastCheckStartedAt，额度/待确认/去重记录全部保留', () => {
  const migrated = normalizeState({
    version: 1,
    login: { boundUid: 10001, nickname: '专用号', lastVerifiedAt: NOW - HOUR, status: 'ok' },
    auto: { lastCheckStartedAt: NOW - 5 * HOUR, nextDueAt: NOW + HOUR, paused: null, notBefore: null, lastOutcome: 'chosen' },
    successes: [success(1)],
    pending: [{ bvid: 'BV1test', rootId: '7', attemptedAt: NOW - HOUR, text: '等回执' }],
    attempted: [{ bvid: 'BV1test', rootId: '8', at: NOW - DAY, outcome: 'sent' }],
    results: { lastAuto: { outcome: 'chosen' } },
  })

  assert.equal(migrated.version, 2)
  // 升级用户的「开启时间」用上次检查开始时间近似，重启后仍能按原计划计算到期。
  assert.equal(migrated.auto.enabledAt, NOW - 5 * HOUR)
  assert.equal(migrated.auto.lastCheckStartedAt, NOW - 5 * HOUR)
  assert.equal(migrated.login.boundUid, '10001')
  assert.equal(migrated.successes.length, 1)
  assert.equal(migrated.pending.length, 1)
  assert.equal(migrated.attempted.length, 1)
  assert.equal(migrated.results.lastAuto.outcome, 'chosen')
})

test('enabledAt：显式值优先于 lastCheckStartedAt；显式 null 不被回落覆盖', () => {
  // 关闭自动跟楼后保留的 enabledAt 不能被上次检查时间改写。
  assert.equal(
    normalizeState({ auto: { enabledAt: NOW - 2 * HOUR, lastCheckStartedAt: NOW } }).auto.enabledAt,
    NOW - 2 * HOUR,
  )
  // 从未开启过的 v2 状态：enabledAt 明确为 null，不拿 lastCheckStartedAt 冒充开启时间。
  assert.equal(normalizeState({ auto: { enabledAt: null, lastCheckStartedAt: NOW } }).auto.enabledAt, null)
  // 外部写入的坏值按缺失处理，回落而不是变成 NaN。
  assert.equal(normalizeState({ auto: { enabledAt: 'nope', lastCheckStartedAt: NOW } }).auto.enabledAt, NOW)
})

test('quotaOf：只计最近 24 小时的已成功与待确认，边界按 at > now-24h', () => {
  const state = emptyState()
  state.successes = [success(1), success(2), success(24), success(25)]
  state.pending = [
    { bvid: 'BV1test', rootId: '5', attemptedAt: NOW - 3 * HOUR, expiresAt: NOW + 21 * HOUR },
    { bvid: 'BV1test', rootId: '6', attemptedAt: NOW - DAY, expiresAt: NOW },
  ]
  assert.deepEqual(quotaOf(state, NOW, 3), {
    limit: 3,
    used: 2,
    pending: 1,
    remaining: 0,
    windowHours: QUOTA_WINDOW_HOURS,
  })
  // 额度下限为 0，不能出现负数。
  assert.equal(quotaOf(state, NOW, 1).remaining, 0)
  assert.equal(quotaOf(emptyState(), NOW, 3).remaining, 3)
})

test('markPending 立即占用额度、24 小时后到期，并让该楼永久排除', () => {
  const state = emptyState()
  const pending = markPending(state, {
    ...cell('42'),
    aid: 1177,
    link: 'https://example.invalid/#42',
    text: '原句',
    attemptedAt: NOW - 2 * HOUR,
  })
  assert.equal(pending.id, attemptedKey(cell('42')))
  assert.equal(pending.expiresAt, NOW - 2 * HOUR + PENDING_TTL_MS)
  assert.equal(state.pending.length, 1)
  assert.deepEqual(state.attempted, [{ bvid: 'BV1test', rootId: '42', at: NOW - 2 * HOUR, outcome: 'pending' }])
  assert.deepEqual(quotaOf(state, NOW, 3), { limit: 3, used: 0, pending: 1, remaining: 2, windowHours: 24 })
  assert.equal(isExcluded(state, cell('42')), true)
})

test('pending 在 24 小时窗口内占用额度，超过窗口自动释放占用', () => {
  const state = emptyState()
  markPending(state, { ...cell('42'), attemptedAt: NOW - HOUR, text: '等回执' })
  assert.equal(quotaOf(state, NOW, 3).pending, 1)
  assert.equal(quotaOf(state, NOW, 3).remaining, 2)
  // 额度只看 attemptedAt；24 小时后无论是否 prune，都不再占名额。
  assert.equal(quotaOf(state, NOW + 25 * HOUR, 3).pending, 0)
  assert.equal(quotaOf(state, NOW + 25 * HOUR, 3).remaining, 3)
})

test('待确认从尝试时刻起暂占一个名额，满 24 小时释放但该楼继续排除', () => {
  const state = emptyState()
  markPending(state, { ...cell('42'), attemptedAt: NOW, text: '等回执' })

  // 23 小时 59 分仍占一个名额；恰好满 24 小时（at > now-24h 边界）不再占。
  assert.equal(quotaOf(state, NOW + DAY - 1, 3).pending, 1)
  assert.equal(quotaOf(state, NOW + DAY - 1, 3).remaining, 2)
  assert.equal(quotaOf(state, NOW + DAY, 3).pending, 0)
  assert.equal(quotaOf(state, NOW + DAY, 3).remaining, 3)

  prune(state, NOW + DAY)
  assert.deepEqual(state.pending, [])
  assert.deepEqual(state.attempted, [{ bvid: 'BV1test', rootId: '42', at: NOW, outcome: 'released' }])
  // 释放名额不等于解除排除：同一栋楼不能再被自动选中。
  assert.equal(isExcluded(state, cell('42')), true)
})

test('prune 清理到期 pending 并记 released，但不解除该楼排除；未到期 pending 保持', () => {
  const state = emptyState()
  markPending(state, { ...cell('42'), attemptedAt: NOW - 25 * HOUR, text: '旧' })
  markPending(state, { ...cell('43'), attemptedAt: NOW - 1 * HOUR, text: '新' })
  assert.equal(quotaOf(state, NOW, 3).remaining, 2)

  prune(state, NOW)

  assert.deepEqual(state.pending.map((item) => item.rootId), ['43'])
  assert.equal(quotaOf(state, NOW, 3).remaining, 2)
  // 释放后该楼仍被排除，避免同一栋楼在下一轮被重新选中。
  assert.equal(isExcluded(state, cell('42')), true)
  assert.equal(state.attempted.find((item) => item.rootId === '42').outcome, 'released')
  assert.equal(state.attempted.find((item) => item.rootId === '43').outcome, 'pending')
})

test('attempted 的任意 outcome 都永久排除，释放也不解除；跨楼同文互不影响', () => {
  const state = emptyState()
  state.attempted = [
    { bvid: 'BV1test', rootId: '100', at: NOW - 5 * DAY, outcome: 'released' },
    { bvid: 'BV1test', rootId: '101', at: NOW - 5 * DAY, outcome: 'sent' },
    { bvid: 'BV1test', rootId: '102', at: NOW - 5 * DAY, outcome: 'failed' },
    { bvid: 'BV1test', rootId: '103', at: NOW - 5 * DAY, outcome: 'pending' },
  ]
  for (const rootId of ['100', '101', '102', '103']) assert.equal(isExcluded(state, cell(rootId)), true)
  // 同一视频的另一个主评论、或另一视频的相同 rootId 都不受牵连。
  assert.equal(isExcluded(state, cell('104')), false)
  assert.equal(isExcluded(state, cell('100', 'BV1other')), false)
  // attempted 保留最近 500 条。
  state.attempted = Array.from({ length: 520 }, (_, index) => ({
    bvid: 'BV1test', rootId: String(index), at: NOW - (520 - index) * HOUR, outcome: 'sent',
  }))
  prune(state, NOW)
  assert.equal(state.attempted.length, 500)
  assert.equal(state.attempted.at(-1).rootId, '519')
})

test('markSent 把待确认转成成功：按原发送时间计额度、清 pending、记 sent', () => {
  const state = emptyState()
  markPending(state, { ...cell('42'), attemptedAt: NOW - 3 * HOUR, text: '原句' })
  markSent(state, {
    ...cell('42'),
    at: NOW - 3 * HOUR,
    rpid: '999',
    link: 'https://example.invalid/#42',
  })
  assert.deepEqual(state.pending, [])
  assert.deepEqual(state.successes, [{
    at: NOW - 3 * HOUR, bvid: 'BV1test', rootId: '42', rpid: '999', link: 'https://example.invalid/#42',
  }])
  assert.equal(state.attempted.length, 1)
  assert.equal(state.attempted[0].outcome, 'sent')
  assert.equal(quotaOf(state, NOW, 3).used, 1)
  assert.equal(isExcluded(state, cell('42')), true)
})

test('markReleased 释放名额；markConfirmed 用迟到回执的原发送时间计成功', () => {
  const state = emptyState()
  markPending(state, { ...cell('42'), attemptedAt: NOW - 2 * HOUR, text: '原句' })
  markReleased(state, { ...cell('42') })
  assert.deepEqual(state.pending, [])
  assert.equal(quotaOf(state, NOW, 3).remaining, 3)
  assert.equal(isExcluded(state, cell('42')), true)

  markPending(state, { ...cell('43'), attemptedAt: NOW - 22 * HOUR, text: '迟到原句' })
  markConfirmed(state, {
    ...cell('43'),
    // 迟到 22 小时才确认，但成功时间必须按原发送时间，不能算到“现在”。
    at: NOW - 22 * HOUR,
    rpid: '1000',
    link: 'https://example.invalid/#43',
  })
  assert.deepEqual(state.pending, [])
  assert.equal(state.successes[0].at, NOW - 22 * HOUR)
  assert.equal(quotaOf(state, NOW, 3).used, 1)
  assert.equal(state.attempted.find((item) => item.rootId === '43').outcome, 'sent')
})

test('markConfirmed 缺 at 时退回 pending 的 attemptedAt；未知 pending 不生成成功记录', () => {
  const state = emptyState()
  markPending(state, { ...cell('42'), attemptedAt: NOW - 2 * HOUR, text: '原句' })
  markConfirmed(state, { ...cell('42'), rpid: '999' })
  assert.equal(state.successes[0].at, NOW - 2 * HOUR)
  const before = structuredClone(state)
  markConfirmed(state, { ...cell('404'), rpid: '1000' })
  assert.deepEqual(state, before)
})

test('markFailed 释放名额但记 failed，与 24 小时未确认的 released 区分', () => {
  const state = emptyState()
  markPending(state, { ...cell('42'), attemptedAt: NOW - 2 * HOUR, text: '原句' })
  markFailed(state, { ...cell('42'), at: NOW })
  assert.deepEqual(state.pending, [])
  assert.equal(quotaOf(state, NOW, 3).remaining, 3)
  assert.deepEqual(state.attempted, [{ bvid: 'BV1test', rootId: '42', at: NOW, outcome: 'failed' }])
  assert.equal(isExcluded(state, cell('42')), true)

  // 同一栋楼的状态迁移只保留最新一条：failed 不会和后续的 released 并存。
  markPending(state, { ...cell('42'), attemptedAt: NOW - HOUR, text: '原句' })
  markReleased(state, { ...cell('42'), at: NOW - HOUR })
  assert.deepEqual(state.attempted.filter((item) => item.rootId === '42'), [
    { bvid: 'BV1test', rootId: '42', at: NOW - HOUR, outcome: 'released' },
  ])
})

test('successes 只保留最近 100 条（prune）', () => {
  const state = emptyState()
  state.successes = Array.from({ length: 120 }, (_, index) => success(index + 1, String(index)))
  prune(state, NOW)
  assert.equal(state.successes.length, 100)
  const kept = new Set(state.successes.map((item) => item.rootId))
  // index 0 是 1 小时前（最新），index 119 是 120 小时前（最旧）；保留最近 100 条。
  assert.equal(kept.has('0'), true)
  assert.equal(kept.has('99'), true)
  assert.equal(kept.has('100'), false)
  assert.equal(kept.has('119'), false)
})

test('prune 清理已到期的平台等待 notBefore，未到期保留；旧 state 缺字段不抛', () => {
  const state = emptyState()
  state.auto.notBefore = NOW - 1000
  prune(state, NOW)
  assert.equal(state.auto.notBefore, null)

  // 恰好到点也算过期：等待结束的瞬间不再挡下一轮。
  state.auto.notBefore = NOW
  prune(state, NOW)
  assert.equal(state.auto.notBefore, null)

  state.auto.notBefore = NOW + 60_000
  prune(state, NOW)
  assert.equal(state.auto.notBefore, NOW + 60_000)

  const legacy = { version: 1, pending: [], successes: [], attempted: [] }
  assert.doesNotThrow(() => prune(legacy, NOW))
})

test('recordResult 分开保存自动检查与只读试跑，跳过/试跑不覆盖上次成功', () => {
  const state = emptyState()
  state.results.lastSuccess = { at: NOW - HOUR, link: 'https://example.invalid/#1', bvid: 'BV1test', rootId: '1' }

  recordResult(state, 'readonly', {
    mode: 'readonly', outcome: 'would', finishedAt: NOW, reason: '选中',
    examined: { videos: 1, roots: 1, threads: 1, candidates: 1 },
    chosen: { bvid: 'BV1test', rootId: '2', link: 'https://example.invalid/#2', text: '原句' },
    modelSkipped: [], error: null, send: null,
  })
  assert.equal(state.results.lastAuto, null)
  assert.equal(state.results.lastTrial.outcome, 'would')
  assert.ok(state.results.lastSuccess)

  recordResult(state, 'auto', {
    mode: 'auto', outcome: 'error', finishedAt: NOW + 1, reason: '自动检查失败',
    examined: { videos: 0, roots: 0, threads: 0, candidates: 0 },
    chosen: null, modelSkipped: [],
    error: { kind: 'unknown', code: 'AUTO_ERROR', message: '合成错误', at: NOW + 1 },
    send: null, nextDueAt: NOW + 6 * HOUR,
  })
  assert.equal(state.results.lastAuto.outcome, 'error')
  assert.equal(state.results.lastAuto.nextDueAt, NOW + 6 * HOUR)
  assert.equal(state.results.lastTrial.outcome, 'would')
  assert.deepEqual(state.results.lastSuccess, { at: NOW - HOUR, link: 'https://example.invalid/#1', bvid: 'BV1test', rootId: '1' })
})

test('toResultView 只保留展示字段，自动轮带 send 与 nextDueAt', () => {
  const view = toResultView({
    mode: 'auto', outcome: 'chosen', startedAt: NOW, finishedAt: NOW + 1000,
    examined: { videos: 1, roots: 2, threads: 2, candidates: 1 },
    chosen: { bvid: 'BV1test', rootId: '1', link: 'x', text: '原句', lastAt: NOW, author: '1', reason: '理由' },
    modelSkipped: [{ bvid: 'BV1test', rootId: '2', link: 'y', text: '跳', reason: '模型跳过' }],
    reason: '已跟楼', error: null,
    send: { status: 'sent', rpid: '9', at: NOW },
    nextDueAt: NOW + 6 * HOUR,
    internalField: '不该落盘',
  })
  assert.deepEqual(Object.keys(view).sort(), [
    'chosen', 'error', 'evaluated', 'examined', 'finishedAt', 'mode', 'modelSkipped',
    'nextDueAt', 'notSelected', 'outcome', 'picks', 'reason', 'send', 'sends', 'skipCounts',
  ])
  assert.deepEqual(view.send, { status: 'sent', rpid: '9', at: NOW })
  assert.equal(view.nextDueAt, NOW + 6 * HOUR)
  assert.equal(toResultView(null), null)
  // 只读试跑不写 nextDueAt（自动计划与试跑无关）。
  assert.equal('nextDueAt' in toResultView({ mode: 'readonly', outcome: 'none' }), false)
})

test('toResultView 透传公开版展示字段，缺字段补空数组/空对象', () => {
  const picks = [{ bvid: 'BV1test', rootId: '1', text: '原句', place: 1 }]
  const evaluated = [{ bvid: 'BV1test', rootId: '1', decision: 'follow', context: [{ author: '1', text: '原句', at: NOW }] }]
  const notSelected = [{ bvid: 'BV1test', rootId: '2', reason: '剩余额度不足' }]
  const skipCounts = { 'tail-too-old': 2, quota: 1 }
  const sends = [{ bvid: 'BV1test', rootId: '1', status: 'sent', rpid: '9', at: NOW }]
  const view = toResultView({
    mode: 'auto', outcome: 'chosen', examined: {}, picks, evaluated, notSelected, skipCounts, sends,
  })
  assert.deepEqual(view.picks, picks)
  assert.deepEqual(view.evaluated, evaluated)
  assert.deepEqual(view.notSelected, notSelected)
  assert.deepEqual(view.skipCounts, skipCounts)
  assert.deepEqual(view.sends, sends)

  const empty = toResultView({ mode: 'readonly', outcome: 'none' })
  assert.deepEqual(empty.picks, [])
  assert.deepEqual(empty.evaluated, [])
  assert.deepEqual(empty.notSelected, [])
  assert.deepEqual(empty.skipCounts, {})
  assert.deepEqual(empty.sends, [])
})
