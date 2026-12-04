// #13 判读模型块的离线渲染测试。
//
// client.js 是 DSH 的经典脚本，不能跑真浏览器；这里用假 React 直接调用
// ModelSection / SampleResult，断言用户能看到的结构与文案，不碰内部实现。

import { test } from 'node:test'
import assert from 'node:assert/strict'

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
  await import(`../client.js?model=${counter += 1}`)
  assert.ok(loaded, 'client.js 必须调用 window.__ModuleLoader__.load')
  return loaded.factory(() => fakeReact)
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

function statusSt({ config = {}, model = {} } = {}) {
  return {
    ok: true,
    config: {
      judgeModelMode: 'follow',
      judgeProvider: '',
      judgeModel: '',
      ...config,
    },
    model: {
      provider: 'deepseek-account',
      model: 'deepseek-pro',
      source: 'follow',
      available: true,
      error: null,
      signedIn: true,
      ...model,
    },
  }
}

const radiosOf = (tree) => find(tree, (node) => node.props && node.props.type === 'radio')
const textInputsOf = (tree) => find(tree, (node) => node.props && node.props.type === 'text')

test('模型块二选一：跟随 DSH 与固定模型，按已保存的模式选中', async () => {
  const { __test } = await loadClient()

  const followTree = __test.ModelSection({ st: statusSt(), patch: () => {} })
  const radios = radiosOf(followTree)
  assert.equal(radios.length, 2)
  assert.deepEqual(radios.map((radio) => radio.props.value), ['follow', 'fixed'])
  assert.deepEqual(radios.map((radio) => radio.props.checked), [true, false])
  assert.equal(radios[0].props.name, radios[1].props.name, '两个单选项属于同一组')

  const choices = find(followTree, (node) => node.props && node.props['data-rp-choice'] !== undefined)
  assert.deepEqual(choices.map((choice) => text(choice).trim()), ['跟随 DSH', '固定模型'])

  const fixedTree = __test.ModelSection({
    st: statusSt({ config: { judgeModelMode: 'fixed', judgeProvider: 'deepseek-official', judgeModel: 'deepseek-flash' } }),
    patch: () => {},
  })
  assert.deepEqual(radiosOf(fixedTree).map((radio) => radio.props.checked), [false, true])
})

test('固定模式显示提供方与模型输入框及保存按钮；跟随模式不显示', async () => {
  const { __test } = await loadClient()

  const fixedTree = __test.ModelSection({
    st: statusSt({ config: { judgeModelMode: 'fixed', judgeProvider: 'deepseek-official', judgeModel: 'deepseek-flash' } }),
    patch: () => {},
  })
  const inputs = textInputsOf(fixedTree)
  assert.equal(inputs.length, 2)
  assert.deepEqual(inputs.map((input) => input.props.value), ['deepseek-official', 'deepseek-flash'])
  assert.match(text(fixedTree), /保存/)

  const followTree = __test.ModelSection({ st: statusSt(), patch: () => {} })
  assert.equal(textInputsOf(followTree).length, 0)
})

test('实际组合按解析结果显示来源：跟随 DSH、固定、不可用及原因', async () => {
  const { __test } = await loadClient()

  const follow = text(__test.ModelSection({ st: statusSt(), patch: () => {} }))
  assert.match(follow, /实际组合/)
  assert.match(follow, /deepseek-account \/ deepseek-pro（来源：跟随 DSH）/)

  const fixed = text(__test.ModelSection({
    st: statusSt({
      config: { judgeModelMode: 'fixed', judgeProvider: 'deepseek-official', judgeModel: 'deepseek-flash' },
      model: { provider: 'deepseek-official', model: 'deepseek-flash', source: 'fixed', available: true, error: null },
    }),
    patch: () => {},
  }))
  assert.match(fixed, /deepseek-official \/ deepseek-flash（来源：固定）/)

  const unavailable = text(__test.ModelSection({
    st: statusSt({
      config: { judgeModelMode: 'fixed', judgeProvider: 'deepseek-extra', judgeModel: 'deepseek-reasoner' },
      model: {
        provider: 'deepseek-extra',
        model: 'deepseek-reasoner',
        source: 'fixed',
        available: false,
        error: { code: 'MODEL_UNAVAILABLE', message: '固定提供方 deepseek-extra 不在当前 DSH 可用路由中' },
      },
    }),
    patch: () => {},
  }))
  assert.match(unavailable, /不可用/)
  assert.match(unavailable, /deepseek-extra 不在当前 DSH 可用路由中/)
})

test('选跟随立即保存；选固定先在本地展开字段，等保存时一次提交', async () => {
  const { __test } = await loadClient()

  const savedOnFixed = []
  const fixedTree = __test.ModelSection({
    st: statusSt({ config: { judgeModelMode: 'fixed', judgeProvider: 'deepseek-official', judgeModel: 'deepseek-flash' } }),
    patch: (body, what, tab) => savedOnFixed.push({ body, what, tab }),
  })
  radiosOf(fixedTree)[0].props.onChange()
  assert.deepEqual(savedOnFixed, [{ body: { judgeModelMode: 'follow' }, what: '判读模型来源', tab: 'search' }])

  const savedOnFollow = []
  const followTree = __test.ModelSection({
    st: statusSt(),
    patch: (body, what, tab) => savedOnFollow.push({ body, what, tab }),
  })
  radiosOf(followTree)[1].props.onChange()
  assert.deepEqual(savedOnFollow, [], '固定模式要求提供方与模型一起保存，不能只提交模式')
})

test('样例试判按钮在模型块里；结果区展示判断、理由、证据与试判组合', async () => {
  const { __test } = await loadClient()

  const tree = __test.ModelSection({ st: statusSt(), patch: () => {} })
  const buttons = find(tree, (node) => node.props && node.props['data-rp-btn'] !== undefined)
  const sampleButton = buttons.find((button) => text(button).includes('样例试判'))
  assert.ok(sampleButton, '模型块必须有「样例试判」按钮')
  assert.equal(sampleButton.props.type, 'button')

  const ok = text(__test.SampleResult({
    result: {
      ok: true,
      sample: { title: '【玩机器】这波走位是开了天眼吗', root: '这波走位像开了天眼', recent: ['这波走位像开了天眼'] },
      decision: { follow: true, commonReaction: false, reason: '楼内三人接同一句', evidence: ['这波走位像开了天眼'] },
      model: { provider: 'deepseek-official', model: 'deepseek-flash', source: 'fixed' },
    },
  }))
  assert.match(ok, /样例：.*玩机器/)
  assert.match(ok, /判断：可以跟/)
  assert.match(ok, /理由：楼内三人接同一句/)
  assert.match(ok, /证据：这波走位像开了天眼/)
  assert.match(ok, /试判组合：deepseek-official \/ deepseek-flash（来源：固定）/)

  const failed = text(__test.SampleResult({
    result: { ok: false, error: '固定模型不可用；请到「检索与判读」改回跟随或改成可用模型' },
  }))
  assert.match(failed, /样例试判失败/)
  assert.match(failed, /请到「检索与判读」/)
})
