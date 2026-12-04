// 脱敏诊断报告测试：输入全部由测试注入，不联网、不读写真实家目录。
// 重点锁三件事：版本来源可注入且读不到时不猜、自检项 id 固定、文本不含任何凭证。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { createDiagnostics, maskUid } from '../lib/diagnostics.mjs'
import { emptyState } from '../lib/state.mjs'

const NOW = Date.parse('2026-12-04T12:00:00.000Z')
const HOME = {
  base: 'C:\\Users\\tester\\.dsh',
  dir: 'C:\\Users\\tester\\.dsh\\6657-repeat',
  source: 'auto',
}

const BASE_INPUTS = {
  settings: { writable: true },
  model: {
    provider: 'deepseek-account',
    model: 'deepseek-flash',
    source: 'account',
    signedIn: true,
    available: true,
    error: null,
  },
  account: { bound: { uid: '123456789', nickname: '测试专用号' }, status: 'ok', checkedAt: NOW },
  credentials: { service: 'ok', recordPresent: true, legacyFilePresent: false },
}

function makeDiagnostics({
  ctx = { get: () => undefined },
  state = emptyState(),
  version = '0.2.0',
  env = {},
  readFile,
  exists = () => true,
} = {}) {
  return createDiagnostics({ ctx, version, home: HOME, state, env, readFile, exists, now: () => NOW })
}

test('maskUid：前 3 + *** + 后 3；空值返回空串', () => {
  assert.equal(maskUid('123456789'), '123***789')
  assert.equal(maskUid(123456789), '123***789')
  assert.equal(maskUid(''), '')
  assert.equal(maskUid(null), '')
  assert.equal(maskUid(undefined), '')
})

test('报告 text 含版本/平台/目录/昵称/脱敏 UID 与最近一轮摘要', async () => {
  const state = emptyState()
  state.login = { boundUid: '123456789', nickname: '测试专用号', status: 'ok', lastVerifiedAt: NOW }
  state.results.lastAuto = {
    mode: 'auto',
    outcome: 'chosen',
    reason: '已跟楼',
    finishedAt: NOW,
    send: { status: 'sent', rpid: '9', at: NOW },
  }
  const diagnostics = makeDiagnostics({
    state,
    ctx: { get: (name) => (name === 'dshVersion' ? '0.2.2-rc.5' : undefined) },
  })
  const { text, checks } = await diagnostics.report(BASE_INPUTS)

  assert.match(text, /插件版本：0\.2\.0/)
  assert.match(text, /DSH 版本：0\.2\.2-rc\.5/)
  assert.match(text, new RegExp(`Node：${process.versions.node.replaceAll('.', '\\.')}`))
  assert.match(text, new RegExp(`平台：${process.platform}`))
  assert.ok(text.includes(HOME.dir))
  assert.match(text, /绑定账号：测试专用号（UID 123\*\*\*789）/)
  assert.match(text, /凭据服务：可用/)
  assert.match(text, /设置服务：可写/)
  assert.match(text, /模型：deepseek-account \/ deepseek-flash/)
  assert.match(text, /最近一轮：自动检查 · 已跟楼/)

  assert.deepEqual(checks.map((check) => check.id), ['credentials', 'settings', 'state-dir', 'llm', 'account', 'node'])
  for (const check of checks) {
    assert.equal(typeof check.id, 'string')
    assert.equal(typeof check.label, 'string')
    assert.equal(typeof check.ok, 'boolean')
    assert.equal(typeof check.detail, 'string')
  }
  assert.equal(checks.every((check) => check.ok), true)
})

test('host：DSH 版本优先宿主服务，其次 DSH_INSTALL_DIR/package.json，读不到写「未知」', () => {
  const fromService = makeDiagnostics({
    ctx: { get: (name) => (name === 'dshVersion' ? '1.2.3' : undefined) },
    env: { DSH_INSTALL_DIR: 'C:\\dsh' },
    readFile: () => { throw new Error('不该读文件') },
  })
  assert.equal(fromService.host.dsh, '1.2.3')
  assert.equal(fromService.host.node, process.versions.node)
  assert.equal(fromService.host.platform, process.platform)

  const calls = []
  const fromDisk = makeDiagnostics({
    env: { DSH_INSTALL_DIR: 'C:\\dsh' },
    readFile: (file) => {
      calls.push(file)
      return JSON.stringify({ version: '9.9.9' })
    },
  })
  assert.equal(fromDisk.host.dsh, '9.9.9')
  assert.deepEqual(calls, [join('C:\\dsh', 'package.json')])

  const missing = makeDiagnostics({ env: {}, readFile: () => { throw new Error('no such file') } })
  assert.equal(missing.host.dsh, '未知')

  const broken = makeDiagnostics({
    env: { DSH_INSTALL_DIR: 'C:\\dsh' },
    readFile: () => 'not json',
  })
  assert.equal(broken.host.dsh, '未知')
})

test('缺少凭据服务与旧版明文文件：自检失败并在 text 里给出恢复提示', async () => {
  const diagnostics = makeDiagnostics()
  const { text, checks } = await diagnostics.report({
    ...BASE_INPUTS,
    credentials: { service: 'missing', recordPresent: false, legacyFilePresent: true },
  })
  const credentials = checks.find((check) => check.id === 'credentials')
  assert.equal(credentials.ok, false)
  assert.match(credentials.detail, /缺少凭据服务/)
  assert.match(credentials.detail, /桌面 profile/)
  assert.match(text, /凭据服务：缺少/)
  assert.match(text, /检测到旧版明文凭据文件，已停用，请删除后重新扫码/)
})

test('设置只读、模型不可用、未绑定账号时对应自检项失败', async () => {
  const diagnostics = makeDiagnostics()
  const { checks } = await diagnostics.report({
    settings: { writable: false },
    model: { provider: null, model: null, source: 'fallback', signedIn: false, available: false, error: null },
    account: { bound: null, status: 'none', checkedAt: null },
    credentials: { service: 'ok', recordPresent: false, legacyFilePresent: false },
  })
  const byId = Object.fromEntries(checks.map((check) => [check.id, check]))
  assert.equal(byId.settings.ok, false)
  assert.match(byId.settings.detail, /只读/)
  assert.equal(byId.llm.ok, false)
  assert.match(byId.llm.detail, /没有可用的模型路由/)
  assert.equal(byId.account.ok, false)
  assert.match(byId.account.detail, /未绑定/)
})

test('诊断文本绝不包含 cookie / SESSDATA / bili_jct / csrf / 二维码 key / token', async () => {
  const secrets = {
    sessdata: 'SESSDATA-SECRET-VALUE',
    biliJct: 'BILI-JCT-SECRET',
    csrf: 'CSRF-SECRET',
    token: 'TOKEN-SECRET',
    qrcodeKey: 'QRCODE-KEY-SECRET',
    cookie: 'SESSDATA=WHOLE-COOKIE-SECRET',
  }
  const state = emptyState()
  state.login = { boundUid: '123456789', nickname: '测试专用号', status: 'ok', lastVerifiedAt: NOW }
  // 恶意/历史字段：诊断不能整体序列化 state，只能挑安全字段。
  state.credentials = { ...secrets }
  state.qr = { key: secrets.qrcodeKey }
  state.results.lastAuto = {
    mode: 'auto', outcome: 'error', reason: '账号核验失败', finishedAt: NOW, send: null,
    token: secrets.token,
  }
  const diagnostics = makeDiagnostics({ state })
  const { text } = await diagnostics.report({
    ...BASE_INPUTS,
    model: {
      provider: 'deepseek-account',
      model: 'deepseek-flash',
      source: 'account',
      signedIn: true,
      available: true,
      error: { code: 'X', message: '模型错误' },
    },
  })
  for (const [name, value] of Object.entries(secrets)) {
    assert.equal(text.includes(value), false, `诊断泄露了 ${name}`)
  }
  assert.equal(/SESSDATA|bili_jct|csrf|qrcode_key|token=/i.test(text), false)
  assert.match(text, /最近一轮：自动检查 · 出错/)
})

test('没有运行记录时摘要如实写「没有运行记录」，不伪造时间', async () => {
  const diagnostics = makeDiagnostics()
  const { text } = await diagnostics.report(BASE_INPUTS)
  assert.match(text, /最近一轮：没有运行记录/)
})
