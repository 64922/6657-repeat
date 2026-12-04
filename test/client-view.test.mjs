// 设置页纯展示逻辑的离线渲染测试。
//
// client.js 是经典脚本，由 DSH 的 __ModuleLoader__ 加载；这里用假 window/document/React
// 走真实注册路径，再直接渲染导出的纯组件（无 hooks），断言页面文案而不依赖 DOM。
// 覆盖两处容易回退的口径：平台等待与真实下次检查的并列展示、规则摘要的单一来源。

import { test } from 'node:test'
import assert from 'node:assert/strict'

const NOW = Date.parse('2026-12-03T12:00:00.000Z')
const HOUR = 3600_000

/** 只实现 createElement；被渲染的 ResultsSection / RulesSection 不含 hooks。 */
const fakeReact = {
  createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
  useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
  useEffect: () => {},
  useRef: (initial) => ({ current: initial }),
  Fragment: 'Fragment',
}

let counter = 0

async function loadClient() {
  const document = {
    createElement: () => ({ setAttribute() {}, remove() {} }),
    head: { appendChild() {} },
  }
  globalThis.document = document
  let loaded = null
  globalThis.window = { __ModuleLoader__: { load(spec) { loaded = spec } } }
  await import(`../client.js?view=${counter += 1}`)
  assert.ok(loaded, 'client.js 必须调用 window.__ModuleLoader__.load')
  return loaded.factory(() => fakeReact)
}

/** 展开 createElement 树里的文本（不调用函数组件，只读它们的 children）。 */
function textOf(node, out = []) {
  if (node === null || node === undefined || typeof node === 'boolean') return out
  if (typeof node === 'string' || typeof node === 'number') {
    out.push(String(node))
    return out
  }
  if (Array.isArray(node)) {
    for (const item of node) textOf(item, out)
    return out
  }
  if (typeof node === 'object') textOf(node.children, out)
  return out
}

const text = (node) => textOf(node).join('\n')

function resultsSt({ nextDueAt = NOW + 6 * HOUR, waitUntil = NOW + 2 * HOUR, enabled = true, paused = null, firstRun = false } = {}) {
  return {
    now: NOW,
    schedule: { enabled, nextDueAt, waitUntil, paused, firstRun },
    results: {},
  }
}

test('平台等待早于真实下次检查：两者并列显示，不用等待替代真实计划', async () => {
  const { __test } = await loadClient()
  const out = text(__test.ResultsSection({ st: resultsSt() }))
  assert.match(out, /平台要求等待至/)
  assert.match(out, /下次检查：/)
  // 真实下次检查只出现一次，且等待文案不能把它吞掉。
  assert.equal((out.match(/下次检查：/g) || []).length, 1)
})

test('平台等待不早于下次检查：只显示「平台要求等待至」', async () => {
  const { __test } = await loadClient()
  const same = text(__test.ResultsSection({
    st: resultsSt({ nextDueAt: NOW + 2 * HOUR, waitUntil: NOW + 2 * HOUR }),
  }))
  assert.match(same, /平台要求等待至/)
  assert.equal(same.includes('下次检查：'), false)

  const later = text(__test.ResultsSection({
    st: resultsSt({ nextDueAt: NOW + 2 * HOUR, waitUntil: NOW + 3 * HOUR }),
  }))
  assert.match(later, /平台要求等待至/)
  assert.equal(later.includes('下次检查：'), false)

  // nextDueAt 为空（从未检查/没有计划）时，等待仍是唯一可显示的时间。
  const noDue = text(__test.ResultsSection({ st: resultsSt({ nextDueAt: null, waitUntil: NOW + 2 * HOUR }) }))
  assert.match(noDue, /平台要求等待至/)
  assert.equal(noDue.includes('下次检查：'), false)
})

test('首次开启显示「首次检查」，跑过之后显示「下次检查」；暂停原因优先', async () => {
  const { __test } = await loadClient()

  // 从未跑过：计划时间用「首次检查」，让用户知道开启后不会马上发。
  const first = text(__test.ResultsSection({ st: resultsSt({ firstRun: true }) }))
  assert.match(first, /首次检查：/)
  assert.equal(first.includes('下次检查：'), false)

  // 已经跑过：回到常规「下次检查」。
  const later = text(__test.ResultsSection({ st: resultsSt({ firstRun: false }) }))
  assert.match(later, /下次检查：/)
  assert.equal(later.includes('首次检查：'), false)

  // 暂停仍压过计划时间，不能因为首次开启就隐藏暂停原因。
  const paused = text(__test.ResultsSection({
    st: resultsSt({ firstRun: true, paused: { kind: 'verification', reason: '需要人工验证', at: NOW } }),
  }))
  assert.match(paused, /下次检查：已暂停/)
  assert.equal(paused.includes('首次检查：'), false)
})

test('等待已过去或关闭自动检查：回到真实下次检查/关闭文案', async () => {
  const { __test } = await loadClient()
  const past = text(__test.ResultsSection({
    st: resultsSt({ nextDueAt: NOW + 6 * HOUR, waitUntil: NOW - HOUR }),
  }))
  assert.equal(past.includes('平台要求等待至'), false)
  assert.match(past, /下次检查：/)

  const off = resultsSt({ enabled: false })
  off.results.lastAuto = {
    mode: 'auto', outcome: 'none', finishedAt: NOW,
    examined: { videos: 1, roots: 1, threads: 1, candidates: 0 },
    reason: '没有合格楼', error: null, send: null, modelSkipped: [],
  }
  const offText = text(__test.ResultsSection({ st: off }))
  assert.match(offText, /自动检查已关闭/)
  assert.equal(offText.includes('平台要求等待至'), false)
})

test('只读试跑结果区显示实查数与错误详情（与自动检查同款）', async () => {
  const { __test } = await loadClient()
  const st = resultsSt()
  st.results.lastTrial = {
    mode: 'readonly', outcome: 'error', finishedAt: NOW,
    examined: { videos: 2, roots: 3, threads: 1, candidates: 0, perVideo: [] },
    reason: '读取楼尾失败', chosen: null, modelSkipped: [], send: null,
    error: { kind: 'rate-limit', code: -509, message: '请求过于频繁', at: NOW },
  }
  const out = text(__test.ResultsSection({ st }))
  assert.match(out, /实查：视频 2 · 主楼 3 · 楼尾 1 · 候选 0/)
  assert.match(out, /错误：-509 请求过于频繁/)
})

test('每视频覆盖数展示为紧凑一行，最多 5 个 + 等 N 个', async () => {
  const { __test } = await loadClient()
  const perVideo = Array.from({ length: 7 }, (_, index) => ({ bvid: 'BV' + index, target: 10, read: index }))
  const st = resultsSt()
  st.results.lastTrial = {
    mode: 'readonly', outcome: 'none', finishedAt: NOW,
    examined: { videos: 7, roots: 6, threads: 0, candidates: 0, perVideo },
    reason: '没有合格楼', chosen: null, modelSkipped: [], error: null, send: null,
  }
  st.results.lastAuto = {
    mode: 'auto', outcome: 'none', finishedAt: NOW,
    examined: {
      videos: 2, roots: 2, threads: 0, candidates: 0,
      perVideo: [{ bvid: 'BVa', target: 10, read: 3 }, { bvid: 'BVb', target: 10, read: 10 }],
    },
    reason: '没有合格楼', chosen: null, modelSkipped: [], error: null, send: null,
  }
  const out = text(__test.ResultsSection({ st }))
  assert.match(out, /覆盖：BV0 0\/10 · BV1 1\/10 · BV2 2\/10 · BV3 3\/10 · BV4 4\/10 等 7 个/)
  assert.equal(out.includes('BV5'), false)
  assert.match(out, /覆盖：BVa 3\/10 · BVb 10\/10/)
})

test('每视频覆盖按状态区分实读不足、读取失败、楼尾不完整与没有可见热评', async () => {
  const { __test } = await loadClient()
  const st = resultsSt()
  st.results.lastTrial = {
    mode: 'readonly', outcome: 'none', finishedAt: NOW,
    examined: {
      videos: 5, roots: 63, threads: 20, candidates: 0,
      perVideo: [
        { bvid: 'BVok', title: '读满', target: 20, read: 20, status: 'ok' },
        { bvid: 'BVshort', title: '实读不足', target: 20, read: 3, status: 'short' },
        { bvid: 'BVerr', title: '读取失败', target: 40, read: 0, status: 'error' },
        { bvid: 'BVinc', title: '楼尾不完整', target: 40, read: 40, status: 'incomplete' },
        { bvid: 'BVempty', title: '没有可见热评', target: 10, read: 0, status: 'empty' },
      ],
    },
    reason: '没有合格楼', chosen: null, modelSkipped: [], error: null, send: null,
  }
  const out = text(__test.ResultsSection({ st }))

  // 读满不额外加标签；其余四种状态各用一句人能看懂的话区分。
  assert.match(out, /BVok 20\/20(?!\S)/)
  assert.match(out, /BVshort 3\/20 实读不足/)
  assert.match(out, /BVerr 0\/40 读取失败/)
  assert.match(out, /BVinc 40\/40 楼尾不完整/)
  assert.match(out, /BVempty 0\/10 没有可见热评/)
})

test('选中项展示模型证据，最多两条；旧结果的 modelSkipped 不再由客户端兼容渲染', async () => {
  const { __test } = await loadClient()
  const st = resultsSt()
  st.results.lastAuto = {
    mode: 'auto', outcome: 'chosen', finishedAt: NOW,
    examined: { videos: 1, roots: 1, threads: 1, candidates: 1, perVideo: [] },
    chosen: { link: 'https://example.invalid/auto', text: '自动句', evidence: ['自动证据甲', '自动证据乙'] },
    reason: '已跟楼', modelSkipped: [], error: null, send: { status: 'sent', rpid: '1', at: NOW },
  }
  // 旧版本结果：没有 evaluated、只有 modelSkipped。字段补全属于 lib/state.mjs 的迁移职责，
  // 客户端不再为旧结果回退渲染（ADR 0004：只渲染宿主算好的当前形状）。
  st.results.lastTrial = {
    mode: 'readonly', outcome: 'would', finishedAt: NOW,
    examined: { videos: 1, roots: 1, threads: 1, candidates: 1, perVideo: [] },
    chosen: { link: 'https://example.invalid/trial', text: '原句', reason: '接梗', evidence: ['证据甲', '证据乙', '证据丙'] },
    reason: '只读试跑选中', modelSkipped: [
      { rootId: '9', link: 'https://example.invalid/skip', text: '跳过句', reason: '攻击', evidence: ['跳过证据甲'] },
    ],
    error: null, send: null,
  }
  const out = text(__test.ResultsSection({ st }))
  assert.match(out, /证据：证据甲；证据乙/)
  assert.equal(out.includes('证据丙'), false)
  assert.match(out, /证据：自动证据甲；自动证据乙/)
  assert.equal(out.includes('跳过证据甲'), false, '旧结果兼容展示已删除')
  assert.equal(out.includes('被模型跳过'), false)
})

test('规则摘要优先渲染 status.rules；缺失时回退本地兜底文案', async () => {
  const { __test } = await loadClient()

  const preferred = text(__test.RulesSection({
    st: { rules: ['Host 规则甲', 'Host 规则乙'], config: { intervalHours: 3, dailyLimit: 9, lookbackHours: 1 } },
  }))
  assert.match(preferred, /Host 规则甲/)
  assert.match(preferred, /Host 规则乙/)
  // 有 host 规则时不再渲染本地兜底，避免两套文案漂移。
  assert.equal(preferred.includes('每 3 小时'), false)

  const fallback = text(__test.RulesSection({
    st: { config: { intervalHours: 3, dailyLimit: 2, lookbackHours: 48, roundLimit: 2 } },
  }))
  assert.match(fallback, /每 3 小时/)
  assert.match(fallback, /最多成功跟 2 栋/)
  assert.match(fallback, /每轮最多 2 栋/)
  assert.match(fallback, /48 小时/)
  // v1 的「首次开启会立即检查」「每轮最多 1 栋」兜底必须同步掉。
  assert.match(fallback, /开启后按间隔检查/)
  assert.equal(fallback.includes('首次开启会立即检查'), false)
  assert.equal(fallback.includes('每轮最多 1 栋'), false)
})

test('只读试跑结果区按顺序展示拟跟楼、原文、原楼与判读，并列出未选原因', async () => {
  const { __test } = await loadClient()
  const st = resultsSt()
  st.results.lastTrial = {
    mode: 'readonly', outcome: 'would', finishedAt: NOW,
    examined: { videos: 2, roots: 3, threads: 3, candidates: 3, perVideo: [] },
    picks: [
      { bvid: 'BVa', rootId: '11', link: 'https://example.invalid/a#reply11', text: '第一栋原句', reason: '楼尾仍在接同一句', evidence: ['两条独立账号复读'] },
      { bvid: 'BVb', rootId: '22', link: 'https://example.invalid/b#reply22', text: '第二栋原句', reason: '跨视频第二新', evidence: [] },
    ],
    notSelected: [
      { bvid: 'BVa', rootId: '12', reason: '同一视频已有更新的楼尾' },
      { bvid: 'BVb', rootId: '23', reason: '超出每轮上限' },
    ],
    chosen: { link: 'https://example.invalid/a#reply11', text: '第一栋原句' },
    reason: '只读试跑：按楼尾从新到旧选出 2 栋拟跟，不会发送',
    modelSkipped: [], error: null, send: null,
  }
  const out = text(__test.ResultsSection({ st }))

  assert.match(out, /本轮拟跟顺序/)
  assert.match(out, /第一栋原句/)
  assert.match(out, /第二栋原句/)
  assert.match(out, /https:\/\/example\.invalid\/a#reply11/)
  assert.match(out, /判读：楼尾仍在接同一句/)
  assert.match(out, /证据：两条独立账号复读/)
  assert.equal(out.indexOf('第一栋原句') < out.indexOf('第二栋原句'), true, '按宿主给的拟跟顺序展示')

  assert.match(out, /未选原因/)
  assert.match(out, /同一视频已有更新的楼尾/)
  assert.match(out, /超出每轮上限/)
})

test('额度用尽时结果区仍展示「本来会跟的第一栋」并说明原因', async () => {
  const { __test } = await loadClient()
  const st = resultsSt()
  st.results.lastTrial = {
    mode: 'readonly', outcome: 'quota', finishedAt: NOW,
    examined: { videos: 1, roots: 1, threads: 1, candidates: 1, perVideo: [] },
    picks: [],
    notSelected: [{ bvid: 'BVa', rootId: '11', reason: '剩余额度不足' }],
    chosen: { link: 'https://example.invalid/a#reply11', text: '本来会跟的原句' },
    reason: '额度已用尽（24 小时内上限 3 栋，已成功 3、待确认 0）；自动模式会跳过本轮，只读试跑仍展示原本会选的楼',
    modelSkipped: [], error: null, send: null,
  }
  const out = text(__test.ResultsSection({ st }))

  assert.match(out, /原本会选/)
  assert.match(out, /本来会跟的原句/)
  assert.match(out, /剩余额度不足/)
  assert.match(out, /额度已用尽/)
})
