import { test } from 'node:test'
import assert from 'node:assert/strict'
import { findCandidate } from '../lib/candidate.mjs'

const now = Date.UTC(2026, 11, 2)
const LIMIT = 72 * 3600_000

function sample(lines, age = 0) {
  return {
    complete: true, tags: ['玩机器'], accountId: '专用号',
    entries: lines.map(([author, text], i) => ({
      id: String(i + 1), rootId: i ? '1' : '0', author, text,
      hasMention: false, at: now - age - lines.length + i + 1,
    })),
  }
}

test('主评论参与匹配：主评论与第一条回复复读即可成候选，保留末句原文', () => {
  const candidate = findCandidate(sample([['甲', '梗'], ['乙', ' 梗 ']]), now)
  assert.equal(candidate.text, ' 梗 ')
  assert.equal(candidate.rootId, '1')
  assert.equal(candidate.threeAuthors, false)
  // 缺少“玩机器”标签的视频不进候选。
  assert.equal(findCandidate({ ...sample([['甲', '梗'], ['乙', '梗']]), tags: ['CS2'] }, now), null)
})

test('回看窗口含边界：末句恰好 72 小时前仍可，超过 1 毫秒即跳过', () => {
  assert.equal(findCandidate(sample([['甲', '梗'], ['乙', '梗']], LIMIT), now).text, '梗')
  assert.equal(findCandidate(sample([['甲', '梗'], ['乙', '梗']], LIMIT + 1), now), null)
})

test('常见反应须三个不同账号连续复读，主评论可算第一句', () => {
  const three = sample([['甲', '确实'], ['乙', '确实'], ['丙', '确实']])
  assert.equal(findCandidate(three, now).threeAuthors, true)
  // 只有两个账号复读时仍是候选（普通接梗），但不具备常见反应所需的三人证据。
  assert.equal(findCandidate(sample([['甲', '确实'], ['乙', '确实']]), now).threeAuthors, false)
  // 第三人换回已有账号不算三人连续复读。
  assert.equal(findCandidate(sample([['甲', '确实'], ['乙', '确实'], ['乙', '确实']]), now), null)
})

test('同人连发不进入候选', () => {
  assert.equal(findCandidate(sample([['甲', '梗'], ['甲', '梗']]), now), null)
  assert.equal(findCandidate(sample([['甲', '梗'], ['乙', '梗'], ['乙', '梗']]), now), null)
})

test('专用账号已经参与的楼跳过', () => {
  assert.equal(findCandidate(sample([['专用号', '别的话'], ['乙', '梗'], ['丙', '梗']]), now), null)
})

test('实际提及不进入候选', () => {
  const thread = sample([['甲', '梗'], ['乙', '梗']])
  thread.entries.at(-1).hasMention = true
  assert.equal(findCandidate(thread, now), null)
})

test('楼尾转向与只有精选预览均跳过', () => {
  assert.equal(findCandidate(sample([['甲', '梗'], ['乙', '梗'], ['丙', '善意对比']]), now), null)
  const preview = sample([['甲', '梗'], ['乙', '梗']])
  preview.complete = false
  assert.equal(findCandidate(preview, now), null)
})

test('不同主评论下的相同原文互不影响，各自以本楼根 ID 参与', () => {
  const a = {
    complete: true, tags: ['玩机器'], accountId: '专用号',
    entries: [
      { id: '100', rootId: '0', author: '甲', text: '同一个梗', at: now - 2000, hasMention: false },
      { id: '101', rootId: '100', author: '乙', text: ' 同一个梗 ', at: now - 1000, hasMention: false },
    ],
  }
  const b = {
    complete: true, tags: ['玩机器'], accountId: '专用号',
    entries: [
      { id: '200', rootId: '0', author: '丙', text: '同一个梗', at: now - 2000, hasMention: false },
      { id: '201', rootId: '200', author: '丁', text: '同一个梗', at: now - 500, hasMention: false },
    ],
  }
  assert.deepEqual(findCandidate(a, now), { rootId: '100', text: ' 同一个梗 ', lastAt: now - 1000, threeAuthors: false })
  assert.deepEqual(findCandidate(b, now), { rootId: '200', text: '同一个梗', lastAt: now - 500, threeAuthors: false })
})
