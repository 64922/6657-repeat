#!/usr/bin/env node
/**
 * 真实模型判读样本工具（#9 手动验收用，不参与 node --test）。
 *
 * 为什么这里不直接调用模型：judge 依赖注入的 stream（即 ctx.llm.stream），
 * 而 ctx 只存在于 DSH 进程的插件上下文里；在插件进程外没有合法方式构造
 * ctx.llm。因此本脚本只做三件事：
 *   1. 从文件或 stdin 读样本并校验；
 *   2. 打印「在 DSH 会话内调用 judge」的说明和可复制的代码；
 *   3. 导出 #9 可复用的函数（toJudgeInput/runCases 等），不伪造可运行入口。
 */
import { readFileSync, realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const DEFAULT_FIXTURE = fileURLToPath(new URL('../test/fixtures/judge-cases.json', import.meta.url))

/** 解析并校验 fixture；返回 { note, cases }。 */
export function parseCaseFile(text) {
  let data
  try {
    data = JSON.parse(text)
  } catch (error) {
    throw new Error(`样本 JSON 无法解析：${error.message}`)
  }
  if (!data || !Array.isArray(data.cases) || data.cases.length === 0) throw new Error('样本文件缺少非空 cases 数组')
  for (const entry of data.cases) {
    if (typeof entry?.id !== 'string' || typeof entry.title !== 'string' || typeof entry.root !== 'string'
      || typeof entry.threeAuthors !== 'boolean' || !Array.isArray(entry.replies)) {
      throw new Error(`样本 ${entry?.id ?? '(无 id)'} 字段不完整`)
    }
    for (const reply of entry.replies) {
      if (typeof reply?.author !== 'string' || typeof reply.text !== 'string' || !Number.isFinite(reply.at)) {
        throw new Error(`样本 ${entry.id} 的回复字段不完整`)
      }
    }
  }
  return { note: typeof data.note === 'string' ? data.note : '', cases: data.cases }
}

/**
 * fixture → judge 入参。只保留判读需要的四个字段，expect/label/synthetic
 * 等验收元数据在结构上就不可能进入提示词。
 */
export function toJudgeInput(entry) {
  return {
    title: entry.title,
    root: entry.root,
    replies: entry.replies.map(({ author, text, at }) => ({ author, text, at })),
    threeAuthors: entry.threeAuthors,
  }
}

/** 一行人类可读结论；expect 仅用于人工对照。 */
export function formatVerdict(entry, verdict) {
  const expected = entry.expect?.follow
  const hit = typeof expected !== 'boolean' ? '无预期' : expected === verdict.follow ? '符合预期' : '与预期不符'
  const evidence = verdict.evidence.length ? `；证据：${verdict.evidence.join(' / ')}` : ''
  return `${entry.id}｜模型结论：${verdict.follow ? '跟' : '跳过'}（${hit}）｜常见反应：${verdict.commonReaction ? '是' : '否'}｜${verdict.reason}${evidence}`
}

/** 顺序判读；单例失败不中断，返回 [{ id, verdict } | { id, error }]。 */
export async function runCases({ judge, cases, log = () => {} }) {
  const results = []
  for (const entry of cases) {
    try {
      const verdict = await judge(toJudgeInput(entry))
      results.push({ id: entry.id, verdict })
      log(formatVerdict(entry, verdict))
    } catch (error) {
      results.push({ id: entry.id, error: { code: error?.code ?? 'UNKNOWN', message: error?.message ?? String(error) } })
      log(`${entry.id}｜判读失败：${error?.code ?? 'UNKNOWN'} ${error?.message ?? error}`)
    }
  }
  return results
}

function parseArgs(argv) {
  const options = {}
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--file') options.file = argv[++index]
    else if (arg === '--provider') options.provider = argv[++index]
    else if (arg === '--model') options.model = argv[++index]
    else if (arg === '--json') options.json = true
    else if (arg === '--help' || arg === '-h') options.help = true
    else throw new Error(`未知参数：${arg}`)
  }
  return options
}

function readStdin() {
  return new Promise((resolve, reject) => {
    let text = ''
    process.stdin.setEncoding('utf8')
    process.stdin.on('data', (chunk) => { text += chunk })
    process.stdin.on('end', () => resolve(text))
    process.stdin.on('error', reject)
  })
}

function usage() {
  return [
    '用法：node scripts/judge-live.mjs [--file <path|->] [--provider <id>] [--model <id>] [--json]',
    '',
    '  --file <path|->  样本 JSON 路径；"-" 表示从 stdin 读；默认 test/fixtures/judge-cases.json',
    '  --provider <id>  在 DSH 会话内创建 judge 时建议使用的 provider（本脚本不调用模型）',
    '  --model <id>     同上，model',
    '  --json           打印去掉 expect 的判读输入，便于管道处理',
  ].join('\n')
}

function report({ file, parsed, provider, model }) {
  // 路径要作为可复制的 JS 字符串字面量输出，JSON.stringify 会处理 Windows 反斜杠。
  const fileLiteral = JSON.stringify(file)
  const providerLiteral = JSON.stringify(provider)
  const modelLiteral = JSON.stringify(model)
  const lines = [
    '# 6657 跟楼 · 真实模型判读（#9 手动验收）',
    '',
    `样本：${file}`,
    `说明：${parsed.note || '（无）'}`,
    `用例：${parsed.cases.length} 条`,
    `路由：provider=${provider} model=${model}`,
    '',
    '## 为什么本脚本不在这里调用模型',
    'judge 需要 DSH 进程内的 ctx.llm.stream；ctx 只存在于插件上下文，',
    '插件进程外没有合法构造方式。本脚本不提供伪造入口，也不会声称跑过模型。',
    '',
    '## 在 DSH 会话内这样跑',
    '  import { readFileSync } from "node:fs"',
    '  import { createJudge } from "./lib/judge.mjs"',
    '  import { resolveModel } from "./lib/model.mjs"',
    '  import { parseCaseFile, runCases } from "./scripts/judge-live.mjs"',
    '',
    '  const selected = await resolveModel(ctx)          // 已登录 => deepseek-account',
    '  if (!selected.provider) throw new Error("没有可用的 DeepSeek 路由")',
    '  const judge = createJudge({',
    '    stream: ctx.llm.stream.bind(ctx.llm),',
    `    provider: ${providerLiteral}, model: ${modelLiteral},`,
    '    now: Date.now(),',
    '  })',
    `  const { cases } = parseCaseFile(readFileSync(${fileLiteral}, "utf8"))`,
    '  const results = await runCases({ judge, cases, log: console.log })',
    '',
    'toJudgeInput 只保留 title/root/replies/threeAuthors，expect 在结构上',
    '不会进入提示词。',
    '',
    '## 人工对照（不进入提示词，不要把本节贴进模型对话）',
  ]
  parsed.cases.forEach((entry) => {
    const expected = entry.expect ?? {}
    lines.push(`- ${entry.id}（${entry.synthetic ? '合成' : '真实'}样本）：预期${expected.follow ? '跟' : '跳过'}；${expected.rationale ?? '无说明'}`)
  })
  return lines.join('\n')
}

async function main() {
  let options
  try {
    options = parseArgs(process.argv.slice(2))
  } catch (error) {
    console.error(error.message)
    console.error(usage())
    process.exitCode = 1
    return
  }
  if (options.help) {
    console.log(usage())
    return
  }
  const file = options.file ?? DEFAULT_FIXTURE
  let text
  try {
    text = file === '-' ? await readStdin() : readFileSync(file, 'utf8')
  } catch (error) {
    console.error(`读取样本失败：${error.message}`)
    process.exitCode = 1
    return
  }
  let parsed
  try {
    parsed = parseCaseFile(text)
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
    return
  }
  if (options.json) {
    console.log(JSON.stringify(parsed.cases.map(toJudgeInput), null, 2))
    return
  }
  console.log(report({
    file,
    parsed,
    provider: options.provider ?? '（由 resolveModel 选择）',
    model: options.model ?? '（由 resolveModel 选择）',
  }))
}

function isDirectInvocation() {
  if (!process.argv[1]) return false
  try {
    // Windows 路径大小写不敏感，统一小写比较；import 时不应触发 CLI。
    return realpathSync(process.argv[1]).toLowerCase() === realpathSync(fileURLToPath(import.meta.url)).toLowerCase()
  } catch {
    return false
  }
}

if (isDirectInvocation()) await main()
