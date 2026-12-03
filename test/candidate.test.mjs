import { test } from 'node:test'
import assert from 'node:assert/strict'
import { findCandidate } from '../lib/candidate.mjs'

const now = Date.UTC(2026, 11, 2)
function sample(lines, age = 0) {
  return {
    complete: true, tags: ['玩机器'], accountId: '专用号',
    entries: lines.map(([author, text], i) => ({
      id: String(i + 1), rootId: i ? '1' : '0', author, text,
      hasMention: false, at: now - age - lines.length + i + 1,
    })),
  }
}
test('主评论参与匹配，保留末句原文，72 小时边界包含在内', () => {
  const lines = [['甲', '梗'], ['乙', ' 梗 ']]
  const limit = 72 * 3600_000
  assert.equal(findCandidate(sample(lines, limit), now).text, ' 梗 ')
  assert.equal(findCandidate(sample(lines, limit + 1), now), null)
})
test('讨论转向、同人连发、已经参与、只有精选预览均跳过', () => {
  for (const lines of [
    [['甲','梗'],['乙','梗'],['丙','善意对比']],
    [['甲','梗'],['甲','梗']],
    [['专用号','别的话'],['乙','梗'],['丙','梗']],
  ]) assert.equal(findCandidate(sample(lines), now), null)
  const thread = sample([['甲','梗'],['乙','梗']])
  assert.equal(findCandidate({ ...thread, complete: false }, now), null)
})
test('三个不同账号逐字复读提供常见反应所需证据，实际提及直接跳过', () => {
  const thread = sample([['甲','确实'],['乙','确实'],['丙','确实']])
  assert.equal(findCandidate(thread, now).threeAuthors, true)
  thread.entries[2].hasMention = true
  assert.equal(findCandidate(thread, now), null)
})
