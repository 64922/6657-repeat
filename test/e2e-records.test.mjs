// 工单 #20 端到端：一轮结束后 engine 把 RoundRecord 落进 records.json，
// 新进程（重新读文件）仍能追溯；登录失败、零发送的轮次同样有记录；
// 记录文件写失败只记 warn，不改变本轮结果。
//
// 只用真实的 lib/engine.mjs + lib/round.mjs + lib/records.mjs，外部世界
// （视频/主楼/楼尾/判读/发送/账号）全部用假实现；不联网、不发送任何真实评论。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createEngine } from '../lib/engine.mjs'
import { readJson, writeJsonAtomic } from '../lib/home.mjs'
import { appendRoundRecord, readRecords, recordsFile } from '../lib/records.mjs'
import { runRound } from '../lib/round.mjs'
import { emptyState, normalizeState } from '../lib/state.mjs'

const NOW = Date.parse('2026-12-04T12:00:00.000Z')
const HOUR = 3600_000
const UID = '10001'
const BVID = 'BV1recE2E20'
const AID = 9020
const ROOT_ID = '5201'
const TEXT = '原句 [doge]，接！'
const LINK = `https://www.bilibili.com/video/${BVID}#reply${ROOT_ID}`
const CONFIG = {
  autoEnabled: true,
  intervalHours: 6,
  dailyLimit: 3,
  lookbackHours: 72,
  roundLimit: 1,
  rootsTarget: 20,
  dshHome: '',
}
const VIDEO = { bvid: BVID, aid: AID, title: '【玩机器】跟楼记录端到端', tags: ['玩机器', 'CS2'] }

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

function makeWorld(clock) {
  return {
    clock,
    account: { ok: true, uid: UID, nickname: '合成专用号' },
    videos: [VIDEO],
    roots: [rootEntry()],
    thread: threadEntries(),
    sends: [],
    judge: { follow: true, commonReaction: false, reason: '合成判读：楼尾复读成立', evidence: ['回复乙'] },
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
        return { roots: structuredClone(world.roots), coverage: { target: 20, read: world.roots.length } }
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
      return structuredClone(world.judge)
    },
    async send({ video, root }) {
      world.sends.push({ bvid: video.bvid, rootId: String(root.id), text: TEXT, at: world.clock.current })
      return { status: 'sent', rpid: 'rpid-record-1', at: world.clock.current }
    },
  }
}

/** 每次调用等价于「新进程」：重新读 state.json，世界保留；记录文件独立于内存。 */
function openProcess({ stateFile, recordsPath, world, config = CONFIG, log, events }) {
  const state = normalizeState(readJson(stateFile, emptyState()))
  const engine = createEngine({
    getConfig: () => config,
    state,
    persist: async (snapshot) => {
      events?.push('persist')
      writeJsonAtomic(stateFile, snapshot)
    },
    makeDeps: async () => depsOf(world),
    runRound,
    appendRecord: (result) => {
      events?.push('append-record')
      return appendRoundRecord(recordsPath, result)
    },
    now: () => world.clock.current,
    log,
  })
  return { engine, state }
}

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'repeat-records-e2e-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('自动轮结束：records.json 落一轮，形状可追溯；新进程重读仍能看到该轮', async (t) => {
  const dir = tempDir(t)
  const stateFile = join(dir, 'state.json')
  const recordsPath = recordsFile(dir)
  const clock = { current: NOW }
  const world = makeWorld(clock)
  const events = []
  const first = openProcess({ stateFile, recordsPath, world, events })

  const result = await first.engine.start('auto', { wait: true })
  assert.equal(result.outcome, 'chosen')
  assert.equal(world.sends.length, 1)

  // 记录必须在状态落盘之后追加；失败也不会回头改变轮次（见后面的写失败用例）。
  assert.equal(events.at(-1), 'append-record')
  assert.equal(events.filter((event) => event === 'persist').length >= 1, true)

  const { total, rounds } = readRecords(recordsPath)
  assert.equal(total, 1)
  const round = rounds[0]
  assert.equal(round.id, `${NOW}-auto`)
  assert.equal(round.mode, 'auto')
  assert.equal(round.outcome, 'chosen')
  assert.equal(round.reason, result.reason)
  assert.deepEqual(round.examined, {
    videos: 1,
    roots: 1,
    threads: 1,
    candidates: 1,
    perVideo: [{ bvid: BVID, title: VIDEO.title, target: 20, read: 1, status: 'short' }],
  })

  // 按视频分组；候选保留主楼原文、拟发原文、上下文、理由/证据、时间与原楼，回执带 rpid。
  assert.equal(round.groups.length, 1)
  const [group] = round.groups
  assert.equal(group.bvid, BVID)
  assert.equal(group.title, VIDEO.title)
  assert.equal(group.rounds.length, 1)
  const [candidate] = group.rounds
  assert.equal(candidate.status, 'sent')
  assert.equal(candidate.rpid, 'rpid-record-1')
  assert.equal(candidate.selected, true)
  assert.equal(candidate.text, TEXT)
  assert.equal(candidate.rootText, '主楼：这波走位像开挂')
  assert.equal(candidate.link, LINK)
  assert.equal(candidate.lastAt, NOW - HOUR)
  assert.equal(candidate.reason, '合成判读：楼尾复读成立')
  assert.deepEqual(candidate.evidence, ['回复乙'])
  assert.equal(candidate.context[0].text, '主楼：这波走位像开挂')
  assert.equal(candidate.context.at(-1).text, TEXT)
  assert.deepEqual(round.sends, [{ bvid: BVID, rootId: ROOT_ID, status: 'sent', rpid: 'rpid-record-1', at: NOW, error: null }])
  assert.deepEqual(round.notSelected, [])

  // 新进程：重新创建 engine（state 重新从磁盘读），记录仍在文件里。
  const reopened = openProcess({ stateFile, recordsPath, world })
  const afterRestart = readRecords(recordsPath)
  assert.equal(afterRestart.total, 1)
  assert.equal(afterRestart.rounds[0].id, `${NOW}-auto`)
  assert.equal(reopened.state.running, undefined)
})

test('登录失败轮次也记录：outcome=error、失败原因可查、零发送', async (t) => {
  const dir = tempDir(t)
  const stateFile = join(dir, 'state.json')
  const recordsPath = recordsFile(dir)
  const clock = { current: NOW }
  const world = makeWorld(clock)
  world.account = { ok: false, error: { kind: 'auth', code: -101, message: '账号未登录', at: NOW } }
  const { engine } = openProcess({ stateFile, recordsPath, world })

  const result = await engine.start('auto', { wait: true })
  assert.equal(result.outcome, 'error')
  assert.equal(world.sends.length, 0)

  const { total, rounds } = readRecords(recordsPath)
  assert.equal(total, 1)
  assert.equal(rounds[0].mode, 'auto')
  assert.equal(rounds[0].outcome, 'error')
  assert.match(rounds[0].reason, /账号/)
  assert.equal(rounds[0].error.code, -101)
  assert.deepEqual(rounds[0].groups, [])
  assert.deepEqual(rounds[0].sends, [])
  // 登录失败轮同样能被新进程读到（重启后可追溯历史）。
  assert.equal(readRecords(recordsPath).rounds[0].id, `${NOW}-auto`)
})

test('零发送的只读试跑轮也记录：mode=readonly、outcome=none、sends 为空', async (t) => {
  const dir = tempDir(t)
  const stateFile = join(dir, 'state.json')
  const recordsPath = recordsFile(dir)
  const clock = { current: NOW }
  const world = makeWorld(clock)
  // 楼尾两句不一致：没有候选、没有发送，但这一轮仍应留下可查记录。
  world.thread = threadEntries().map((entry) => (
    entry.id === `${ROOT_ID}-r2` ? { ...entry, text: '楼尾换了一句，不再复读' } : entry
  ))
  const { engine } = openProcess({ stateFile, recordsPath, world })

  const result = await engine.start('readonly', { wait: true })
  assert.equal(result.outcome, 'none')
  assert.equal(world.sends.length, 0)

  const { rounds } = readRecords(recordsPath)
  assert.equal(rounds.length, 1)
  assert.equal(rounds[0].mode, 'readonly')
  assert.equal(rounds[0].outcome, 'none')
  assert.deepEqual(rounds[0].sends, [])
  assert.equal(rounds[0].examined.threads, 1)
  assert.equal(Number(rounds[0].skipCounts['text-differs']) >= 1, true, '普通未命中按原因计数')
})

test('记录文件写失败只记 warn：本轮结果与发送不受影响，状态仍正常落盘', async (t) => {
  const dir = tempDir(t)
  const stateFile = join(dir, 'state.json')
  // 用同名目录占住 records.json 路径：原子替换必然失败。
  const recordsPath = recordsFile(dir)
  mkdirSync(recordsPath)
  const clock = { current: NOW }
  const world = makeWorld(clock)
  const logs = []
  const { engine } = openProcess({
    stateFile,
    recordsPath,
    world,
    log: (level, message) => logs.push({ level, message }),
  })

  const result = await engine.start('auto', { wait: true })
  assert.equal(result.outcome, 'chosen')
  assert.equal(world.sends.length, 1, '记录写失败不能取消已经发生的发送')
  const saved = normalizeState(readJson(stateFile, null))
  assert.equal(saved.results.lastAuto.outcome, 'chosen')
  assert.equal(logs.some((line) => line.level === 'warn' && /跟楼记录/.test(line.message)), true)
  assert.deepEqual(readRecords(recordsPath), { total: 0, rounds: [] })
})
