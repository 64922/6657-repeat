import { test } from 'node:test'
import assert from 'node:assert/strict'
import { resolveModel } from '../lib/model.mjs'

/**
 * 假 ctx：只实现 resolveModel 依赖的三个入口。
 * providers 传 provider id 数组，模拟 ctx.llm.listProviders() 的返回值。
 */
function fakeCtx({ providers = [], selection, account = 'signed-out', getStateThrows = false, withLlm = true } = {}) {
  return {
    get(name) {
      if (name === 'deepseekAccount') {
        return {
          async getState() {
            if (getStateThrows) throw new Error('账号服务不可用')
            return { status: account }
          },
        }
      }
      if (name === 'agentDefaultModel') return { currentSelection: () => selection }
      return undefined
    },
    llm: withLlm ? { listProviders: () => providers.map((id) => ({ id, name: id })) } : undefined,
  }
}

test('已登录且账号路由已注册时使用 deepseek-account，模型跟随同一 provider 的默认选择', async () => {
  const ctx = fakeCtx({
    providers: ['deepseek-account', 'deepseek-official'],
    selection: { provider: 'deepseek-account', model: 'deepseek-pro' },
    account: 'credential-stored',
  })
  assert.deepEqual(await resolveModel(ctx), {
    provider: 'deepseek-account',
    model: 'deepseek-pro',
    signedIn: true,
    source: 'account',
  })
})

test('已登录但默认选择是别的 provider 时仍用账号路由，模型退回 deepseek-flash', async () => {
  const ctx = fakeCtx({
    providers: ['deepseek-account', 'deepseek-official'],
    selection: { provider: 'deepseek-official', model: 'deepseek-reasoner' },
    account: 'credential-stored',
  })
  assert.deepEqual(await resolveModel(ctx), {
    provider: 'deepseek-account',
    model: 'deepseek-flash',
    signedIn: true,
    source: 'account',
  })
})

test('未登录时跟随用户默认选择，source 为 default', async () => {
  const ctx = fakeCtx({
    providers: ['deepseek-account', 'deepseek-official'],
    selection: { provider: 'deepseek-official', model: 'deepseek-reasoner' },
  })
  assert.deepEqual(await resolveModel(ctx), {
    provider: 'deepseek-official',
    model: 'deepseek-reasoner',
    signedIn: false,
    source: 'default',
  })
})

test('未登录且没有默认选择时退回 deepseek-official 与 deepseek-flash', async () => {
  const ctx = fakeCtx({ providers: ['deepseek-account', 'deepseek-official'] })
  assert.deepEqual(await resolveModel(ctx), {
    provider: 'deepseek-official',
    model: 'deepseek-flash',
    signedIn: false,
    source: 'fallback',
  })
})

test('默认选择的 provider 未注册时退回 deepseek-official', async () => {
  const ctx = fakeCtx({
    providers: ['deepseek-official'],
    selection: { provider: 'deepseek-account', model: 'deepseek-pro' },
  })
  assert.deepEqual(await resolveModel(ctx), {
    provider: 'deepseek-official',
    model: 'deepseek-flash',
    signedIn: false,
    source: 'fallback',
  })
})

test('已登录但账号路由未注册时降级到默认选择', async () => {
  const ctx = fakeCtx({
    providers: ['deepseek-official'],
    selection: { provider: 'deepseek-official', model: 'deepseek-reasoner' },
    account: 'credential-stored',
  })
  assert.deepEqual(await resolveModel(ctx), {
    provider: 'deepseek-official',
    model: 'deepseek-reasoner',
    signedIn: true,
    source: 'default',
  })
})

test('ctx 或 ctx.llm 缺失时返回可判断的空选择，且不抛错', async () => {
  const empty = { provider: null, model: null, signedIn: false, source: 'fallback' }
  assert.deepEqual(await resolveModel(undefined), empty)
  assert.deepEqual(await resolveModel(fakeCtx({ withLlm: false })), empty)
})

test('账号状态读取抛错时按未登录处理，不中断选择', async () => {
  const ctx = fakeCtx({
    providers: ['deepseek-account', 'deepseek-official'],
    selection: { provider: 'deepseek-official', model: 'deepseek-reasoner' },
    getStateThrows: true,
  })
  assert.deepEqual(await resolveModel(ctx), {
    provider: 'deepseek-official',
    model: 'deepseek-reasoner',
    signedIn: false,
    source: 'default',
  })
})
