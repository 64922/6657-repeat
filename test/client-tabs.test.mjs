// 四页设置页的离线渲染测试。
//
// 为什么用假 React 直接调用组件：client.js 是 DSH 的经典脚本，不能跑真浏览器；
// 这里断言用户能看到的结构（页签、页签里的操作、按钮禁用态），不碰内部实现。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const NOW = Date.parse('2026-12-04T12:00:00.000Z')
const HOUR = 3600_000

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
  await import(`../client.js?tabs=${counter += 1}`)
  assert.ok(loaded, 'client.js 必须调用 window.__ModuleLoader__.load')
  return loaded.factory(() => fakeReact)
}

/** 真 React 会把手写 children 塞进 props；假 React 只存在 tree.children 里，这里补上。 */
function componentProps(node) {
  if (node.children.length === 0) return node.props
  const children = node.children.length === 1 ? node.children[0] : node.children
  return { ...node.props, children }
}

/** 展开 createElement 树；函数组件按普通一次渲染调用（不含副作用）。 */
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

/** 深度查找符合 predicate 的元素；函数组件同样展开。 */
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

const byText = (root, value) => find(root, node => text(node).trim() === value)

function statusSt(overrides = {}) {
  return {
    ok: true,
    now: NOW,
    plugin: {
      version: '0.2.0',
      node: 'v24.15.0',
      dshHome: 'C:\\Users\\tester\\.dsh',
      stateDir: 'C:\\Users\\tester\\.dsh\\6657-repeat',
      dshHomeSource: 'auto',
    },
    config: {
      autoEnabled: true, intervalHours: 6, dailyLimit: 3, lookbackHours: 72,
      rootsTarget: 20, roundLimit: 2, dshHome: '', revision: 3,
    },
    rules: ['Host 规则甲：只看最近 72 小时', 'Host 规则乙：滚动额度'],
    settingsWritable: true,
    account: { bound: { uid: 123456, nickname: '测试专用号' }, status: 'ok', checkedAt: NOW },
    model: { provider: 'deepseek', model: 'deepseek-chat', signedIn: true },
    running: null,
    schedule: {
      enabled: true, enabledAt: NOW - HOUR, lastCheckStartedAt: NOW - HOUR,
      nextDueAt: NOW + 5 * HOUR, firstRun: false, paused: null, waitUntil: null,
    },
    quota: { limit: 3, used: 1, pending: 0, remaining: 2, roundCap: 2, windowHours: 24 },
    results: {},
    errors: [],
    credentials: { service: 'ok', recordPresent: true, legacyFilePresent: false },
    diagnostics: {
      host: { dsh: '0.2.2-rc.5', node: 'v24.15.0', electron: '39.0.0', platform: 'win32' },
      checks: [
        { id: 'credentials', label: '凭据服务', ok: true, detail: '凭据服务可用，已保存登录凭证' },
      ],
    },
    ...overrides,
  }
}

test('设置页有四个页签：role=tablist/tab/tabpanel 且 aria 关联完整', async () => {
  const { __test } = await loadClient()
  const tree = __test.SettingsShell({ tab: 'run', onTab: () => {}, children: 'RUN-BODY' })

  const tablist = find(tree, node => node.props && node.props.role === 'tablist')
  assert.equal(tablist.length, 1, '页签条必须是 role=tablist')
  const tabs = find(tree, node => node.props && node.props.role === 'tab')
  assert.deepEqual(tabs.map(tab => text(tab).trim()), ['运行', '检索与判读', '跟楼与额度', '账号与诊断'])
  // 用真正的 <button> 承载页签：键盘 Tab 能依次聚焦，不需要自定义键盘处理。
  for (const tab of tabs) assert.equal(tab.props.type, 'button')

  const selected = tabs.filter(tab => tab.props['aria-selected'] === 'true')
  assert.equal(selected.length, 1, '同一时间只能选中一个页签')
  assert.equal(text(selected[0]).trim(), '运行')

  for (const tab of tabs) {
    assert.equal(tab.props.id, 'rp-tab-' + tab.props['aria-controls'].replace('rp-panel-', ''))
  }
  const panel = find(tree, node => node.props && node.props.role === 'tabpanel')
  assert.equal(panel.length, 1, '只渲染当前页的内容区')
  assert.equal(panel[0].props.id, 'rp-panel-run')
  assert.equal(panel[0].props['aria-labelledby'], 'rp-tab-run')
  assert.match(text(panel[0]), /RUN-BODY/)
})

test('点击页签回调页签 id；只渲染当前页内容', async () => {
  const { __test } = await loadClient()
  const picked = []
  const runTree = __test.SettingsShell({ tab: 'run', onTab: id => picked.push(id), children: 'RUN-ONLY' })
  assert.match(text(runTree), /RUN-ONLY/)
  assert.equal(text(runTree).includes('QUOTA-ONLY'), false)

  byText(runTree, '跟楼与额度')[0].props.onClick()
  assert.deepEqual(picked, ['quota'])

  const quotaTree = __test.SettingsShell({ tab: 'quota', onTab: () => {}, children: 'QUOTA-ONLY' })
  assert.match(text(quotaTree), /QUOTA-ONLY/)
  assert.equal(text(quotaTree).includes('RUN-ONLY'), false)
})

test('运行页：启用开关、立即运行并跟楼、只读试跑与最近结果同页', async () => {
  const { __test } = await loadClient()
  const tree = __test.RunTab({ st: statusSt(), patch: () => {}, optim: {}, msg: null, refresh: () => {} })
  const out = text(tree)

  assert.match(out, /启用自动跟楼/)
  assert.match(out, /立即运行并跟楼/)
  // 按钮旁写明本轮上限：min(roundLimit, 剩余额度) = min(2, 2)。
  assert.match(out, /本轮最多跟 2 栋/)
  assert.match(out, /只读试跑/)
  assert.match(out, /最近结果/)
  assert.equal(out.includes('规则摘要'), false, '运行页不应混入其他页内容')

  const switches = find(tree, node => node.props && node.props.role === 'switch')
  assert.equal(switches.length, 1)
  assert.equal(switches[0].props['aria-checked'], 'true')
})

test('关闭自动跟楼：只保留只读试跑，不出现立即运行并跟楼与计划时间', async () => {
  const { __test } = await loadClient()
  const st = statusSt({
    config: { ...statusSt().config, autoEnabled: false },
    schedule: {
      enabled: false, enabledAt: NOW - HOUR, lastCheckStartedAt: null,
      nextDueAt: null, firstRun: true, paused: null, waitUntil: null,
    },
  })
  const tree = __test.RunTab({ st, patch: () => {}, optim: {}, msg: null, refresh: () => {} })
  const out = text(tree)

  assert.match(out, /只读试跑/)
  assert.equal(out.includes('立即运行并跟楼'), false, '关闭时不能有公开运行入口')
})

test('本轮上限由宿主算好：客户端只显示 /status.quota.roundCap', async () => {
  const { __test } = await loadClient()
  const capped = statusSt({ quota: { limit: 3, used: 2, pending: 0, remaining: 1, roundCap: 1, windowHours: 24 } })
  assert.match(text(__test.RunTab({ st: capped, patch: () => {}, optim: {}, msg: null, refresh: () => {} })), /本轮最多跟 1 栋/)

  const exhausted = statusSt({ quota: { limit: 3, used: 3, pending: 0, remaining: 0, roundCap: 0, windowHours: 24 } })
  assert.match(text(__test.RunTab({ st: exhausted, patch: () => {}, optim: {}, msg: null, refresh: () => {} })), /本轮最多跟 0 栋/)

  // 即使配置的每轮上限与剩余额度都更大，也以宿主下发的 roundCap 为准：客户端不重算 min()。
  const hostAuthoritative = statusSt({
    config: { ...statusSt().config, roundLimit: 3 },
    quota: { limit: 5, used: 0, pending: 0, remaining: 5, roundCap: 1, windowHours: 24 },
  })
  const out = text(__test.RunTab({ st: hostAuthoritative, patch: () => {}, optim: {}, msg: null, refresh: () => {} }))
  assert.match(out, /本轮最多跟 1 栋/)
  assert.equal(out.includes('本轮最多跟 3 栋'), false)

  // 运行中的自动轮也展示同一上限。
  const running = statusSt({ running: { mode: 'auto', startedAt: NOW, progress: null, maySend: true } })
  assert.match(text(__test.RunTab({ st: running, patch: () => {}, optim: {}, msg: null, refresh: () => {} })), /公开回复最多 2 栋/)
})

test('检索与判读页：模型、回看窗口与规则摘要同页', async () => {
  const { __test } = await loadClient()
  const tree = __test.SearchTab({ st: statusSt(), patch: () => {}, msg: null })
  const out = text(tree)

  assert.match(out, /模型/)
  assert.match(out, /回看窗口/)
  assert.match(out, /规则摘要/)
  assert.match(out, /Host 规则甲/)
  assert.equal(out.includes('立即运行并跟楼'), false, '检索页不应混入运行操作')
  assert.equal(find(tree, node => node.props && node.props.type === 'number').length, 1, '回看窗口输入框仍在')
})

test('检索与判读页：每视频热门主楼读取目标可选 10/20/40 并存到 /config', async () => {
  const { __test } = await loadClient()
  const calls = []
  const tree = __test.SearchTab({
    st: statusSt(),
    patch: (body, what, tab) => calls.push({ body, what, tab }),
    msg: null,
  })
  const out = text(tree)
  assert.match(out, /每视频热门主楼读取目标/)
  assert.match(out, /主楼/)

  const choices = find(tree, node => node.props && node.props['data-rp-btn'] !== undefined
    && ['10', '20', '40'].includes(text(node).trim()))
  assert.deepEqual(choices.map(button => text(button).trim()), ['10', '20', '40'])
  // 当前值 20 高亮，点 40 立即保存到检索页的设置里。
  assert.equal(choices[1].props['data-primary'], '')
  assert.equal(choices[0].props['data-primary'], undefined)
  choices[2].props.onClick()
  assert.deepEqual(calls, [{ body: { rootsTarget: 40 }, what: '每视频主楼读取目标', tab: 'search' }])
})

test('数字设置只做输入序列化：保存交给宿主校验，客户端不再本地拦截', async () => {
  const { __test } = await loadClient()
  const calls = []
  const tree = __test.QuotaTab({
    st: statusSt(), patch: (body, what, tab) => calls.push({ body, what, tab }), msg: null,
  })
  const save = find(tree, node => node.props && node.props['data-rp-btn'] !== undefined && text(node).trim() === '保存')
  assert.equal(save.length, 1)
  save[0].props.onClick()
  assert.deepEqual(calls, [{ body: { intervalHours: 6, dailyLimit: 3 }, what: '运行参数', tab: 'quota' }])

  // 非法输入也由宿主 POST /config 判定并返回错误文本；客户端不再渲染本地校验错误行。
  const invalidCalls = []
  const invalidTree = __test.QuotaTab({
    st: statusSt({ config: { ...statusSt().config, intervalHours: '坏值' } }),
    patch: (body, what, tab) => invalidCalls.push({ body, what, tab }),
    msg: null,
  })
  const invalidSave = find(invalidTree, node => node.props && node.props['data-rp-btn'] !== undefined && text(node).trim() === '保存')
  invalidSave[0].props.onClick()
  assert.equal(invalidCalls.length, 1, '客户端不拦截，交给宿主校验')
  assert.equal(Number.isNaN(invalidCalls[0].body.intervalHours), true)
  assert.equal(text(invalidTree).includes('必须是正整数'), false, '提示只来自 /config 返回文本')
})

test('跟楼与额度页：检查间隔、滚动额度与保存按钮同页', async () => {
  const { __test } = await loadClient()
  const tree = __test.QuotaTab({ st: statusSt(), patch: () => {}, msg: null })
  const out = text(tree)

  assert.match(out, /检查间隔/)
  assert.match(out, /滚动 24 小时额度/)
  assert.match(out, /已用 1 \/ 3/)
  assert.match(out, /剩余 2/)
  assert.match(out, /额度/)
  assert.match(out, /保存/)
  assert.equal(out.includes('扫码登录'), false, '额度页不应混入账号操作')
  assert.equal(find(tree, node => node.props && node.props.type === 'number').length, 2, '间隔与额度两个输入框仍在')
})

test('账号与诊断页：扫码、运行环境与版本诊断同页', async () => {
  const { __test } = await loadClient()
  const tree = __test.AccountTab({
    st: statusSt(), setSt: () => {}, patch: () => {}, msg: null, refresh: () => {},
  })
  const out = text(tree)

  assert.match(out, /B 站专用账号/)
  assert.match(out, /重新登录/)
  assert.match(out, /运行环境/)
  assert.match(out, /诊断/)
  assert.match(out, /插件版本/)
  assert.match(out, /0\.2\.0/)
  assert.equal(out.includes('立即运行并跟楼'), false, '账号页不应混入运行操作')
  assert.equal(find(tree, node => node.props && node.props.type === 'text').length, 1, '数据目录输入框仍在')
})

test('账号与诊断页：展示昵称+UID、凭据服务、版本与自检清单，带复制按钮', async () => {
  const { __test } = await loadClient()
  const tree = __test.AccountTab({
    st: statusSt({
      account: { bound: { uid: 123456789, nickname: '测试专用号' }, status: 'ok', checkedAt: NOW },
      diagnostics: {
        host: { dsh: '0.2.2-rc.5', node: 'v24.15.0', electron: '39.0.0', platform: 'win32' },
        checks: [
          { id: 'credentials', label: '凭据服务', ok: true, detail: '凭据服务可用，已保存登录凭证' },
          { id: 'settings', label: '设置服务', ok: false, detail: '只读：DSH 设置服务不可用' },
        ],
      },
    }),
    setSt: () => {}, patch: () => {}, msg: null, refresh: () => {},
  })
  const out = text(tree)

  assert.match(out, /测试专用号/)
  assert.match(out, /UID 123456789/)
  assert.match(out, /凭据服务可用/)
  assert.match(out, /0\.2\.2-rc\.5/)
  assert.match(out, /Node/)
  assert.match(out, /win32/)
  assert.match(out, /自检/)
  assert.match(out, /只读：DSH 设置服务不可用/)
  assert.match(out, /复制脱敏诊断/)

  const copy = find(tree, node => node.props && node.props['data-rp-btn'] !== undefined && text(node).includes('复制脱敏诊断'))
  assert.equal(copy.length, 1)
})

test('缺少凭据服务：账号页给出原因与恢复指引，并禁用扫码登录', async () => {
  const { __test } = await loadClient()
  const tree = __test.AccountTab({
    st: statusSt({
      credentials: { service: 'missing', recordPresent: false, legacyFilePresent: false },
      schedule: {
        enabled: true,
        lastCheckStartedAt: NOW - HOUR,
        nextDueAt: NOW + 5 * HOUR,
        paused: { kind: 'credentials', reason: 'DSH 缺少凭据服务，已暂停绑定与发送', at: NOW },
        waitUntil: null,
      },
    }),
    setSt: () => {}, patch: () => {}, msg: null, refresh: () => {},
  })
  const out = text(tree)

  assert.match(out, /缺少凭据服务/)
  assert.match(out, /桌面 profile/)
  assert.match(out, /安装\/启用凭据服务|安装凭据服务/)
  assert.match(out, /扫码绑定与自动发送已暂停/)

  const loginButton = find(tree, node => node.props && node.props['data-rp-btn'] !== undefined
    && text(node).includes('重新登录'))
  assert.equal(loginButton.length, 1)
  assert.equal(loginButton[0].props.disabled, true, '缺凭据服务时不能继续扫码绑定')
})

test('旧版明文凭据文件：账号页提示已停用并让用户删除后重新扫码', async () => {
  const { __test } = await loadClient()
  const out = text(__test.AccountTab({
    st: statusSt({
      credentials: { service: 'ok', recordPresent: false, legacyFilePresent: true },
    }),
    setSt: () => {}, patch: () => {}, msg: null, refresh: () => {},
  }))
  assert.match(out, /检测到旧版明文凭据文件，已停用，请删除后重新扫码/)
  assert.match(out, /状态目录|数据目录/)
})

test('错号指引：说明用已绑定账号重新扫码，而不是只说“不一致”', async () => {
  const { __test } = await loadClient()
  const guide = __test.mismatchGuide({ uid: 123456789, nickname: '测试专用号' })
  assert.match(guide, /当前扫码账号与已绑定账号不一致/)
  assert.match(guide, /用已绑定账号/)
  assert.match(guide, /重新扫码/)
  assert.match(guide, /测试专用号/)
  // 没有昵称时退回显示 UID，用户仍知道该扫哪个号。
  const byUid = __test.mismatchGuide({ uid: 123456789, nickname: null })
  assert.match(byUid, /UID 123456789/)

  // 刷新页面后账号仍是 mismatch：页面同样要给出下一步，而不是只留一个红徽标。
  const out = text(__test.AccountTab({
    st: statusSt({
      account: { bound: { uid: 123456789, nickname: '测试专用号' }, status: 'mismatch', checkedAt: NOW },
    }),
    setSt: () => {}, patch: () => {}, msg: null, refresh: () => {},
  }))
  assert.match(out, /用已绑定账号（测试专用号）重新扫码/)
})

test('暂停原因 credentials 在计划文案里有专属说法', async () => {
  const { __test } = await loadClient()
  const line = __test.nextCheckText({
    enabled: true,
    nextDueAt: NOW + HOUR,
    waitUntil: null,
    paused: { kind: 'credentials', reason: 'DSH 缺少凭据服务，已暂停绑定与发送', at: NOW },
  }, NOW)
  assert.equal(line, '下次检查：已暂停（缺少凭据服务）')
})

test('运行中的按钮保持禁用且文字可读', async () => {
  const { __test } = await loadClient()
  const st = statusSt({
    running: { mode: 'readonly', startedAt: NOW, progress: { phase: 'roots', videos: 0, videosTotal: 2 }, maySend: false },
  })
  const tree = __test.RunTab({ st, patch: () => {}, optim: {}, msg: null, refresh: () => {} })
  const buttons = find(tree, node => node.props && node.props['data-rp-btn'] !== undefined)

  const auto = buttons.find(button => text(button).includes('立即运行并跟楼'))
  assert.ok(auto, '运行中「立即运行并跟楼」仍要渲染')
  assert.equal(auto.props.disabled, true)
  const trial = buttons.find(button => text(button).includes('试跑进行中'))
  assert.ok(trial, '运行中「只读试跑」仍要渲染')
  assert.equal(trial.props.disabled, true)
})

test('主按钮与开关只用宿主主题 token，不再写死白字', () => {
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  const css = /const CSS = `([\s\S]*?)`/.exec(source)
  assert.ok(css, '没有找到 CSS 模板字符串')
  const text = css[1]

  const primary = /\[data-rp-btn\]\[data-primary\]\{([^}]*)\}/.exec(text)
  assert.ok(primary, '找不到主按钮规则')
  assert.match(primary[1], /background:var\(--dsw-alias-button-primary-fill,/)
  assert.match(primary[1], /color:var\(--dsw-alias-label-primary-foreground,/)
  assert.equal(/color:#fff\b/.test(primary[1]), false, '主按钮不能写死白字')

  const hover = /\[data-rp-btn\]\[data-primary\]:not\(:disabled\):hover\{([^}]*)\}/.exec(text)
  assert.ok(hover, '主按钮 hover 必须用宿主 token')
  assert.match(hover[1], /--dsw-alias-button-primary-hover/)

  const disabled = /\[data-rp-btn\]\[data-primary\]:disabled\{([^}]*)\}/.exec(text)
  assert.ok(disabled, '主按钮禁用态必须有独立配色')
  assert.match(disabled[1], /background:var\(--dsw-alias-button-primary-dimmed,/)
  assert.match(disabled[1], /color:var\(--dsw-alias-label-primary,/)
  assert.equal(/color:#fff\b/.test(disabled[1]), false, '禁用态白字会看不清')

  const track = /\[data-rp-switch\]\[data-on\]\{([^}]*)\}/.exec(text)
  assert.ok(track, '找不到开关开启态规则')
  assert.match(track[1], /background:var\(--dsw-alias-button-primary-fill,/)
  const dotOff = /\[data-rp-switch\] i\{([^}]*)\}/.exec(text)
  assert.ok(dotOff, '找不到开关关闭态圆点规则')
  assert.match(dotOff[1], /background:var\(--dsw-alias-label-primary,/)
  const dotOn = /\[data-rp-switch\]\[data-on\] i\{([^}]*)\}/.exec(text)
  assert.ok(dotOn, '找不到开关开启态圆点规则')
  assert.match(dotOn[1], /background:var\(--dsw-alias-label-primary-foreground,/)

  // 白块根因（ADR 0004）：品牌底色配白字、关闭态自绘焦点环都不允许回来。
  assert.equal(/color:#fff\b/i.test(text), false, '整份样式里不应再出现写死的白字')
  assert.equal(/background:var\(--dsw-alias-brand-primary/.test(text), false, '品牌底色不能当按钮/开关背景')
  assert.equal(/outline:\s*none/i.test(text), false, '焦点交由宿主 :focus-visible，不关掉焦点环')

  // 选中页签要有肉眼可见的状态：主题色下划线 + 加粗。
  const selected = /\[data-rp-tab\]\[aria-selected=true\]\{([^}]*)\}/.exec(text)
  assert.ok(selected, '找不到选中页签的样式')
  assert.match(selected[1], /border-bottom-color:var\(--dsw-alias-brand-primary,/)
  assert.match(selected[1], /font-weight:500/)
})

test('跟楼与额度页：每轮跟楼上限 1/2/3 选择，点选即保存 roundLimit', async () => {
  const { __test } = await loadClient()
  const base = statusSt()
  const st = statusSt({ config: { ...base.config, roundLimit: 2 } })
  const calls = []
  const tree = __test.QuotaTab({
    st, patch: (body, what, tab) => calls.push({ body, what, tab }), msg: null,
  })
  const out = text(tree)

  assert.match(out, /每轮跟楼上限/)
  const options = find(tree, node => node.props
    && node.props['data-rp-btn'] !== undefined
    && /^[123] 栋$/.test(text(node).trim()))
  assert.deepEqual(options.map(option => text(option).trim()), ['1 栋', '2 栋', '3 栋'])
  // 当前值 2 栋必须可辨：主按钮样式 + aria-pressed，键盘/读屏都能看出选中项。
  const pressed = options.filter(option => option.props['aria-pressed'] === 'true')
  assert.equal(pressed.length, 1)
  assert.equal(text(pressed[0]).trim(), '2 栋')
  assert.equal(pressed[0].props['data-primary'], '')

  options[0].props.onClick()
  assert.deepEqual(calls, [{ body: { roundLimit: 1 }, what: '每轮跟楼上限', tab: 'quota' }])
})
