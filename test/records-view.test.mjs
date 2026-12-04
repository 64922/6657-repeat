// 工单 #20：工作区「跟楼记录」的离线渲染与注册测试。
//
// client.js 是经典脚本，由 DSH 的 __ModuleLoader__ 加载；这里用假 window/document/React
// 走真实注册路径，再直接渲染记录视图组件，断言用户看到的结构与文案：
// 默认展开最新轮次、按视频分组、三种筛选、普通未命中中文计数、空/失败状态、
// 设置页工作区入口，以及「按工作区动态注册会话标签」的探针行为。

import { test } from 'node:test'
import assert from 'node:assert/strict'

const NOW = Date.parse('2026-12-04T12:00:00.000Z')
const HOUR = 3600_000

/** 只实现 createElement/useState/useEffect/useRef：本文件的记录视图组件不含 hooks。 */
const fakeReact = {
  createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
  useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
  useEffect: () => {},
  useRef: (initial) => ({ current: initial }),
  Fragment: 'Fragment',
}

let counter = 0

function fakeDocument() {
  return {
    createElement: () => ({ setAttribute() {}, remove() {} }),
    head: { appendChild() {} },
  }
}

async function loadClient(react = fakeReact) {
  globalThis.document = fakeDocument()
  let loaded = null
  globalThis.window = { __ModuleLoader__: { load(spec) { loaded = spec } } }
  await import(`../client.js?records=${counter += 1}`)
  assert.ok(loaded, 'client.js 必须调用 window.__ModuleLoader__.load')
  return loaded.factory(() => react)
}

/** 真 React 会把手写 children 塞进 props；假 React 只存在 tree.children 里，这里补上。 */
function componentProps(node) {
  if (node.children.length === 0) return node.props
  const children = node.children.length === 1 ? node.children[0] : node.children
  return { ...node.props, children }
}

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
  if (typeof node === 'object') {
    if (typeof node.type === 'function' && node.type !== fakeReact.Fragment) {
      return textOf(node.type(componentProps(node)), out)
    }
    textOf(node.children, out)
  }
  return out
}

const text = (node) => textOf(node).join('\n')

function find(node, predicate, out = []) {
  if (node === null || node === undefined || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const item of node) find(item, predicate, out)
    return out
  }
  if (predicate(node)) out.push(node)
  if (typeof node.type === 'function' && node.type !== fakeReact.Fragment) {
    find(node.type(componentProps(node)), predicate, out)
    return out
  }
  find(node.children, predicate, out)
  return out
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

/** 宿主 /status.skipLabels 的下发形状：客户端不再维护键表与中文文案。 */
const hostSkipLabels = [
  { key: 'incomplete', label: '楼尾不完整' },
  { key: 'tail-too-old', label: '楼尾超出回看窗口' },
  { key: 'same-author', label: '同人连续回复' },
  { key: 'text-differs', label: '楼尾原文不同' },
  { key: 'common-reaction', label: '常见反应证据不足' },
  { key: 'account-participated', label: '专用账号已参与' },
  { key: 'already-attempted', label: '已发送或待确认' },
  { key: 'mention', label: '提及了他人' },
  { key: 'model-skip', label: '模型跳过' },
  { key: 'quota', label: '剩余额度不足' },
  { key: 'round-limit', label: '超出每轮上限' },
  { key: 'read-error', label: '读取失败' },
  { key: 'no-roots', label: '没有读到主楼' },
]

function candidateRecord(overrides = {}) {
  return {
    bvid: 'BV1recA',
    rootId: '5001',
    link: 'https://www.bilibili.com/video/BV1recA#reply5001',
    text: '原句接一句',
    rootText: '主楼：这波走位像开挂',
    context: [
      { author: 'author-root', text: '主楼：这波走位像开挂', at: NOW - 3 * HOUR },
      { author: 'author-tail', text: '原句接一句', at: NOW - HOUR },
    ],
    lastAt: NOW - HOUR,
    author: 'author-tail',
    decision: 'follow',
    selected: true,
    place: 1,
    status: 'candidate',
    reason: '楼尾复读成立',
    evidence: ['回复乙：原句接一句'],
    rpid: null,
    ...overrides,
  }
}

function roundRecord(overrides = {}) {
  return {
    id: `${NOW}-auto`,
    mode: 'auto',
    startedAt: NOW,
    finishedAt: NOW + 1000,
    outcome: 'chosen',
    reason: '已跟楼',
    error: null,
    examined: { videos: 1, roots: 1, threads: 1, candidates: 1, perVideo: [] },
    groups: [{ bvid: 'BV1recA', title: '视频甲', target: 20, read: 1, status: 'short', rounds: [candidateRecord()] }],
    skipCounts: skipCounts(),
    sends: [],
    notSelected: [],
    ...overrides,
  }
}

function statusSt(overrides = {}) {
  return {
    ok: true,
    now: NOW,
    plugin: { version: '0.2.0', node: 'v24.15.0', dshHome: 'C:\\Users\\tester\\.dsh', stateDir: 'C:\\Users\\tester\\.dsh\\6657-repeat', dshHomeSource: 'auto' },
    config: {
      autoEnabled: true, intervalHours: 6, dailyLimit: 3, lookbackHours: 72,
      rootsTarget: 20, roundLimit: 2, dshHome: '', recordsWorkspace: '', revision: 3,
    },
    rules: [],
    skipLabels: hostSkipLabels,
    settingsWritable: true,
    account: { bound: { uid: 10001, nickname: '测试专用号' }, status: 'ok', checkedAt: NOW },
    model: { provider: 'deepseek', model: 'deepseek-chat', available: true, signedIn: true, error: null, source: 'follow' },
    running: null,
    schedule: {
      enabled: true, enabledAt: NOW - HOUR, lastCheckStartedAt: NOW - HOUR,
      nextDueAt: NOW + 5 * HOUR, firstRun: false, paused: null, waitUntil: null,
    },
    quota: { limit: 3, used: 1, pending: 0, remaining: 2, roundCap: 2, windowHours: 24 },
    results: {},
    errors: [],
    credentials: { service: 'ok', recordPresent: true, legacyFilePresent: false },
    diagnostics: { host: {}, checks: [] },
    ...overrides,
  }
}

test('默认展开最新一轮：最新轮候选可见，旧轮只显示折叠头', async () => {
  const { __test } = await loadClient()
  const older = roundRecord({
    id: `${NOW - 6 * HOUR}-readonly`,
    mode: 'readonly',
    outcome: 'would',
    finishedAt: NOW - 6 * HOUR + 1000,
    groups: [{
      bvid: 'BV1recOld',
      title: '旧视频',
      target: 10,
      read: 1,
      status: 'ok',
      rounds: [candidateRecord({ bvid: 'BV1recOld', rootId: '8001', text: '旧轮拟发原文', rootText: '旧轮主楼', context: [] })],
    }],
  })
  const newer = roundRecord()
  const tree = __test.RecordsView({ rounds: [newer, older], total: 2 })

  const out = text(tree)
  assert.match(out, /共 2 轮记录/)
  // 最新一轮默认展开：候选原文与「收起」可见；旧轮只留可点击的轮头（不渲染候选详情）。
  assert.match(out, /原句接一句/)
  assert.match(out, /收起/)
  assert.match(out, /展开/)
  assert.match(out, /只读试跑/, '旧轮头可见')
  assert.equal(out.includes('旧轮主楼'), false, '旧轮默认折叠，不渲染候选详情')
  assert.equal(out.includes('旧轮拟发原文'), false)

  // 点旧轮头：回调带 (id, 当前是否展开)；容器据 active=false 展开它。
  const heads = find(tree, (node) => node.props && node.props['data-rp-record-head'] !== undefined)
  assert.equal(heads.length, 2)
  const calls = []
  const toggled = __test.RecordsView({ rounds: [newer, older], total: 2, expandedId: `${NOW - 6 * HOUR}-readonly`, onToggle: (id, active) => calls.push({ id, active }) })
  const toggledHeads = find(toggled, (node) => node.props && node.props['data-rp-record-head'] !== undefined)
  toggledHeads[0].props.onClick()
  assert.deepEqual(calls, [{ id: `${NOW}-auto`, active: false }])
  assert.match(text(toggled), /旧视频/, 'expandedId 指定旧轮时显示其候选组')
  assert.match(text(toggled), /旧轮主楼/)

  // 展开态下点同一个轮头是收起。
  toggledHeads[1].props.onClick()
  assert.deepEqual(calls[1], { id: `${NOW - 6 * HOUR}-readonly`, active: true })
})

test('按视频分组：每个视频一组，候选落在自己的组下', async () => {
  const { __test } = await loadClient()
  const round = roundRecord({
    groups: [
      {
        bvid: 'BV1groupA', title: '视频甲', target: 20, read: 2, status: 'short',
        rounds: [candidateRecord({ bvid: 'BV1groupA', rootId: '1001', text: '甲组楼尾', rootText: '甲组主楼', context: [] })],
      },
      {
        bvid: 'BV1groupB', title: '视频乙', target: 10, read: 1, status: 'ok',
        rounds: [candidateRecord({ bvid: 'BV1groupB', rootId: '2001', text: '乙组楼尾', rootText: '乙组主楼', context: [] })],
      },
    ],
  })
  const out = text(__test.RecordsView({ rounds: [round], total: 1 }))

  assert.match(out, /视频 BV1groupA · 视频甲/)
  assert.match(out, /视频 BV1groupB · 视频乙/)
  assert.match(out, /实读 2\/20/)
  assert.match(out, /实读 1\/10/)
  assert.equal(out.indexOf('视频 BV1groupA') < out.indexOf('甲组楼尾'), true, '甲组候选在甲组标题之后')
  assert.equal(out.indexOf('甲组楼尾') < out.indexOf('视频 BV1groupB'), true, '甲组候选排在乙组之前')
  assert.equal(out.indexOf('视频 BV1groupB') < out.indexOf('乙组楼尾'), true)
})

test('筛选：全部 / 候选 / 已发送 / 待确认各自只展示对应状态的候选', async () => {
  const { __test } = await loadClient()
  const round = roundRecord({
    groups: [{
      bvid: 'BV1recA', title: '视频甲', target: 20, read: 3, status: 'short',
      rounds: [
        candidateRecord({ rootId: '5001', text: '候选楼的原文', status: 'candidate' }),
        candidateRecord({ rootId: '5002', text: '已发送楼的原文', status: 'sent', rpid: '998877' }),
        candidateRecord({ rootId: '5003', text: '待确认楼的原文', status: 'pending' }),
        candidateRecord({ rootId: '5004', text: '跳过楼的原文', status: 'skipped', selected: false, decision: 'skip' }),
      ],
    }],
  })

  const all = text(__test.RecordsView({ rounds: [round], total: 1 }))
  for (const line of ['候选楼的原文', '已发送楼的原文', '待确认楼的原文', '跳过楼的原文']) assert.match(all, new RegExp(line))

  const candidatesOnly = text(__test.RecordsView({ rounds: [round], total: 1, filter: 'candidate' }))
  assert.match(candidatesOnly, /候选楼的原文/)
  assert.equal(candidatesOnly.includes('已发送楼的原文'), false)
  assert.equal(candidatesOnly.includes('待确认楼的原文'), false)
  assert.equal(candidatesOnly.includes('跳过楼的原文'), false)

  const sentOnly = text(__test.RecordsView({ rounds: [round], total: 1, filter: 'sent' }))
  assert.match(sentOnly, /已发送楼的原文/)
  assert.match(sentOnly, /回复 ID：998877/)
  assert.equal(sentOnly.includes('候选楼的原文'), false)

  const pendingOnly = text(__test.RecordsView({ rounds: [round], total: 1, filter: 'pending' }))
  assert.match(pendingOnly, /待确认楼的原文/)
  assert.equal(pendingOnly.includes('候选楼的原文'), false)

  // 筛选按钮四个、点击回调筛选键；当前筛选可辨（aria-pressed）。
  const tree = __test.RecordsView({ rounds: [round], total: 1, filter: 'sent', onFilter: () => {} })
  const filters = find(tree, (node) => node.props && node.props['data-rp-btn'] !== undefined
    && ['全部', '候选', '已发送', '待确认'].includes(text(node).trim()))
  assert.deepEqual(filters.map((node) => text(node).trim()), ['全部', '候选', '已发送', '待确认'])
  assert.equal(filters.find((node) => node.props['aria-pressed'] === 'true') ? text(filters[2]).trim() : '', '已发送')
  const picked = []
  const clickable = find(__test.RecordsView({ rounds: [round], total: 1, onFilter: (key) => picked.push(key) }),
    (node) => node.props && node.props['data-rp-btn'] !== undefined && text(node).trim() === '待确认')
  clickable[0].props.onClick()
  assert.deepEqual(picked, ['pending'])
})

test('普通未命中按宿主下发的 13 键标签计数：只显示真实发生的原因，零值不打扰', async () => {
  const { __test } = await loadClient()
  const round = roundRecord({
    skipCounts: skipCounts({ incomplete: 2, 'tail-too-old': 1, 'model-skip': 1, quota: 3 }),
  })
  const out = text(__test.RecordsView({ rounds: [round], total: 1, skipLabels: hostSkipLabels }))

  assert.match(out, /普通未命中：/)
  assert.match(out, /楼尾不完整 2/)
  assert.match(out, /楼尾超出回看窗口 1/)
  assert.match(out, /模型跳过 1/)
  assert.match(out, /剩余额度不足 3/)
  assert.equal(/提及了他人 0/.test(out), false)
  assert.equal(/读取失败 0/.test(out), false)

  // 全部为 0 时明确写「无」，而不是留一行空白。
  assert.match(text(__test.RecordsView({ rounds: [roundRecord()], total: 1, skipLabels: hostSkipLabels })), /普通未命中：无/)
})

test('未命中标签来自宿主：换一份标签客户端就跟着换，不在本地写死键表', async () => {
  const { __test } = await loadClient()
  const round = roundRecord({ skipCounts: skipCounts({ incomplete: 2 }) })
  const custom = [{ key: 'incomplete', label: '宿主新文案' }]
  const out = text(__test.RecordsView({ rounds: [round], total: 1, skipLabels: custom }))
  assert.match(out, /普通未命中：宿主新文案 2/)
  // 宿主标签表里没有的旧中文文案不再出现：客户端不再维护本地键表与文案。
  assert.equal(out.includes('楼尾不完整'), false)
})

test('轮次头显示模式、时间、结果、实查数量；失败轮显示错误原因', async () => {
  const { __test } = await loadClient()
  const auto = text(__test.RecordsView({ rounds: [roundRecord()], total: 1 }))
  assert.match(auto, /自动检查/)
  assert.match(auto, /已跟楼/)
  assert.match(auto, /实查：视频 1 · 主楼 1 · 楼尾 1 · 候选 1/)

  const errorRound = roundRecord({
    outcome: 'error',
    reason: '固定模型不可用',
    error: { kind: 'unknown', code: 'MODEL_UNAVAILABLE', message: '固定模型不可用：deepseek-extra', at: NOW },
    groups: [],
  })
  const failed = text(__test.RecordsView({ rounds: [errorRound], total: 1 }))
  assert.match(failed, /出错/)
  assert.match(failed, /固定模型不可用/)
  assert.match(failed, /MODEL_UNAVAILABLE/)
})

test('空记录、读取失败与加载中都有可读状态', async () => {
  const { __test } = await loadClient()

  const loading = text(__test.RecordsPanel({ state: { loading: true, error: '', data: null } }))
  assert.match(loading, /正在读取跟楼记录/)

  const failed = text(__test.RecordsPanel({ state: { loading: false, error: 'HTTP 502', data: null }, onRetry: () => {} }))
  assert.match(failed, /读取跟楼记录失败：HTTP 502/)
  assert.match(failed, /重试/)

  const empty = text(__test.RecordsPanel({ state: { loading: false, error: '', data: { total: 0, rounds: [] } } }))
  assert.match(empty, /还没有跟楼记录/)
})

test('运行页底部：工作区下拉（留空=不注册标签）+「查看跟楼记录」入口，页签数量不变', async () => {
  const { __test } = await loadClient()
  const tree = __test.RunTab({ st: statusSt(), patch: () => {}, optim: {}, msg: null, refresh: () => {} })
  const out = text(tree)

  assert.match(out, /跟楼记录/)
  assert.match(out, /展示工作区/)
  assert.match(out, /不注册会话标签/)
  assert.match(out, /查看跟楼记录/)
  // 工作区下拉来自 /workspaces；保存后的路径（即使不在列表里）可辨并保留。
  const select = find(tree, (node) => node.props && node.props['aria-label'] === '跟楼记录展示工作区')
  assert.equal(select.length, 1)
  assert.equal(select[0].props.value, '')

  // 下拉之外还能手填绝对路径：/workspaces 取不到时（列表为空）这条路径仍然可用。
  const manual = find(tree, (node) => node.props && node.props['aria-label'] === '跟楼记录工作区绝对路径')
  assert.equal(manual.length, 1)
  assert.match(String(manual[0].props.placeholder), /手填/)
  assert.equal(manual[0].props.type, 'text')
  assert.equal(manual[0].props.value, '')

  const saved = statusSt({ config: { ...statusSt().config, recordsWorkspace: 'D:\\6657-ws' } })
  const savedTree = __test.RunTab({ st: saved, patch: () => {}, optim: {}, msg: null, refresh: () => {} })
  const savedSelect = find(savedTree, (node) => node.props && node.props['aria-label'] === '跟楼记录展示工作区')[0]
  assert.equal(savedSelect.props.value, 'D:\\6657-ws')
  const options = find(savedSelect, (node) => node.type === 'option').map((node) => node.props.value)
  assert.deepEqual(options.slice(0, 2), ['', 'D:\\6657-ws'], '空选项 + 当前保存路径都保留')
  const savedManual = find(savedTree, (node) => node.props && node.props['aria-label'] === '跟楼记录工作区绝对路径')[0]
  assert.equal(savedManual.props.value, 'D:\\6657-ws', '手填框同步显示当前保存的路径')

  // 四个页签没被记录视图挤掉。
  assert.deepEqual(__test.TAB_ITEMS, [
    ['run', '运行'], ['search', '检索与判读'], ['quota', '跟楼与额度'], ['account', '账号与诊断'],
  ])
})

test('手填工作区绝对路径：失焦/回车提交 recordsWorkspace，留空表示不注册标签', async () => {
  const { __test } = await loadClient()
  const calls = []
  const tree = __test.RunTab({
    st: statusSt(),
    patch: (body, what, tab) => calls.push({ body, what, tab }),
    optim: {},
    msg: null,
    refresh: () => {},
  })
  const input = find(tree, (node) => node.props && node.props['aria-label'] === '跟楼记录工作区绝对路径')[0]

  // 失焦即保存；路径首尾空白去掉，交给宿主 POST /config 校验（相对路径）由宿主返回错误。
  input.props.onBlur({ target: { value: '  D:\\manual-ws  ' } })
  assert.deepEqual(calls[0], { body: { recordsWorkspace: 'D:\\manual-ws' }, what: '跟楼记录工作区', tab: 'run' })

  let prevented = 0
  input.props.onKeyDown({ key: 'Enter', preventDefault: () => { prevented += 1 }, target: { value: 'E:\\other-ws' } })
  assert.equal(prevented, 1)
  assert.deepEqual(calls[1], { body: { recordsWorkspace: 'E:\\other-ws' }, what: '跟楼记录工作区', tab: 'run' })

  // 清空手填框 = 不注册标签；空串是宿主接受的合法值。
  input.props.onBlur({ target: { value: '' } })
  assert.deepEqual(calls[2], { body: { recordsWorkspace: '' }, what: '跟楼记录工作区', tab: 'run' })
})

/**
 * 探针测试夹具：假 React 的副作用通道 + 假 slots。
 * 每次 open() 重新加载 client.js（模块内 scopeCache 等状态隔离），
 * mount(sessionId) 挂载一个会话探针并返回它自己的 effect 清理函数（等价卸载）。
 */
function probeHarness() {
  const effects = []
  const effectReact = {
    createElement: fakeReact.createElement,
    useState: fakeReact.useState,
    useEffect: (fn) => { effects.push(fn) },
    useRef: fakeReact.useRef,
    Fragment: 'Fragment',
  }
  const registered = []
  const injected = []
  const slots = {
    inject(name, callback) {
      injected.push(name)
      return callback()
    },
    register(spec, component) {
      const entry = { spec, component, removed: false }
      registered.push(entry)
      return () => { entry.removed = true }
    },
  }
  const ctx = { slots, get: (name) => (name === 'slots' ? slots : undefined), effect: (fn) => fn() }
  const urls = []
  const originalFetch = globalThis.fetch
  let probe = null

  async function open(fetchImpl) {
    const plugin = await loadClient(effectReact)
    registered.length = 0
    injected.length = 0
    urls.length = 0
    globalThis.fetch = async (url) => {
      urls.push(String(url))
      return fetchImpl(String(url))
    }
    plugin.apply(ctx)
    assert.deepEqual(injected, ['settings.section', 'conversation.view', 'conversation.input.left'])
    probe = registered.find((entry) => entry.spec.id === '6657-repeat-scope')
    assert.ok(probe, '必须有隐藏探针拿 sessionId')
  }

  async function mount(sessionId) {
    const wrapper = probe.component({ sessionId })
    // 探针外层是 (props) => h(ScopeProbe, …)，再调用一次才执行到组件本体并收集 useEffect。
    const tree = typeof wrapper.type === 'function' ? wrapper.type(wrapper.props) : wrapper
    assert.equal(tree.type, 'span')
    const cleanups = effects.splice(0).map((fn) => fn())
    await new Promise((resolve) => setTimeout(resolve, 0))
    return cleanups
  }

  const viewEntries = () => registered.filter((entry) => entry.spec.id === '6657-repeat-records')
  const close = () => { globalThis.fetch = originalFetch }
  return { open, mount, viewEntries, urls, close }
}

const scopeResponse = ({ session = 'S-1', scope = 'd:/ws', workspace = { path: 'D:\\ws', name: '工作区甲' }, match = true } = {}) =>
  Response.json({ ok: true, session, scope, workspace, match })

test('探针按宿主 match 动态注册/撤销「跟楼记录」标签', async () => {
  const harness = probeHarness()
  try {
    await harness.open(() => scopeResponse({ session: 'S-1', match: true }))
    await harness.mount('S-1')
    assert.equal(harness.urls.some((url) => url.includes('/session-scope?session=S-1')), true, '探针必须按会话问宿主')
    const [view] = harness.viewEntries()
    assert.ok(view, 'match=true 才注册「跟楼记录」标签')
    assert.deepEqual(view.spec, {
      name: 'conversation.view',
      id: '6657-repeat-records',
      order: 60,
      label: '跟楼记录',
      scope: 'session',
    })
  } finally {
    harness.close()
  }

  // 会话不在配置的工作区里：不注册标签（别的会话不能被塞一个无关视图）。
  const outside = probeHarness()
  try {
    await outside.open(() => scopeResponse({
      session: 'S-2', workspace: { path: 'E:\\other', name: '工作区乙' }, match: false,
    }))
    await outside.mount('S-2')
    assert.equal(outside.viewEntries().length, 0)
  } finally {
    outside.close()
  }

  // 设置里没选展示工作区（scope 为空）：服务端 match 恒 true，但客户端仍不能注册标签。
  const noScope = probeHarness()
  try {
    await noScope.open(() => scopeResponse({ session: 'S-1', scope: '', match: true }))
    await noScope.mount('S-1')
    assert.equal(noScope.viewEntries().length, 0, 'recordsWorkspace 留空时不注册会话标签')
  } finally {
    noScope.close()
  }
})

test('多会话探针共用一份注册：两个会话只注册一次，最后一个匹配会话卸载后才撤销', async () => {
  const harness = probeHarness()
  try {
    await harness.open((url) => scopeResponse({
      session: url.includes('session=S-1') ? 'S-1' : 'S-2',
      match: url.includes('session=S-1'),
    }))

    const cleanupsA = await harness.mount('S-1')
    assert.equal(harness.viewEntries().length, 1)
    // 第二个会话（不在工作区）挂载：不能把第一个会话已经注册的标签撤掉。
    const cleanupsB = await harness.mount('S-2')
    assert.equal(harness.viewEntries().length, 1, '两个会话同时挂载时只注册一次')
    assert.equal(harness.viewEntries()[0].removed, false)

    // 不匹配的会话卸载：不影响匹配会话的标签。
    cleanupsB.forEach((fn) => fn && fn())
    assert.equal(harness.viewEntries()[0].removed, false)

    // 匹配的会话卸载后集合为空，才撤销「跟楼记录」标签。
    cleanupsA.forEach((fn) => fn && fn())
    assert.equal(harness.viewEntries()[0].removed, true)
  } finally {
    harness.close()
  }
})
