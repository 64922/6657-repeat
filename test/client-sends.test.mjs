// 工单 #18：运行页「本轮逐栋结果」的离线渲染测试。
//
// client.js 是经典脚本，由 DSH 的 __ModuleLoader__ 加载；这里用假 window/document/React
// 走真实注册路径，再直接渲染无 hooks 的 ResultsSection，断言用户看到的逐栋回执文案。

import { test } from 'node:test'
import assert from 'node:assert/strict'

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
  await import(`../client.js?sends=${counter += 1}`)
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

function resultsSt(lastAuto) {
  return {
    now: NOW,
    schedule: { enabled: true, nextDueAt: NOW + 6 * HOUR, waitUntil: null, paused: null, firstRun: false },
    results: { lastAuto },
  }
}

test('本轮逐栋结果：按发送顺序展示已跟楼、待确认、未发送及错误原因', async () => {
  const { __test } = await loadClient()
  const st = resultsSt({
    mode: 'auto',
    outcome: 'chosen',
    finishedAt: NOW,
    examined: { videos: 3, roots: 3, threads: 3, candidates: 3, perVideo: [] },
    picks: [],
    sends: [
      { bvid: 'BV1sendA', rootId: '5001', status: 'sent', rpid: 'rpid-A', at: NOW, error: null },
      {
        bvid: 'BV1sendB', rootId: '6001', status: 'unknown', rpid: null, at: NOW,
        error: { kind: 'unknown', code: 'TIMEOUT', message: '请求超时', at: NOW },
      },
      {
        bvid: 'BV1sendC', rootId: '7001', status: 'failed', rpid: null, at: NOW,
        error: { kind: 'rate-limit', code: -509, message: '请求过于频繁', at: NOW },
      },
    ],
    notSelected: [{ bvid: 'BV1sendC', rootId: '7001', reason: '发送前复核未通过' }],
    chosen: null,
    reason: '1 栋待确认；1 栋发送失败（-509），已释放名额',
    error: null,
    send: { status: 'failed', error: { kind: 'rate-limit', code: -509, message: '请求过于频繁', at: NOW } },
  })

  const out = text(__test.ResultsSection({ st }))

  assert.match(out, /本轮逐栋结果（按发送顺序）/)
  assert.match(out, /1\. 楼 5001 · 已跟楼/)
  assert.match(out, /2\. 楼 6001 · 待确认/)
  assert.match(out, /3\. 楼 7001 · 未发送/)
  assert.equal(out.indexOf('楼 5001') < out.indexOf('楼 6001'), true, '按宿主给的发送顺序展示')
  assert.equal(out.indexOf('楼 6001') < out.indexOf('楼 7001'), true, '按宿主给的发送顺序展示')
  assert.match(out, /回复 ID：rpid-A/)
  assert.match(out, /错误：TIMEOUT 请求超时/)
  assert.match(out, /错误：-509 请求过于频繁/)
  // 未发原因继续走已有的未选原因区，不另造一套文案。
  assert.match(out, /发送前复核未通过/)
})

test('没有逐栋回执时不渲染逐栋结果区（只读试跑与旧记录）', async () => {
  const { __test } = await loadClient()
  const st = resultsSt({
    mode: 'auto',
    outcome: 'none',
    finishedAt: NOW,
    examined: { videos: 1, roots: 1, threads: 0, candidates: 0, perVideo: [] },
    reason: '未发现合格楼',
    error: null,
    send: null,
  })

  const out = text(__test.ResultsSection({ st }))
  assert.equal(out.includes('本轮逐栋结果'), false)
})
