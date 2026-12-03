import { test } from 'node:test'
import assert from 'node:assert/strict'
import { discoverVideos } from '../lib/video.mjs'
import { NOW } from './fixtures/bili-synthetic.mjs'

function video(bvid, pubdate = NOW, aid = 1000) {
  return { bvid, aid, title: `视频 ${bvid}`, author: '测试作者', pubdate }
}

function fakeVideoClient({ pages = {}, tagsByBvid = {} } = {}) {
  const calls = { search: [], tags: [] }
  return {
    calls,
    async searchVideos({ order, page, pageSize, signal }) {
      calls.search.push({ order, page, pageSize, signal })
      const found = pages[`${order}:${page}`]
      return found ?? { ok: true, videos: [], numResults: 0 }
    },
    async tagsOf(bvid, { signal } = {}) {
      calls.tags.push({ bvid, signal })
      const found = tagsByBvid[bvid]
      if (found && found.ok === false) return found
      return { ok: true, tags: found ?? ['玩机器'] }
    },
  }
}

test('最新投稿与综合排序合并去重，保留重新活跃的老视频', async () => {
  const client = fakeVideoClient({
    pages: {
      'pubdate:1': { ok: true, videos: [video('BVnew1', NOW), video('BVold', NOW - 500 * 86400_000)] },
      'pubdate:2': { ok: true, videos: [video('BVnew2', NOW - 86400_000)] },
      'totalrank:1': { ok: true, videos: [video('BVold', NOW - 500 * 86400_000), video('BVtotal1', NOW - 900 * 86400_000)] },
      'totalrank:2': { ok: true, videos: [video('BVtotal2', NOW - 400 * 86400_000)] },
    },
  })
  const res = await discoverVideos(client, { now: NOW })
  assert.equal(res.ok, true)
  assert.deepEqual(res.videos.map(item => item.bvid), ['BVnew1', 'BVold', 'BVnew2', 'BVtotal1', 'BVtotal2'])
  assert.deepEqual(res.coverage, { searched: 5, tagged: 5, videos: 5 })
  assert.deepEqual(client.calls.search.map(call => `${call.order}:${call.page}:${call.pageSize}`), [
    'pubdate:1:20', 'pubdate:2:20', 'totalrank:1:20', 'totalrank:2:20',
  ])
  const old = res.videos.find(item => item.bvid === 'BVtotal1')
  assert.ok(old.pubdate < NOW - 300 * 86400_000, '不按发布时间过滤老视频')
  assert.deepEqual(res.videos[0].tags, ['玩机器'])
})

test('按实际标签精确核对，非精确“玩机器”候选被丢弃', async () => {
  const client = fakeVideoClient({
    pages: { 'pubdate:1': { ok: true, videos: [video('BV1'), video('BV2'), video('BV3')] } },
    tagsByBvid: {
      BV1: ['FPS', '玩机器'],
      BV2: ['CSGO玩机器', 'CS2'],
      BV3: ['玩机器', 'CS2'],
    },
  })
  const res = await discoverVideos(client, { now: NOW, pagesPerOrder: 1 })
  assert.equal(res.ok, true)
  assert.deepEqual(res.videos.map(item => item.bvid), ['BV1', 'BV3'])
  assert.deepEqual(res.coverage, { searched: 3, tagged: 2, videos: 2 })
  assert.deepEqual(client.calls.tags.map(call => call.bvid), ['BV1', 'BV2', 'BV3'])
})

test('最多返回 20 个视频，达到上限后不再核对标签', async () => {
  const many = Array.from({ length: 20 }, (_, i) => video(`BVp${i}`))
  const more = Array.from({ length: 5 }, (_, i) => video(`BVq${i}`))
  const client = fakeVideoClient({
    pages: {
      'pubdate:1': { ok: true, videos: many },
      'pubdate:2': { ok: true, videos: more },
    },
  })
  const res = await discoverVideos(client, { now: NOW })
  assert.equal(res.ok, true)
  assert.equal(res.videos.length, 20)
  assert.deepEqual(res.coverage, { searched: 25, tagged: 20, videos: 20 })
  assert.equal(client.calls.tags.length, 20, '达到上限后停止逐条核对')
  assert.equal(client.calls.tags.at(-1).bvid, 'BVp19')
})

test('检索或标签读取失败时原样返回错误，不再继续', async () => {
  const searchError = { kind: 'rate-limit', code: -412, message: '请求被拦截', at: NOW, retryAfterMs: 2000 }
  const searchClient = fakeVideoClient({
    pages: { 'pubdate:1': { ok: false, error: searchError } },
  })
  const searchRes = await discoverVideos(searchClient, { now: NOW })
  assert.deepEqual(searchRes, { ok: false, error: searchError })

  const tagError = { kind: 'verification', code: -352, message: '-352', at: NOW }
  const tagClient = fakeVideoClient({
    pages: { 'pubdate:1': { ok: true, videos: [video('BV1'), video('BV2')] } },
    tagsByBvid: { BV1: { ok: false, error: tagError } },
  })
  const tagRes = await discoverVideos(tagClient, { now: NOW, pagesPerOrder: 1 })
  assert.deepEqual(tagRes, { ok: false, error: tagError })
  assert.equal(tagClient.calls.tags.length, 1)
})

test('pagesPerOrder 与 maxVideos 可收紧，signal 透传给每次读取', async () => {
  const controller = new AbortController()
  const client = fakeVideoClient({
    pages: { 'pubdate:1': { ok: true, videos: [video('BV1'), video('BV2'), video('BV3')] } },
  })
  const res = await discoverVideos(client, {
    now: NOW, maxVideos: 2, pagesPerOrder: 1, signal: controller.signal,
  })
  assert.deepEqual(res.videos.map(item => item.bvid), ['BV1', 'BV2'])
  assert.equal(res.coverage.videos, 2)
  assert.equal(client.calls.search.length, 2, '每个排序只取 1 页')
  assert.ok(client.calls.search.every(call => call.signal === controller.signal))
  assert.ok(client.calls.tags.every(call => call.signal === controller.signal))
})
