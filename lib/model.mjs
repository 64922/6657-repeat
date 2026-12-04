/**
 * 选择本轮判读使用的 provider/model。
 *
 * 为什么单独一个模块：设置页、轮次和真实验收必须共用同一套选择规则；
 * 「DSH 是否已登录 DeepSeek」与「provider 是否注册」的判断集中在这里，
 * 避免各处自行猜测路由。
 *
 * 返回形状始终一致（#13 冻结）：
 *   { provider: String|null, model: String|null,
 *     source: 'follow' | 'fixed' | 'fallback' | 'none',
 *     available: Boolean, error: { code: 'MODEL_UNAVAILABLE', message } | null,
 *     signedIn: Boolean }
 * source 含义：
 *   - 'follow'   跟随 DSH 当前提供方/模型（已登录的账号路由或用户默认选择）；
 *   - 'fixed'    用户在设置里固定的提供方/模型；
 *   - 'fallback' 跟随模式下退到 deepseek-official（API key 路由）；
 *   - 'none'     跟随模式下面没有任何可用路由。
 * available 为 false 时调用方必须 fail-closed：不得判读、不得发送，也不得换成
 * 别的模型顶上（固定模式尤其如此）。
 *
 * 约束：只消费 ctx.* 普通对象。运行时不能 import 任何 @deepseek-ai/* 包
 * （它们不在插件自己的 node_modules 里）。
 */

// cordis 里直接读 `ctx.llm` 会因未声明 inject 抛错；可选服务统一走 ctx.get()，
// 只有测试注入的普通对象才允许读属性。
function lookupService(ctx, name) {
  try {
    return ctx?.get?.(name) ?? ctx?.[name]
  } catch {
    return undefined
  }
}

export async function resolveModel(ctx, config) {
  const settings = config && typeof config === 'object' ? config : {}
  const llm = lookupService(ctx, 'llm')
  const signedIn = await isDeepseekSignedIn(ctx)
  // 固定模式是用户明确指定的路由：解析不到就报不可用，不参与下面的跟随选择。
  if (settings.judgeModelMode === 'fixed') {
    return resolveFixed({
      llm,
      signedIn,
      provider: text(settings.judgeProvider),
      model: text(settings.judgeModel),
    })
  }
  return resolveFollow({ ctx, llm, signedIn })
}

function text(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function unavailable({ provider = null, model = null, source, signedIn, message }) {
  return {
    provider,
    model,
    source,
    available: false,
    error: { code: 'MODEL_UNAVAILABLE', message },
    signedIn,
  }
}

/**
 * 跟随 DSH 当前的提供方/模型（公开版之前的行为，保持不变）。
 * 已登录的官方账号路由最可靠（直接复用 DSH 凭证）；否则跟随用户默认选择；
 * 最后才退到 API key 路由 deepseek-official。
 */
function resolveFollow({ ctx, llm, signedIn }) {
  if (!llm || typeof llm.listProviders !== 'function') {
    return unavailable({
      source: 'none',
      signedIn,
      message: '当前 DSH 没有可用的模型路由（未注册 ctx.llm），请先在 DSH 登录或配置模型',
    })
  }

  const registered = new Set(llm.listProviders().map((entry) => entry?.id))
  const pick = (id) => (id && registered.has(id) ? id : null)
  const selection = ctx.get?.('agentDefaultModel')?.currentSelection?.()
  const selectedProvider = pick(selection?.provider)

  let provider = null
  let source = 'follow'
  if (signedIn && pick('deepseek-account')) {
    provider = 'deepseek-account'
  } else if (selectedProvider) {
    provider = selectedProvider
  } else if (pick('deepseek-official')) {
    provider = 'deepseek-official'
    source = 'fallback'
  }

  if (!provider) {
    return unavailable({
      source: 'none',
      signedIn,
      message: '当前 DSH 没有可用的模型路由，请先在 DSH 登录或配置模型',
    })
  }

  // 只有默认选择指向同一个 provider 时，它的 model id 才一定属于该路由；
  // 否则用内置的 deepseek-flash。
  const model = selection?.provider === provider && selection.model ? selection.model : 'deepseek-flash'
  return { provider, model, source, available: true, error: null, signedIn }
}

/**
 * 固定模式：提供方与模型都必须能在 ctx.llm 可见路由里解析到。
 * 先查 provider 注册表，再查该 provider 的模型目录（A 笔记 §4.2）：目录里没有的 id
 * 在真实调用时必然失败，还不如在这里就判定不可用。
 */
async function resolveFixed({ llm, signedIn, provider, model }) {
  const base = { provider: provider || null, model: model || null, source: 'fixed', signedIn }
  const failed = (message) => unavailable({ ...base, message })
  if (!provider || !model) {
    return failed('固定模型没有填写完整的提供方和模型，请到「检索与判读」补全')
  }
  if (!llm || typeof llm.listProviders !== 'function') {
    return failed(`DSH 没有可用的模型服务，无法解析固定模型 ${provider} / ${model}`)
  }

  let registered
  try {
    registered = llm.listProviders().map((entry) => entry?.id).filter(Boolean)
  } catch (error) {
    return failed(`读取 DSH 模型路由失败：${error?.message ?? error}`)
  }
  if (!registered.includes(provider)) {
    const known = registered.length > 0 ? registered.join('、') : '无'
    return failed(`固定提供方 ${provider} 不在当前 DSH 可用路由中（可用：${known}）`)
  }

  // 目录查询服务缺失时无法确认模型归属，按不可用处理；宁可暂停也不拿错模型顶上。
  if (typeof llm.listModels !== 'function') {
    return failed(`当前 DSH 无法查询 ${provider} 的模型目录，不能确认固定模型 ${model}`)
  }
  let models
  try {
    models = await llm.listModels(provider)
  } catch (error) {
    return failed(`读取 ${provider} 的模型目录失败：${error?.message ?? error}`)
  }
  const ids = (Array.isArray(models) ? models : []).map((entry) => entry?.id).filter(Boolean)
  if (!ids.includes(model)) {
    return failed(`固定模型 ${model} 不在 ${provider} 的可用模型里`)
  }
  return { ...base, available: true, error: null }
}

/**
 * credential-stored 只表示本地已存凭证，不代表服务端已接受；真正的失败会在
 * 调用时以 ACCOUNT_SIGN_IN_REQUIRED 结束流，由 judge 抛错。这里只负责界面提示
 * 和路由优先级。
 */
async function isDeepseekSignedIn(ctx) {
  const account = ctx?.get?.('deepseekAccount')
  if (!account || typeof account.getState !== 'function') return false
  try {
    const state = await account.getState()
    return state?.status === 'credential-stored'
  } catch {
    return false
  }
}
