// 跟楼记录存储与工作区匹配（公开版契约 §9）。
//
// 记录是独立于 state.json 的只读历史：这里锁定文件形状、轮内按视频分组、
// 只保留最近 50 轮，以及「会话在不在记录工作区里」的匹配语义。
// 全部离线：只用临时目录与内存数据。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  appendRoundRecord,
  buildRoundRecord,
  confirmRecordRound,
  normalizeWorkspacePath,
  readRecords,
  recordsFile,
  recordsSummary,
  sessionScope,
} from '../lib/records.mjs'

const NOW = Date.parse('2026-12-04T12:00:00.000Z')
const HOUR = 3600_000

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'repeat-records-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const skipCounts = (overrides = {}) => ({
  incomplete: 0,
  'tail-too-old': 0,
  'same-author': 0,
  'text-differs': 0,
  'common-reaction': 0,
  'account-participated': 0,
  'already-attempted': 0,
  mention: 0,
  'model-skip': 0,
  quota: 0,
  'round-limit': 0,
  'read-error': 0,
  'no-roots': 0,
  ...overrides,
})

function candidate(overrides = {}) {
  return {
    bvid: 'BV1recA',
    aid: 1001,
    rootId: '5001',
    link: 'https://www.bilibili.com/video/BV1recA#reply5001',
    text: '原句跟一句',
    rootText: '主楼：这波走位像开挂',
    lastAt: NOW - HOUR,
    author: 'author-tail',
    reason: '楼尾复读成立',
    evidence: ['证据一'],
    decision: 'follow',
    context: [
      { author: 'author-root', text: '主楼：这波走位像开挂', at: NOW - 3 * HOUR },
      { author: 'author-tail', text: '原句跟一句', at: NOW - HOUR },
    ],
    status: 'candidate',
    place: 1,
    ...overrides,
  }
}

/** 契约 §5 的 runRound 结果子集；records 只消费这些字段。 */
function roundResult(overrides = {}) {
  return {
    mode: 'auto',
    startedAt: NOW,
    finishedAt: NOW + 5000,
    outcome: 'chosen',
    reason: '已跟楼',
    error: null,
    examined: {
      videos: 1,
      roots: 2,
      threads: 2,
      candidates: 2,
      perVideo: [{ bvid: 'BV1recA', title: '视频甲', target: 20, read: 2, status: 'short' }],
    },
    picks: [{ bvid: 'BV1recA', rootId: '5001', link: candidate().link, text: '原句跟一句' }],
    evaluated: [
      candidate({ status: 'sent' }),
      candidate({
        rootId: '5002',
        text: '换个楼尾',
        reason: '模型判断不跟',
        decision: 'skip',
        status: 'skipped',
        place: 2,
      }),
    ],
    sends: [{ bvid: 'BV1recA', rootId: '5001', status: 'sent', rpid: 'rpid-1', at: NOW + 1000, error: null }],
    notSelected: [{ bvid: 'BV1recA', rootId: '5002', reason: '模型跳过：模型判断不跟' }],
    skipCounts: skipCounts({ 'model-skip': 1 }),
    ...overrides,
  }
}

test('RoundRecord 形状与契约 §9 一致：轮次头、13 键 skipCounts、回执与未选原因都保留', () => {
  const record = buildRoundRecord(roundResult())

  assert.deepEqual(Object.keys(record).sort(), [
    'error', 'examined', 'finishedAt', 'groups', 'id', 'mode',
    'notSelected', 'outcome', 'reason', 'sends', 'skipCounts', 'startedAt',
  ])
  assert.equal(record.id, `${NOW}-auto`)
  assert.equal(record.mode, 'auto')
  assert.equal(record.startedAt, NOW)
  assert.equal(record.finishedAt, NOW + 5000)
  assert.equal(record.outcome, 'chosen')
  assert.equal(record.reason, '已跟楼')
  assert.equal(record.error, null)
  assert.deepEqual(record.examined, {
    videos: 1,
    roots: 2,
    threads: 2,
    candidates: 2,
    perVideo: [{ bvid: 'BV1recA', title: '视频甲', target: 20, read: 2, status: 'short' }],
  })
  assert.deepEqual(record.skipCounts, skipCounts({ 'model-skip': 1 }))
  assert.deepEqual(record.sends, [{ bvid: 'BV1recA', rootId: '5001', status: 'sent', rpid: 'rpid-1', at: NOW + 1000, error: null }])
  assert.deepEqual(record.notSelected, [{ bvid: 'BV1recA', rootId: '5002', reason: '模型跳过：模型判断不跟' }])

  // 候选字段与契约 §9 的 CandidateRecord 一一对应；回执把候选状态改成 sent 并带 rpid。
  assert.equal(record.groups.length, 1)
  const [group] = record.groups
  assert.deepEqual(Object.keys(group).sort(), ['bvid', 'read', 'rounds', 'status', 'target', 'title'])
  assert.equal(group.bvid, 'BV1recA')
  assert.equal(group.title, '视频甲')
  assert.equal(group.rounds.length, 2)
  assert.deepEqual(Object.keys(group.rounds[0]).sort(), [
    'author', 'bvid', 'context', 'decision', 'evidence', 'lastAt', 'link',
    'place', 'reason', 'rootId', 'rootText', 'rpid', 'selected', 'status', 'text',
  ])
  assert.deepEqual(group.rounds[0], {
    bvid: 'BV1recA',
    rootId: '5001',
    link: candidate().link,
    text: '原句跟一句',
    rootText: '主楼：这波走位像开挂',
    context: candidate().context,
    lastAt: NOW - HOUR,
    author: 'author-tail',
    decision: 'follow',
    selected: true,
    place: 1,
    status: 'sent',
    reason: '楼尾复读成立',
    evidence: ['证据一'],
    rpid: 'rpid-1',
  })
  assert.equal(group.rounds[1].status, 'skipped')
  assert.equal(group.rounds[1].selected, false)
  assert.equal(group.rounds[1].rpid, null)
  assert.equal(group.rounds[1].decision, 'skip')
})

test('轮内按视频分组：候选落到各自视频组，组序与覆盖顺序一致', () => {
  const result = roundResult({
    examined: {
      videos: 2,
      roots: 2,
      threads: 2,
      candidates: 2,
      perVideo: [
        { bvid: 'BV1recA', title: '视频甲', target: 20, read: 1, status: 'ok' },
        { bvid: 'BV1recB', title: '视频乙', target: 10, read: 1, status: 'ok' },
      ],
    },
    evaluated: [
      candidate({ bvid: 'BV1recB', rootId: '9001', link: 'https://www.bilibili.com/video/BV1recB#reply9001', text: '视频乙的楼尾', place: 1, status: 'candidate' }),
      candidate({ bvid: 'BV1recA', rootId: '5001', text: '视频甲的楼尾', place: 2, status: 'candidate' }),
    ],
    picks: [],
    sends: [],
    notSelected: [],
  })
  const record = buildRoundRecord(result)

  assert.deepEqual(record.groups.map((group) => group.bvid), ['BV1recA', 'BV1recB'])
  assert.deepEqual(record.groups[0].rounds.map((item) => item.rootId), ['5001'])
  assert.deepEqual(record.groups[1].rounds.map((item) => item.rootId), ['9001'])
  assert.equal(record.groups[1].rounds[0].text, '视频乙的楼尾')
})

test('写入按新到旧追加并可裁剪到 50 轮：只保留最新的 50 轮', (t) => {
  const dir = tempDir(t)
  const file = recordsFile(dir)
  assert.equal(file, join(dir, 'records.json'))

  // 从早到晚追加 55 轮：文件里只留最近 50 轮，读取默认新到旧。
  for (let index = 0; index < 55; index += 1) {
    appendRoundRecord(file, roundResult({ startedAt: NOW + index * HOUR, finishedAt: NOW + index * HOUR + 1000 }))
  }
  const all = readRecords(file)
  assert.equal(all.total, 50)
  assert.equal(all.rounds.length, 20, '默认 limit=20')
  assert.equal(all.rounds[0].id, `${NOW + 54 * HOUR}-auto`, '最新一轮在前')
  assert.equal(all.rounds[19].id, `${NOW + 35 * HOUR}-auto`)

  const limited = readRecords(file, { limit: 60 })
  assert.equal(limited.rounds.length, 50, 'limit 上限 50')
  assert.equal(limited.rounds.at(-1).id, `${NOW + 5 * HOUR}-auto`, '最早的 5 轮被裁掉')
})

test('读取边界：limit 收敛到 1–50；空文件/损坏文件视为空记录', (t) => {
  const dir = tempDir(t)
  const file = recordsFile(dir)

  assert.deepEqual(readRecords(file), { total: 0, rounds: [] })
  assert.deepEqual(readRecords(file, { limit: 0 }).rounds, [])

  appendRoundRecord(file, roundResult({ startedAt: NOW, finishedAt: NOW + 1 }))
  appendRoundRecord(file, roundResult({ startedAt: NOW + HOUR, finishedAt: NOW + HOUR + 1 }))
  assert.equal(readRecords(file, { limit: 0 }).rounds.length, 1)
  assert.equal(readRecords(file, { limit: -3 }).rounds.length, 1)
  assert.equal(readRecords(file, { limit: 1.9 }).rounds.length, 1)
  assert.equal(readRecords(file, { limit: '2' }).rounds.length, 2)

  writeFileSync(file, '{不是合法 JSON', 'utf8')
  assert.deepEqual(readRecords(file), { total: 0, rounds: [] })
})

test('原子写失败向调用方抛错（由 engine 记 warn），不会悄悄当作已写入', (t) => {
  const dir = tempDir(t)
  const file = recordsFile(dir)
  // 用一个同名目录占住目标路径：临时文件 rename 一定失败。
  mkdirSync(file)
  assert.throws(() => appendRoundRecord(file, roundResult()))
})

test('recordsSummary：设置页/status 用的总数与最新轮次摘要', (t) => {
  const dir = tempDir(t)
  const file = recordsFile(dir)
  assert.deepEqual(recordsSummary(file), { total: 0, latestId: null, latestAt: null })

  appendRoundRecord(file, roundResult({ startedAt: NOW, finishedAt: NOW + 1 }))
  appendRoundRecord(file, roundResult({ startedAt: NOW + HOUR, finishedAt: NOW + HOUR + 7 }))
  assert.deepEqual(recordsSummary(file), {
    total: 2,
    latestId: `${NOW + HOUR}-auto`,
    latestAt: NOW + HOUR + 7,
  })
})

test('confirmRecordRound：对应轮次的 pending 候选改成 sent 并带 rpid/时间，其他轮次不动', (t) => {
  const dir = tempDir(t)
  const file = recordsFile(dir)
  // 最新一轮：回执 unknown（未确定）→ 候选状态 pending。
  appendRoundRecord(file, roundResult({
    sends: [{ bvid: 'BV1recA', rootId: '5001', status: 'unknown', rpid: null, at: NOW + 1000, error: null }],
    evaluated: [candidate({ status: 'pending' })],
    picks: [{ bvid: 'BV1recA', rootId: '5001', link: candidate().link, text: '原句跟一句' }],
  }))
  // 更早一轮：不含该栋楼，必须保持原样。
  appendRoundRecord(file, roundResult({
    startedAt: NOW - 6 * HOUR,
    finishedAt: NOW - 6 * HOUR + 5000,
    examined: { videos: 0, roots: 0, threads: 0, candidates: 0, perVideo: [] },
    picks: [],
    evaluated: [],
    sends: [],
    notSelected: [],
  }))

  const confirmedAt = NOW + 30_000
  assert.equal(confirmRecordRound({ dir, bvid: 'BV1recA', rootId: '5001', rpid: '9001', at: confirmedAt }), true)

  const { rounds } = readRecords(file)
  const latest = rounds.find((round) => round.id === `${NOW}-auto`)
  const group = latest.groups.find((item) => item.bvid === 'BV1recA')
  assert.equal(group.rounds[0].status, 'sent', '候选状态从 pending 改成 sent')
  assert.equal(group.rounds[0].rpid, '9001')
  // 逐栋回执同步成 sent，确认时间写进回执，页面不会一边 sent 一边 unknown。
  assert.equal(latest.sends[0].status, 'sent')
  assert.equal(latest.sends[0].rpid, '9001')
  assert.equal(latest.sends[0].at, confirmedAt)
  // 其他轮次完全不动。
  const older = rounds.find((round) => round.id === `${NOW - 6 * HOUR}-auto`)
  assert.deepEqual(older.sends, [])
  assert.deepEqual(older.groups, [])
})

test('confirmRecordRound：文件缺失、轮次/楼不在或没有 pending 候选时静默返回且不写文件', (t) => {
  const dir = tempDir(t)
  const file = recordsFile(dir)

  // 记录文件不存在：视为空记录，不创建文件。
  assert.equal(confirmRecordRound({ dir, bvid: 'BV1recA', rootId: '5001', rpid: '9001', at: NOW }), false)
  assert.equal(existsSync(file), false)

  appendRoundRecord(file, roundResult())
  const before = readFileSync(file, 'utf8')
  assert.equal(confirmRecordRound({ dir, bvid: 'BV1missing', rootId: '1', rpid: '9001', at: NOW }), false)
  // 该候选已是 sent，没有 pending 可改：同样静默返回。
  assert.equal(confirmRecordRound({ dir, bvid: 'BV1recA', rootId: '5001', rpid: '9001', at: NOW }), false)
  assert.equal(readFileSync(file, 'utf8'), before, '没有命中时不重写文件')
})

test('旧/坏记录安全回读：缺字段或非法候选被规范化，不阻塞读取', (t) => {
  const dir = tempDir(t)
  const file = recordsFile(dir)
  writeFileSync(file, JSON.stringify({
    version: 1,
    rounds: [
      {
        id: `${NOW}-readonly`,
        mode: 'bogus',
        startedAt: NOW,
        finishedAt: '坏时间',
        outcome: 'bogus',
        examined: { perVideo: [{ bvid: 'BV1bad', status: 'bogus' }] },
        groups: [
          { bvid: 'BV1bad', title: '坏视频', rounds: [{ rootId: '1', decision: 'bogus', status: 'bogus', rpid: 0 }] },
          null,
        ],
        skipCounts: { incomplete: '2', '未知键': 9 },
        sends: [{ bvid: 'BV1bad', rootId: '1', status: 'bogus' }],
        notSelected: [{ bvid: 'BV1bad' }, null],
      },
      { startedAt: 'not-a-number' },
    ],
  }), 'utf8')

  const { total, rounds } = readRecords(file)
  assert.equal(total, 1, '没有开始时间的轮次被丢弃')
  assert.equal(rounds.length, 1)
  const [round] = rounds
  assert.equal(round.mode, 'readonly', '非法 mode 回到只读')
  assert.equal(round.outcome, 'error', '非法 outcome 归为出错')
  assert.equal(round.finishedAt, NOW, '坏 finishedAt 回落到 startedAt')
  assert.deepEqual(round.skipCounts, skipCounts({ incomplete: 2 }), '只保留 13 个已知键并转数字')
  assert.equal(round.groups.length, 1)
  assert.equal(round.groups[0].rounds[0].decision, 'skip')
  assert.equal(round.groups[0].rounds[0].status, 'skipped')
  assert.equal(round.groups[0].rounds[0].rpid, null)
  assert.deepEqual(round.sends, [])
  assert.deepEqual(round.notSelected, [])
})

test('工作区路径规范化：正反斜杠、大小写与尾部斜杠都视为同一路径', () => {
  assert.equal(normalizeWorkspacePath('D:\\6657-Repeat\\'), 'd:/6657-repeat')
  assert.equal(normalizeWorkspacePath('d:/6657-repeat///'), 'd:/6657-repeat')
  assert.equal(normalizeWorkspacePath(''), '')
  assert.equal(normalizeWorkspacePath(null), '')
})

test('session-scope match：无 scope 恒匹配；有 scope 按规范化路径比对会话所属工作区', () => {
  const workspaces = [
    { path: 'D:\\6657-Repeat\\', title: '工作区甲', sessionIds: ['S-1', 'S-2'] },
    { path: 'E:/other', title: '工作区乙', sessionIds: ['S-9'] },
  ]

  // 没配 recordsWorkspace ⇒ 不按工作区限制，任何会话都匹配（前端据此不注册视图，见契约 §9）。
  // workspace 仍如实返回会话当前所在工作区，便于诊断；匹配只看 match。
  assert.deepEqual(sessionScope({ scope: '', session: 'S-9', workspaces }), {
    ok: true,
    session: 'S-9',
    scope: '',
    workspace: { path: 'E:/other', name: '工作区乙' },
    match: true,
  })

  // 正反斜杠与大小写不同仍命中；返回命中的工作区路径与名称。
  const hit = sessionScope({ scope: 'd:/6657-repeat', session: 'S-1', workspaces })
  assert.equal(hit.match, true)
  assert.equal(hit.workspace.path, 'D:\\6657-Repeat\\')
  assert.equal(hit.workspace.name, '工作区甲')

  assert.equal(sessionScope({ scope: 'D:/6657-repeat', session: 'S-9', workspaces }).match, false)
  assert.equal(sessionScope({ scope: 'D:/6657-repeat', session: '', workspaces }).match, false)
  // 宿主没有 workspaceRegistry：取不到列表就是空数组，一律不匹配。
  assert.equal(sessionScope({ scope: 'D:/6657-repeat', session: 'S-1', workspaces: [] }).match, false)
  assert.equal(sessionScope({ scope: 'D:/6657-repeat', session: 'S-1' }).match, false)
})
