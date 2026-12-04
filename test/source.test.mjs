import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createBiliSource } from '../lib/source.mjs'
import {
  WTS, AID, BVID, rootComment, replyComment,
} from './fixtures/bili-synthetic.mjs'

function fakeClient({ rootsPages = {}, rootsResult, threadResult, pages = {}, tags = {} } = {}) {
  const calls = []
  return {
    calls,
    async searchVideos({ order, page, pageSize, signal }) {
      calls.push({ type: 'search', order, page, pageSize, signal })
      return pages[`${order}:${page}`] ?? { ok: true, videos: [], numResults: 0 }
    },
    async tagsOf(bvid, { signal } = {}) {
      calls.push({ type: 'tags', bvid, signal })
      const entry = tags[bvid]
      if (entry && entry.ok === false) return entry
      return { ok: true, tags: entry ?? ['玩机器'] }
    },
    async hotRoots(args) {
      calls.push({ type: 'hotRoots', ...args })
      if (rootsResult !== undefined) return rootsResult
      const list = rootsPages[args.pn] ?? []
      return { ok: true, roots: list, total: list.length }
    },
    async threadReplies(args) {
      calls.push({ type: 'threadReplies', ...args })
      return threadResult
    },
  }
}

const video = { bvid: BVID, aid: AID, title: '玩机器 切片', tags: ['玩机器'] }
const rootsOf = (from, count) => Array.from({ length: count }, (_, i) => rootComment(from + i))
const hotRootPages = client => client.calls.filter(call => call.type === 'hotRoots').map(call => call.pn)

test('hotRoots 目标 40 时翻到第二页，按 rpid 去重后统计不同主楼', async () => {
  const page1 = rootsOf(1, 20)
  // 第二页重复 5 栋 + 20 栋新楼：去重后正好 40 栋不同主楼。
  const page2 = [...rootsOf(1, 5), ...rootsOf(21, 20)]
  const client = fakeClient({ rootsPages: { 1: page1, 2: page2 } })
  const source = createBiliSource({ client })
  const res = await source.hotRoots(video, { target: 40 })

  assert.equal(res.error, undefined)
  assert.deepEqual(res.coverage, { target: 40, read: 40 })
  assert.equal(res.roots.length, 40)
  assert.equal(new Set(res.roots.map(root => root.id)).size, 40, '按 rpid 去重后不同主楼数等于实读')
  assert.deepEqual(hotRootPages(client), [1, 2], '40 档必须读第二页')
})

test('hotRoots 超过目标时截断，read 不超过目标也不多读页', async () => {
  const client = fakeClient({ rootsPages: { 1: rootsOf(1, 20), 2: rootsOf(21, 20) } })
  const res = await createBiliSource({ client }).hotRoots(video, { target: 10 })

  assert.deepEqual(res.coverage, { target: 10, read: 10 })
  assert.equal(res.roots.length, 10)
  assert.deepEqual(hotRootPages(client), [1], '读满 10 栋就停，不读第二页')
})

test('hotRoots 读不满时 read 反映实际拿到的主楼数（匿名只返回几栋）', async () => {
  const comments = rootsOf(1, 3)
  comments[2].content.members = [{ mid: '123456' }]
  const client = fakeClient({ rootsPages: { 1: comments } })
  const res = await createBiliSource({ client }).hotRoots(video, { target: 20 })

  assert.equal(res.error, undefined)
  assert.deepEqual(res.coverage, { target: 20, read: 3 })
  assert.equal(res.roots.length, 3)
  assert.equal(res.roots[0].raw, comments[0], '原始 comment 只用于进程内传递')
  assert.deepEqual(res.roots[0], {
    id: '800000000001', rootId: '0', author: '900000001', text: '主评论内容1',
    at: (WTS + 1) * 1000, hasMention: false,
  })
  assert.equal(res.roots[0].hasMention, false)
  assert.equal(res.roots[2].hasMention, true)
  assert.equal(res.roots.length, 3)
  // 空页不当作软限流重试：读到空页即到底，read 如实小于目标。
  assert.deepEqual(hotRootPages(client), [1, 2])
  const plain = JSON.parse(JSON.stringify(res.roots[0]))
  assert.equal('raw' in plain, false)
  assert.equal(JSON.stringify(res.roots[0]).includes('"rcount"'), false)
  assert.equal(client.calls[0].aid, AID)
})

test('hotRoots 默认目标为 20，主楼 ctime 无效时不计入实读', async () => {
  const comments = rootsOf(1, 5)
  delete comments[1].ctime
  const client = fakeClient({ rootsPages: { 1: comments } })
  const res = await createBiliSource({ client }).hotRoots(video)

  assert.deepEqual(res.coverage, { target: 20, read: 4 })
  assert.equal(res.roots.length, 4, '无法核实时间的楼不能算实读')
  assert.equal(res.roots.some(root => root.id === String(comments[1].rpid)), false)
})

test('thread 用原始主评论与楼中楼拼出完整楼尾：去重、按时间升序、rootId 归属', async () => {
  const root = rootComment(1)
  const replies = [
    replyComment(3, root.rpid),
    replyComment(1, root.rpid),
    replyComment(2, root.rpid),
    replyComment(1, root.rpid), // 重复回复 ID 只保留一次
  ]
  const client = fakeClient({
    rootsPages: { 1: [root] },
    threadResult: { ok: true, replies, complete: true, pagesRead: 1 },
  })
  const source = createBiliSource({ client })
  const { roots } = await source.hotRoots(video)
  const res = await source.thread(video, roots[0])

  assert.equal(res.error, undefined)
  assert.equal(res.complete, true)
  assert.deepEqual(res.coverage, { replies: 3, read: 3 })
  assert.deepEqual(res.entries.map(entry => entry.id), ['800000000001', '810000000001', '810000000002', '810000000003'])
  assert.deepEqual(res.entries[0], {
    id: '800000000001', rootId: '0', author: '900000001', text: '主评论内容1',
    at: (WTS + 1) * 1000, hasMention: false,
  })
  for (const entry of res.entries.slice(1)) {
    assert.equal(entry.rootId, '800000000001')
    assert.equal(entry.text.startsWith('回复内容'), true)
  }
  const threadCall = client.calls.at(-1)
  assert.equal(threadCall.type, 'threadReplies')
  assert.equal(threadCall.aid, AID)
  assert.equal(threadCall.root, String(root.rpid))
  assert.equal(threadCall.expected, 3, '把主楼 rcount 作为期望子回复数传给读取层')
})

test('discover 返回视频、覆盖数与错误；成功时才上报进度', async () => {
  const progress = []
  const client = fakeClient({
    pages: {
      'pubdate:1': {
        ok: true,
        videos: [
          { bvid: 'BV1', aid: 1, title: '视频一', author: '甲', pubdate: WTS },
          { bvid: 'BV2', aid: 2, title: '视频二', author: '乙', pubdate: WTS },
        ],
      },
    },
    tags: { BV1: ['玩机器'], BV2: ['CS2'] },
  })
  const source = createBiliSource({ client, onProgress: event => progress.push(event) })
  const res = await source.discover()
  assert.equal(res.error, undefined)
  assert.deepEqual(res.videos.map(item => item.bvid), ['BV1'])
  assert.deepEqual(res.coverage, { searched: 2, tagged: 1, videos: 1 })
  assert.deepEqual(progress.map(event => event.phase), ['discover'])

  const error = { kind: 'auth', code: -101, message: '账号未登录', at: WTS * 1000 }
  const failing = fakeClient({ pages: { 'pubdate:1': { ok: false, error } } })
  const failed = await createBiliSource({ client: failing }).discover()
  assert.deepEqual(failed, { videos: [], coverage: { searched: 0, tagged: 0, videos: 0 }, error })
})

test('hotRoots 与 thread 的读取错误原样返回，不抛出', async () => {
  const rootsError = { kind: 'rate-limit', code: -509, message: '请求过于频繁', at: WTS * 1000, retryAfterMs: 3000 }
  const threadError = { kind: 'verification', code: -352, message: '-352', at: WTS * 1000 }
  const source = createBiliSource({
    client: fakeClient({
      rootsResult: { ok: false, error: rootsError },
      threadResult: { ok: false, error: threadError },
    }),
  })
  assert.deepEqual(await source.hotRoots(video, { target: 40 }), {
    roots: [], coverage: { target: 40, read: 0 }, error: rootsError,
  })
  const root = { id: '1', rootId: '0', author: 'a', text: 'x', at: 1, hasMention: false }
  assert.deepEqual(await source.thread(video, root), {
    entries: [], complete: false, coverage: { replies: 0, read: 0 }, error: threadError,
  })
})

test('工厂与单次调用的 signal 都透传给底层读取，进度带阶段与数量', async () => {
  const controller = new AbortController()
  const perCall = new AbortController()
  const progress = []
  const root = rootComment(1)
  const client = fakeClient({
    rootsPages: { 1: [root] },
    threadResult: { ok: true, replies: [replyComment(1, root.rpid)], complete: true, pagesRead: 1 },
  })
  const source = createBiliSource({ client, signal: controller.signal, onProgress: event => progress.push(event) })
  await source.hotRoots(video)
  assert.equal(client.calls[0].signal, controller.signal)
  await source.hotRoots(video, { signal: perCall.signal })
  assert.equal(client.calls[2].signal, perCall.signal)
  const { roots } = await source.hotRoots(video)
  await source.thread(video, roots[0])
  assert.equal(client.calls.at(-1).signal, controller.signal)
  assert.deepEqual(progress.map(event => event.phase), ['roots', 'roots', 'roots', 'threads'])
  assert.equal(progress[0].roots, 1)
  assert.match(progress[0].message, /1\/20/)
})
