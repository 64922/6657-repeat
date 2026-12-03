import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { toEntry, buildThread } from '../lib/thread.mjs'

const fixture = JSON.parse(readFileSync(new URL('./fixtures/bili-thread.json', import.meta.url), 'utf8'))

test('B 站主评论与子回复归一化为候选楼条目', () => {
  assert.deepEqual(toEntry(fixture.rootComment, '0'), {
    id: '265636002528',
    rootId: '0',
    author: '389254041',
    text: '主楼原句',
    at: 1749929400 * 1000,
    hasMention: false,
  })
  const mentioned = fixture.replies.find((reply) => reply.rpid === 265636030000)
  assert.deepEqual(toEntry(mentioned, '265636002528'), {
    id: '265636030000',
    rootId: '265636002528',
    author: '300',
    text: '@某人 看他',
    at: 1749929800 * 1000,
    hasMention: true,
  })
})

test('缺少 member 时退回评论顶层 mid，并保留原文首尾空白', () => {
  const entry = toEntry({ rpid: 9, mid: 42, ctime: 100, content: { message: ' 原句 ', members: [] } }, 77)
  assert.equal(entry.author, '42')
  assert.equal(entry.rootId, '77')
  assert.equal(entry.text, ' 原句 ')
  assert.equal(entry.at, 100000)
  assert.equal(entry.hasMention, false)
})

test('楼尾以主评论开头，回复按时间升序、按 rpid 去重并丢弃他楼回复', () => {
  const { entries, complete } = buildThread(fixture.rootComment, fixture.replies)
  assert.equal(complete, true)
  assert.deepEqual(entries.map((entry) => [entry.id, entry.rootId, entry.author, entry.text, entry.at]), [
    ['265636002528', '0', '389254041', '主楼原句', 1749929400 * 1000],
    ['265635998960', '265636002528', '100', '第一句', 1749929517 * 1000],
    ['265636010000', '265636002528', '200', '第二句', 1749929600 * 1000],
    ['265636030000', '265636002528', '300', '@某人 看他', 1749929800 * 1000],
  ])
  assert.equal(entries[3].hasMention, true)
})

test('complete 由调用方显式传入，默认为 true', () => {
  assert.equal(buildThread(fixture.rootComment, fixture.replies, false).complete, false)
})

test('没有可归入本楼的回复时楼尾只有主评论', () => {
  const onlyRoot = buildThread(fixture.rootComment, null)
  assert.equal(onlyRoot.entries.length, 1)
  assert.equal(onlyRoot.entries[0].rootId, '0')
  assert.equal(onlyRoot.complete, true)
})

test('缺少或非法 ctime 的回复被丢弃，不会落到 1970 年', () => {
  assert.equal(toEntry({ rpid: 5, member: { mid: '1' }, content: { message: '缺时间' } }, '1'), null)
  assert.equal(toEntry({ rpid: 6, ctime: 'not-a-time', member: { mid: '1' }, content: { message: '非法' } }, '1'), null)
  assert.equal(toEntry({ rpid: 7, ctime: 0, member: { mid: '1' }, content: { message: '零' } }, '1'), null)
  assert.equal(toEntry({ rpid: 8, ctime: -1, member: { mid: '1' }, content: { message: '负数' } }, '1'), null)

  const replies = [
    { rpid: 11, root: 265636002528, ctime: 1749929517, member: { mid: '100' }, content: { message: '正常' } },
    { rpid: 12, root: 265636002528, member: { mid: '200' }, content: { message: '缺时间' } },
    { rpid: 13, root: 265636002528, ctime: 'abc', member: { mid: '300' }, content: { message: '非法' } },
    { rpid: 14, root: 265636002528, ctime: 0, member: { mid: '400' }, content: { message: '零' } },
  ]
  assert.deepEqual(buildThread(fixture.rootComment, replies).entries.map((entry) => entry.id),
    ['265636002528', '11'])
})

test('主评论 ctime 无效时返回空楼尾并标记不完整', () => {
  assert.deepEqual(buildThread({ ...fixture.rootComment, ctime: undefined }, fixture.replies), { entries: [], complete: false })
  assert.deepEqual(buildThread({ ...fixture.rootComment, ctime: 0 }, fixture.replies, true), { entries: [], complete: false })
})
