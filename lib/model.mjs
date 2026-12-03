/**
 * 选择本轮判读使用的 provider/model。
 *
 * 为什么单独一个模块：设置页、轮次和真实验收必须共用同一套选择规则；
 * 「DSH 是否已登录 DeepSeek」与「provider 是否注册」的判断集中在这里，
 * 避免各处自行猜测路由。
 *
 * 返回形状始终一致：
 *   { provider: String|null, model: String|null, signedIn: Boolean,
 *     source: 'account' | 'default' | 'fallback' }
 * source 含义：
 *   - 'account'  DSH 已登录官方账号，使用 deepseek-account 路由；
 *   - 'default'  跟随用户默认模型选择的 provider；
 *   - 'fallback' 前两者不可用，退到 deepseek-official（或没有任何可用路由）。
 * provider 为 null 表示当前进程没有可调用的路由；调用方应跳过判读并说明原因
 * （fail-closed），不要伪造 provider 继续。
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

export async function resolveModel(ctx) {
  const llm = lookupService(ctx, 'llm')
  if (!llm || typeof llm.listProviders !== 'function') {
    return { provider: null, model: null, signedIn: false, source: 'fallback' }
  }

  const signedIn = await isDeepseekSignedIn(ctx)
  const registered = new Set(llm.listProviders().map((entry) => entry?.id))
  const pick = (id) => (id && registered.has(id) ? id : null)
  const selection = ctx.get?.('agentDefaultModel')?.currentSelection?.()
  const selectedProvider = pick(selection?.provider)

  // 已登录的官方账号路由最可靠（直接复用 DSH 凭证）；否则跟随用户默认选择；
  // 最后才退到 API key 路由 deepseek-official。
  let provider = null
  let source = 'fallback'
  if (signedIn && pick('deepseek-account')) {
    provider = 'deepseek-account'
    source = 'account'
  } else if (selectedProvider) {
    provider = selectedProvider
    source = 'default'
  } else if (pick('deepseek-official')) {
    provider = 'deepseek-official'
  }

  if (!provider) return { provider: null, model: null, signedIn, source: 'fallback' }

  // 只有默认选择指向同一个 provider 时，它的 model id 才一定属于该路由；
  // 否则用内置的 deepseek-flash。
  const model = selection?.provider === provider && selection.model ? selection.model : 'deepseek-flash'
  return { provider, model, signedIn, source }
}

/**
 * credential-stored 只表示本地已存凭证，不代表服务端已接受；真正的失败会在
 * 调用时以 ACCOUNT_SIGN_IN_REQUIRED 结束流，由 judge 抛错。这里只负责界面提示
 * 和路由优先级。
 */
async function isDeepseekSignedIn(ctx) {
  const account = ctx.get?.('deepseekAccount')
  if (!account || typeof account.getState !== 'function') return false
  try {
    const state = await account.getState()
    return state?.status === 'credential-stored'
  } catch {
    return false
  }
}
