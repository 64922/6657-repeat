// #13 模型选择的装配级测试：用假 ctx + 假 llm 调 apply()，走真实的 /status、
// /judge/sample 与 /run 路由。不联网、不发送任何公开评论。
//
// 覆盖三条验收：
//   1. 跟随模式完整采用当前提供方与模型；固定选择保存后 /status 与试判都回读同一组合。
//   2. 页面显示的实际组合（/status.model）与样例试判用的组合一致。
//   3. 固定模型不可用时判读直接失败：轮次 outcome=error、理由指出改回哪里，本轮不读 B 站、不发送。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, Config } from '../index.js'

const BASE = 'http://127.0.0.1:53416'
const API = `${BASE}/api/6657-repeat`
const VERDICT = { follow: true, commonReaction: false, reason: '楼内三人接同一句', evidence: ['这波走位像开了天眼'] }

async function until(predicate, label = '条件', timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs
  while (!(await predicate())) {
    assert.ok(Date.now() < deadline, `等待超时：${label}`)
    await new Promise((resolveWait) => setTimeout(resolveWait, 5))
  }
}

/** 把全局 fetch 换成记录器：样例试判与不可用轮次都不该发起任何 B 站请求。 */
function blockNetwork(t) {
  const urls = []
  const original = globalThis.fetch
  globalThis.fetch = async (url) => {
    urls.push(String(url))
    throw new Error('测试不应联网')
  }
  t.after(() => { globalThis.fetch = original })
  return urls
}

/** 假 ctx.llm：记录每次 stream 的 provider/model，返回一个合法判读。 */
function makeLlm({ providers = ['deepseek-account', 'deepseek-official'], models = ['deepseek-flash', 'deepseek-reasoner'] } = {}) {
  const calls = []
  return {
    calls,
    listProviders: () => providers.map((id) => ({ id, name: id })),
    async listModels(provider) {
      return models.map((id) => ({ provider, id, name: id }))
    },
    stream(options) {
      calls.push(options)
      return (async function* () {
        yield { type: 'text-delta', text: JSON.stringify(VERDICT) }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  }
}

function install(t, { config = {}, llm, selection, signedIn = false, settings, configEditor } = {}) {
  const homeRoot = mkdtempSync(join(tmpdir(), 'repeat-model-'))
  const registered = []
  const disposers = []
  const connection = {
    fetch: {
      register(route) {
        registered.push(route)
        return async () => {}
      },
    },
  }
  const ctx = {
    get(name) {
      if (name === 'dshHomePath') return () => homeRoot
      if (name === 'llm') return llm
      if (name === 'deepseekAccount') {
        return signedIn ? { async getState() { return { status: 'credential-stored' } } } : undefined
      }
      if (name === 'agentDefaultModel') return selection ? { currentSelection: () => selection } : undefined
      if (name === 'settings') return settings
      if (name === 'configEditor') return configEditor
      if (name === 'connection') return connection
      return undefined
    },
    inject(deps, callback) {
      if (deps.includes('connection')) {
        callback({ connection, effect: (fn) => { disposers.push(fn()) } })
      }
    },
    effect(fn) { disposers.push(fn()) },
    interval: () => () => {},
    tools: { register: () => {} },
    logger: { info() {}, warn() {} },
    fiber: {},
  }
  apply(ctx, Config({ dshHome: homeRoot, ...config }))
  t.after(() => {
    for (const dispose of disposers) {
      const cleanup = dispose()
      if (cleanup && typeof cleanup.then === 'function') cleanup.catch(() => {})
    }
    rmSync(homeRoot, { recursive: true, force: true })
  })

  const route = (path) => {
    const found = registered.find((item) => item.path === `${API.replace(BASE, '')}/${path}`)
    assert.ok(found, `缺少路由 ${path}`)
    return found
  }
  const call = async (path, { method = 'GET', body } = {}) => {
    const init = { method }
    if (body !== undefined) {
      init.body = JSON.stringify(body)
      init.headers = { 'content-type': 'application/json' }
    }
    const url = `${API}/${path}`
    const response = await route(path).fetch(new Request(url, init))
    return { response, body: await response.json() }
  }
  const status = async () => (await call('status')).body
  return { homeRoot, registered, call, status }
}

/** 让后台轮次跑完：轮询 /status 直到条件成立。 */
async function waitFor(status, predicate, label) {
  let view = null
  await until(async () => {
    view = await status()
    return predicate(view)
  }, label)
  return view
}

test('跟随模式：样例试判采用 DSH 当前提供方与模型，/status.model 显示同一组合', async (t) => {
  const fetchUrls = blockNetwork(t)
  const llm = makeLlm()
  const h = install(t, {
    llm,
    selection: { provider: 'deepseek-account', model: 'deepseek-reasoner' },
    signedIn: true,
  })

  const sample = await h.call('judge/sample', { method: 'POST' })
  assert.equal(sample.body.ok, true)
  assert.match(sample.body.sample.title, /玩机器/)
  assert.equal(typeof sample.body.sample.root, 'string')
  assert.ok(sample.body.sample.recent.length >= 2)
  assert.deepEqual(sample.body.decision, VERDICT)
  assert.deepEqual(sample.body.model, {
    provider: 'deepseek-account',
    model: 'deepseek-reasoner',
    source: 'follow',
  })

  assert.equal(llm.calls.length, 1)
  assert.equal(llm.calls[0].provider, 'deepseek-account')
  assert.equal(llm.calls[0].model, 'deepseek-reasoner')

  const view = await h.status()
  assert.deepEqual(view.model, {
    provider: 'deepseek-account',
    model: 'deepseek-reasoner',
    source: 'follow',
    available: true,
    error: null,
    signedIn: true,
  })
  // 样例试判不写轮次：结果槽仍为空。
  assert.equal(view.results.lastTrial, null)
  assert.equal(view.results.lastAuto, null)
  assert.deepEqual(fetchUrls, [], '样例试判不得发起 B 站请求')
})

test('固定模式：保存后的选择在 /status 回读为实际组合，样例试判用的是同一组合', async (t) => {
  const fetchUrls = blockNetwork(t)
  const llm = makeLlm()
  const h = install(t, {
    llm,
    // 跟随模式本会选账号路由；固定模式必须无视它。
    selection: { provider: 'deepseek-account', model: 'deepseek-reasoner' },
    signedIn: true,
    config: { judgeModelMode: 'fixed', judgeProvider: 'deepseek-official', judgeModel: 'deepseek-flash' },
  })

  const view = await h.status()
  assert.deepEqual(view.model, {
    provider: 'deepseek-official',
    model: 'deepseek-flash',
    source: 'fixed',
    available: true,
    error: null,
    signedIn: true,
  })

  const sample = await h.call('judge/sample', { method: 'POST' })
  assert.equal(sample.body.ok, true)
  assert.deepEqual(sample.body.model, {
    provider: 'deepseek-official',
    model: 'deepseek-flash',
    source: 'fixed',
  })
  assert.equal(llm.calls[0].provider, 'deepseek-official')
  assert.equal(llm.calls[0].model, 'deepseek-flash')
  const after = await h.status()
  assert.equal(after.results.lastTrial, null, '样例试判不写轮次结果')
  assert.deepEqual(fetchUrls, [], '样例试判不得发起 B 站请求')
})

test('固定选择经 /config 保存后立即被 /status 与样例试判回读；缺字段的保存被拒且不改现有组合', async (t) => {
  const fetchUrls = blockNetwork(t)
  const llm = makeLlm()
  const updates = []
  let revision = 0
  const settings = {
    describe: () => [{ ns: 'repeat-review', revision }],
    async update(ns, patch, expectedRevision) {
      updates.push({ ns, patch, expectedRevision })
      revision += 1
    },
    configure: () => () => {},
  }
  const configEditor = { entries: () => [{ options: { id: 'repeat-review', name: 'dsh-6657-repeat' } }] }
  const h = install(t, { llm, settings, configEditor })

  const saved = await h.call('config', {
    method: 'POST',
    body: { judgeModelMode: 'fixed', judgeProvider: 'deepseek-official', judgeModel: 'deepseek-flash' },
  })
  assert.equal(saved.body.ok, true)
  assert.equal(saved.body.config.judgeModelMode, 'fixed')
  assert.equal(saved.body.config.judgeProvider, 'deepseek-official')
  assert.equal(saved.body.config.judgeModel, 'deepseek-flash')
  assert.deepEqual(updates, [{
    ns: 'repeat-review',
    patch: { judgeModelMode: 'fixed', judgeProvider: 'deepseek-official', judgeModel: 'deepseek-flash' },
    expectedRevision: 0,
  }])

  // 保存后 /status 与实际试判都回读同一份固定组合（重启后同样由 Config 回读）。
  const view = await h.status()
  assert.deepEqual(view.model, {
    provider: 'deepseek-official',
    model: 'deepseek-flash',
    source: 'fixed',
    available: true,
    error: null,
    signedIn: false,
  })
  const sample = await h.call('judge/sample', { method: 'POST' })
  assert.equal(sample.body.ok, true)
  assert.deepEqual(sample.body.model, {
    provider: 'deepseek-official',
    model: 'deepseek-flash',
    source: 'fixed',
  })

  // 只填一半的固定模型会被跨字段校验拒绝，且不会改动已保存的组合。
  const rejected = await h.call('config', {
    method: 'POST',
    body: { judgeModelMode: 'fixed', judgeProvider: 'deepseek-official', judgeModel: '' },
  })
  assert.equal(rejected.body.ok, false)
  assert.match(rejected.body.error, /固定模型必须同时填写提供方和模型/)
  assert.equal(updates.length, 1)
  const after = await h.status()
  assert.equal(after.model.available, true)
  assert.equal(after.model.model, 'deepseek-flash')
  assert.deepEqual(fetchUrls, [])
})

test('固定模型解析不到：样例试判返回 {ok:false,error}，/status 标不可用并给原因', async (t) => {
  const fetchUrls = blockNetwork(t)
  const llm = makeLlm()
  const h = install(t, {
    llm,
    config: { judgeModelMode: 'fixed', judgeProvider: 'deepseek-extra', judgeModel: 'deepseek-reasoner' },
  })

  const sample = await h.call('judge/sample', { method: 'POST' })
  assert.equal(sample.response.status, 200)
  assert.equal(sample.body.ok, false)
  assert.match(sample.body.error, /deepseek-extra/)
  assert.match(sample.body.error, /请到「检索与判读」改回跟随或改成可用模型/)
  assert.equal(llm.calls.length, 0, '不可用时不得调用模型')

  const view = await h.status()
  assert.equal(view.model.available, false)
  assert.equal(view.model.source, 'fixed')
  assert.equal(view.model.provider, 'deepseek-extra')
  assert.equal(view.model.error.code, 'MODEL_UNAVAILABLE')
  assert.match(view.model.error.message, /deepseek-extra/)
  assert.equal(view.config.judgeModelMode, 'fixed')
  assert.deepEqual(fetchUrls, [])

  // /diagnostics 与 /status 用同一份解析结果：固定不可用时不能悄悄显示跟随组合。
  const report = await h.call('diagnostics')
  assert.equal(report.body.ok, true)
  assert.match(report.body.text, /模型：没有可用的模型路由（来源：fixed）/)
})

test('固定模型不可用时真实轮次直接失败：不读 B 站、不发送，理由指出改回哪里', async (t) => {
  const fetchUrls = blockNetwork(t)

  const h = install(t, {
    llm: makeLlm(),
    config: { judgeModelMode: 'fixed', judgeProvider: 'deepseek-extra', judgeModel: 'deepseek-reasoner' },
  })

  const started = await h.call('run', { method: 'POST', body: { mode: 'readonly' } })
  assert.equal(started.body.ok, true)

  const view = await waitFor(h.status, (current) => current.results && current.results.lastTrial != null, '试跑结果')
  const trial = view.results.lastTrial
  assert.equal(trial.outcome, 'error')
  assert.equal(trial.error.code, 'MODEL_UNAVAILABLE')
  assert.match(trial.reason, /deepseek-extra/)
  assert.match(trial.reason, /请到「检索与判读」改回跟随或改成可用模型/)
  assert.equal(trial.chosen, null)
  assert.equal(trial.send, null)
  assert.deepEqual(fetchUrls, [], '固定模型不可用时连 B 站账号核验都不该发起')

  // 本轮不写 successes/pending：没有任何发送尝试。
  const saved = JSON.parse(readFileSync(join(h.homeRoot, '6657-repeat', 'state.json'), 'utf8'))
  assert.deepEqual(saved.successes, [])
  assert.deepEqual(saved.pending, [])
})
