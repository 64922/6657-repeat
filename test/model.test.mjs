import { test } from 'node:test'
import assert from 'node:assert/strict'
import { resolveModel } from '../lib/model.mjs'

/**
 * 假 ctx：实现 resolveModel 依赖的入口。
 * providers 传 provider id 数组，simulate ctx.llm.listProviders()；
 * models 是 provider → 模型 id 数组的映射，模拟 ctx.llm.listModels(provider)。
 */
function fakeCtx({
  providers = [],
  models = {},
  selection,
  account = 'signed-out',
  getStateThrows = false,
  listModelsThrows = false,
  withLlm = true,
} = {}) {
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
    llm: withLlm
      ? {
          listProviders: () => providers.map((id) => ({ id, name: id })),
          async listModels(provider) {
            if (listModelsThrows) throw new Error('模型目录读取失败')
            return (models[provider] ?? []).map((id) => ({ provider, id, name: id }))
          },
        }
      : undefined,
  }
}

const FIXED = { judgeModelMode: 'fixed', judgeProvider: 'deepseek-official', judgeModel: 'deepseek-reasoner' }
const FOLLOW = { judgeModelMode: 'follow', judgeProvider: '', judgeModel: '' }

test('跟随模式采用当前提供方和模型：已登录时用账号路由与同一 provider 的默认模型', async () => {
  const ctx = fakeCtx({
    providers: ['deepseek-account', 'deepseek-official'],
    selection: { provider: 'deepseek-account', model: 'deepseek-pro' },
    account: 'credential-stored',
  })
  assert.deepEqual(await resolveModel(ctx, FOLLOW), {
    provider: 'deepseek-account',
    model: 'deepseek-pro',
    source: 'follow',
    available: true,
    error: null,
    signedIn: true,
  })
})

test('跟随模式未登录时跟随 DSH 默认选择的提供方与模型', async () => {
  const ctx = fakeCtx({
    providers: ['deepseek-account', 'deepseek-official'],
    selection: { provider: 'deepseek-official', model: 'deepseek-reasoner' },
  })
  assert.deepEqual(await resolveModel(ctx, FOLLOW), {
    provider: 'deepseek-official',
    model: 'deepseek-reasoner',
    source: 'follow',
    available: true,
    error: null,
    signedIn: false,
  })
})

test('跟随模式没有默认选择时退回 deepseek-official / deepseek-flash，source 为 fallback', async () => {
  const ctx = fakeCtx({ providers: ['deepseek-account', 'deepseek-official'] })
  assert.deepEqual(await resolveModel(ctx, FOLLOW), {
    provider: 'deepseek-official',
    model: 'deepseek-flash',
    source: 'fallback',
    available: true,
    error: null,
    signedIn: false,
  })
})

test('跟随模式：已登录但账号路由未注册时仍用默认选择，source 记 follow', async () => {
  const ctx = fakeCtx({
    providers: ['deepseek-official'],
    selection: { provider: 'deepseek-official', model: 'deepseek-reasoner' },
    account: 'credential-stored',
  })
  const model = await resolveModel(ctx, FOLLOW)
  assert.equal(model.provider, 'deepseek-official')
  assert.equal(model.model, 'deepseek-reasoner')
  assert.equal(model.source, 'follow')
  assert.equal(model.available, true)
  assert.equal(model.signedIn, true)
})

test('跟随模式：默认选择的提供方未注册时退回 deepseek-official', async () => {
  const ctx = fakeCtx({
    providers: ['deepseek-official'],
    selection: { provider: 'deepseek-account', model: 'deepseek-pro' },
  })
  assert.deepEqual(await resolveModel(ctx, FOLLOW), {
    provider: 'deepseek-official',
    model: 'deepseek-flash',
    source: 'fallback',
    available: true,
    error: null,
    signedIn: false,
  })
})

test('跟随模式完全没有可用路由时不可用、source 为 none，且不抛错', async () => {
  const model = await resolveModel(fakeCtx({ providers: [] }), FOLLOW)
  assert.equal(model.source, 'none')
  assert.equal(model.available, false)
  assert.equal(model.provider, null)
  assert.equal(model.model, null)
  assert.equal(model.error.code, 'MODEL_UNAVAILABLE')
  assert.match(model.error.message, /没有可用的模型路由/)
})

test('缺 ctx.llm 时跟随模式返回不可用而不是抛错', async () => {
  const model = await resolveModel(fakeCtx({ withLlm: false }), FOLLOW)
  assert.equal(model.source, 'none')
  assert.equal(model.available, false)
  assert.equal(model.error.code, 'MODEL_UNAVAILABLE')
})

test('ctx 或配置缺失时也能返回可判断的空选择', async () => {
  const empty = {
    provider: null, model: null, source: 'none', available: false, signedIn: false,
    error: { code: 'MODEL_UNAVAILABLE', message: '当前 DSH 没有可用的模型路由（未注册 ctx.llm），请先在 DSH 登录或配置模型' },
  }
  assert.deepEqual(await resolveModel(undefined, undefined), empty)
  assert.deepEqual(await resolveModel(undefined, FOLLOW), empty)
})

test('账号状态读取抛错时按未登录处理，不中断选择', async () => {
  const ctx = fakeCtx({
    providers: ['deepseek-account', 'deepseek-official'],
    selection: { provider: 'deepseek-official', model: 'deepseek-reasoner' },
    getStateThrows: true,
  })
  const model = await resolveModel(ctx, FOLLOW)
  assert.equal(model.provider, 'deepseek-official')
  assert.equal(model.signedIn, false)
  assert.equal(model.available, true)
})

test('固定模式命中：采用配置的提供方与模型，不受登录态和默认选择影响', async () => {
  const ctx = fakeCtx({
    providers: ['deepseek-account', 'deepseek-official'],
    models: { 'deepseek-official': ['deepseek-flash', 'deepseek-reasoner'] },
    selection: { provider: 'deepseek-account', model: 'deepseek-pro' },
    account: 'credential-stored',
  })
  assert.deepEqual(await resolveModel(ctx, FIXED), {
    provider: 'deepseek-official',
    model: 'deepseek-reasoner',
    source: 'fixed',
    available: true,
    error: null,
    signedIn: true,
  })
})

test('固定模式提供方未注册：不可用，且不静默回退到别的路由', async () => {
  const ctx = fakeCtx({
    providers: ['deepseek-account', 'deepseek-official'],
    models: { 'deepseek-official': ['deepseek-flash'] },
    selection: { provider: 'deepseek-account', model: 'deepseek-pro' },
    account: 'credential-stored',
  })
  const model = await resolveModel(ctx, { ...FIXED, judgeProvider: 'deepseek-extra' })
  assert.equal(model.available, false)
  assert.equal(model.source, 'fixed')
  // 保留配置值供页面展示，绝不换成当前可用的账号路由。
  assert.equal(model.provider, 'deepseek-extra')
  assert.equal(model.model, 'deepseek-reasoner')
  assert.equal(model.error.code, 'MODEL_UNAVAILABLE')
  assert.match(model.error.message, /deepseek-extra/)
  assert.match(model.error.message, /deepseek-account/)
})

test('固定模式模型不在该提供方的目录里：不可用并指出模型 id', async () => {
  const ctx = fakeCtx({
    providers: ['deepseek-official'],
    models: { 'deepseek-official': ['deepseek-flash'] },
  })
  const model = await resolveModel(ctx, FIXED)
  assert.equal(model.available, false)
  assert.equal(model.source, 'fixed')
  assert.equal(model.error.code, 'MODEL_UNAVAILABLE')
  assert.match(model.error.message, /deepseek-reasoner/)
})

test('固定模式未填写完整配置时不可用，提示去「检索与判读」补全', async () => {
  const ctx = fakeCtx({ providers: ['deepseek-official'], models: { 'deepseek-official': ['deepseek-flash'] } })
  const model = await resolveModel(ctx, { judgeModelMode: 'fixed', judgeProvider: '  ', judgeModel: '' })
  assert.equal(model.available, false)
  assert.equal(model.source, 'fixed')
  assert.equal(model.provider, null)
  assert.equal(model.error.code, 'MODEL_UNAVAILABLE')
  assert.match(model.error.message, /检索与判读/)
})

test('固定模式缺 ctx.llm 时不可用而不是抛错', async () => {
  const model = await resolveModel(fakeCtx({ withLlm: false }), FIXED)
  assert.equal(model.available, false)
  assert.equal(model.source, 'fixed')
  assert.equal(model.error.code, 'MODEL_UNAVAILABLE')
})

test('固定模式读取模型目录抛错时不可用并保留原因', async () => {
  const ctx = fakeCtx({ providers: ['deepseek-official'], listModelsThrows: true })
  const model = await resolveModel(ctx, FIXED)
  assert.equal(model.available, false)
  assert.equal(model.error.code, 'MODEL_UNAVAILABLE')
  assert.match(model.error.message, /模型目录读取失败/)
})
