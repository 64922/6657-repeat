import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createSend, isValidReplyId } from '../lib/send.mjs'

const NOW = Date.parse('2026-12-03T12:00:00.000Z')
const REPLY_ADD_URL = 'https://api.bilibili.com/x/v2/reply/add'
const CSRF = 'CSRF-SECRET-VALUE'
const MESSAGE = ' 原句 [doge]，接！ '
const DM_IMG_INTER = '{"ds":[],"wh":[0,0,0],"of":[0,0,0]}'
const VIDEO = { bvid: 'BV1Z1kzzAEHu', aid: 117720691508280 }
const ROOT = { id: '265636002528' }

/** 假 client：只记录 requestJson 调用并返回脚本化结果，不触网。 */
function makeClient(result) {
  const calls = []
  return {
    calls,
    async requestJson(url, options = {}) {
      calls.push({ url, ...options })
      if (typeof result === 'function') return result(url, options)
      return result
    },
  }
}

function makeSend(client, { csrf = CSRF, now = () => NOW, signal } = {}) {
  return {
    send: createSend({ client, getCsrf: () => csrf, now }),
    signal,
  }
}

const okReceipt = { ok: true, code: 0, data: { rpid: 3043212039, rpid_str: '3043212039' } }

test('发送成功：dm_*/web_location 走 URL query 参与 WBI，业务字段走表单，返回 sent 与 rpid', async () => {
  const client = makeClient(okReceipt)
  const { send } = makeSend(client)
  const receipt = await send({ video: VIDEO, root: ROOT, text: MESSAGE })

  assert.equal(client.calls.length, 1)
  const call = client.calls[0]
  const target = new URL(call.url)
  assert.equal(`${target.origin}${target.pathname}`, REPLY_ADD_URL)
  assert.equal(call.method, 'POST')
  assert.equal(call.sign, true)
  assert.ok(call.body instanceof URLSearchParams, '请求体必须是 form-urlencoded 的 URLSearchParams')

  // dm_* 与 web_location 是 URL query 参数：只有拼在 URL 上，net 的 wbi 签名才会覆盖它们。
  const query = target.searchParams
  assert.deepEqual([...query.keys()].sort(), [
    'dm_cover_img_str', 'dm_img_inter', 'dm_img_list', 'dm_img_str', 'web_location',
  ])
  assert.equal(query.get('dm_img_list'), '[]')
  assert.match(query.get('dm_img_str'), /^[A-Za-z0-9]{2}$/)
  assert.match(query.get('dm_cover_img_str'), /^[A-Za-z0-9]{2}$/)
  assert.equal(query.get('dm_img_inter'), DM_IMG_INTER)
  assert.equal(query.get('web_location'), '1550101')

  const form = call.body
  assert.equal(form.get('oid'), String(VIDEO.aid))
  assert.equal(form.get('type'), '1')
  assert.equal(form.get('root'), ROOT.id)
  assert.equal(form.get('parent'), ROOT.id)
  assert.equal(form.get('message'), MESSAGE, 'message 必须原句原样，保留空格、标点与表情')
  assert.equal(form.get('plat'), '1')
  assert.equal(form.get('csrf'), CSRF)
  assert.equal(form.get('csrf_token'), CSRF)
  assert.deepEqual(JSON.parse(form.get('statistics')), { appId: 100, platform: 5 })
  assert.equal(form.get('gaia_source'), 'main_web')
  for (const key of ['dm_img_list', 'dm_img_str', 'dm_cover_img_str', 'dm_img_inter', 'web_location']) {
    assert.equal(form.has(key), false, `${key} 不应出现在 form body`)
  }

  assert.deepEqual(receipt, { status: 'sent', rpid: '3043212039', at: NOW })
})

test('成功回执只有 rpid_str 时也取到回复 ID', async () => {
  const client = makeClient({ ok: true, code: 0, data: { rpid_str: '998877' } })
  const { send } = makeSend(client)
  const receipt = await send({ video: VIDEO, root: ROOT, text: MESSAGE })
  assert.deepEqual(receipt, { status: 'sent', rpid: '998877', at: NOW })
})

test('有效回复 ID：只认十进制正整数与安全正整数，0/负数/小数/非数字都无效', () => {
  for (const value of ['1', '3043212039', 1, 3043212039, Number.MAX_SAFE_INTEGER]) {
    assert.equal(isValidReplyId(value), true, `${JSON.stringify(value)} 应视为有效回复 ID`)
  }
  for (const value of [
    undefined, null, '', '0', 0, '-1', -1, '1.5', 1.5, 'abc', ' 1', '1 ', 'rpid-1',
    NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, true, {}, [],
  ]) {
    assert.equal(isValidReplyId(value), false, `${JSON.stringify(value)} 应视为无效回复 ID`)
  }
})

test('成功回执缺 rpid：归为 unknown（请求可能已落库），绝不当作 sent', async () => {
  for (const data of [{}, null, { rpid: undefined }]) {
    const client = makeClient({ ok: true, code: 0, data })
    const { send } = makeSend(client)
    const receipt = await send({ video: VIDEO, root: ROOT, text: MESSAGE })

    assert.equal(receipt.status, 'unknown')
    assert.equal(receipt.at, NOW)
    assert.equal(receipt.rpid, undefined, 'unknown 回执不得带回复 ID')
    assert.equal(receipt.error.kind, 'unknown')
    assert.equal(receipt.error.code, 'INVALID_RPID')
    assert.equal(receipt.error.at, NOW)
  }
})

test('成功回执 rpid 为 0、负数或非数字：一律 unknown，不能写成功释放名额', async () => {
  const invalid = [{ rpid: 0 }, { rpid: '0' }, { rpid: -12 }, { rpid: '-12' }, { rpid: 'rpid-abc' }, { rpid: 0, rpid_str: '0' }]
  for (const data of invalid) {
    const client = makeClient({ ok: true, code: 0, data })
    const { send } = makeSend(client)
    const receipt = await send({ video: VIDEO, root: ROOT, text: MESSAGE })
    assert.equal(receipt.status, 'unknown', `${JSON.stringify(data)} 必须按待确认处理`)
    assert.equal(receipt.error.code, 'INVALID_RPID')
  }
})

test('成功回执的 rpid 为字符串数字或数字：sent 且回复 ID 归一为有效字符串', async () => {
  const cases = [
    [{ rpid: '3043212039' }, '3043212039'],
    [{ rpid: 998877 }, '998877'],
  ]
  for (const [data, expected] of cases) {
    const client = makeClient({ ok: true, code: 0, data })
    const { send } = makeSend(client)
    const receipt = await send({ video: VIDEO, root: ROOT, text: MESSAGE })
    assert.deepEqual(receipt, { status: 'sent', rpid: expected, at: NOW })
    assert.equal(isValidReplyId(receipt.rpid), true)
  }
})

test('超时与网络中断无法确认是否到达：记为 unknown，不当作明确失败', async () => {
  for (const code of ['TIMEOUT', 'NETWORK']) {
    const error = { kind: 'unknown', code, message: code === 'TIMEOUT' ? '请求超时' : '网络断开', at: NOW }
    const client = makeClient({ ok: false, error })
    const { send } = makeSend(client)
    const receipt = await send({ video: VIDEO, root: ROOT, text: MESSAGE })
    assert.equal(receipt.status, 'unknown', `${code} 必须是 unknown`)
    assert.equal(receipt.at, NOW)
    assert.deepEqual(receipt.error, error)
  }
})

test('明确业务错误：未登录/csrf 失败归 auth，风控码归 rate-limit，均为 failed', async () => {
  const cases = [
    [{ kind: 'auth', code: -101, message: '账号未登录', at: NOW }, 'auth'],
    [{ kind: 'auth', code: -111, message: 'csrf 校验失败', at: NOW }, 'auth'],
    [{ kind: 'rate-limit', code: -412, message: '请求被拦截', at: NOW }, 'rate-limit'],
    [{ kind: 'rate-limit', code: -509, message: '请求过于频繁', at: NOW, retryAfterMs: 2000 }, 'rate-limit'],
    [{ kind: 'verification', code: -352, message: '风控校验失败', at: NOW }, 'verification'],
    [{ kind: 'unknown', code: 500, message: 'HTTP 500', at: NOW }, 'unknown'],
  ]
  for (const [error] of cases) {
    const client = makeClient({ ok: false, error })
    const { send } = makeSend(client)
    const receipt = await send({ video: VIDEO, root: ROOT, text: MESSAGE })
    assert.equal(receipt.status, 'failed')
    assert.deepEqual(receipt.error, error)
    assert.equal(receipt.error.kind, error.kind)
  }
})

test('缺失 csrf 时不发请求，直接 failed NO_CSRF', async () => {
  const client = makeClient(okReceipt)
  const { send } = makeSend(client, { csrf: '' })
  const receipt = await send({ video: VIDEO, root: ROOT, text: MESSAGE })
  assert.equal(client.calls.length, 0)
  assert.equal(receipt.status, 'failed')
  assert.deepEqual(receipt.error, {
    kind: 'auth', code: 'NO_CSRF', message: '缺少 csrf（未登录或凭证无效）', at: NOW,
  })
})

test('外部取消时抛出 AbortError，交给 round 处理', async () => {
  const controller = new AbortController()
  const client = makeClient(async () => {
    controller.abort()
    throw Object.assign(new Error('已取消'), { name: 'AbortError' })
  })
  const { send } = makeSend(client)
  await assert.rejects(
    send({ video: VIDEO, root: ROOT, text: MESSAGE, signal: controller.signal }),
    { name: 'AbortError' },
  )
})

test('requestJson 意外抛错视为结果未知（不重复发送），错误信息不带原句与 csrf', async () => {
  const client = makeClient(() => { throw new Error('底层连接被重置') })
  const { send } = makeSend(client)
  const receipt = await send({ video: VIDEO, root: ROOT, text: MESSAGE })
  assert.equal(receipt.status, 'unknown')
  assert.equal(receipt.error.kind, 'unknown')
  assert.equal(receipt.error.code, 'REQUEST_THREW')
  assert.equal(JSON.stringify(receipt).includes(MESSAGE), false)
  assert.equal(JSON.stringify(receipt).includes(CSRF), false)
})

test('日志与返回值都不含 message、csrf 与 cookie 值', async () => {
  const messages = []
  const originals = { log: console.log, warn: console.warn, error: console.error, info: console.info }
  for (const name of Object.keys(originals)) {
    console[name] = (...args) => { messages.push(args.map(String).join(' ')) }
  }
  try {
    const client = makeClient(okReceipt)
    const { send } = makeSend(client)
    const receipt = await send({ video: VIDEO, root: ROOT, text: MESSAGE })
    const text = JSON.stringify(receipt)
    assert.equal(text.includes(MESSAGE), false)
    assert.equal(text.includes(CSRF), false)
    assert.equal(text.includes('SESSDATA'), false)
    assert.deepEqual(messages, [])
  } finally {
    Object.assign(console, originals)
  }
})
