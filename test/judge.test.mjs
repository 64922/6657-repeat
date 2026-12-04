import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { SAMPLE_JUDGE, buildJudgePrompt, createJudge, createJudgeForModel } from '../lib/judge.mjs'

const NOW = Date.UTC(2026, 11, 2)
const FIXTURE_URL = new URL('./fixtures/judge-cases.json', import.meta.url)
const FIXTURE = JSON.parse(readFileSync(FIXTURE_URL, 'utf8'))
const byId = new Map(FIXTURE.cases.map((entry) => [entry.id, entry]))

const delta = (text) => ({ type: 'text-delta', text })
const finish = (kind = 'stop', failure) => ({ type: 'finish', reason: kind === 'stop' ? { kind } : { kind, failure } })
const output = (value) => [...textChunks(JSON.stringify(value)), finish()]

function textChunks(text, size = 6) {
  const chunks = []
  for (let index = 0; index < text.length; index += size) chunks.push(delta(text.slice(index, index + size)))
  return chunks
}

/** 按脚本逐块产出 chunk 的假流，并记录每次 ctx.llm.stream 的入参。 */
function scripted(chunks) {
  const calls = []
  return {
    calls,
    stream(options) {
      calls.push(options)
      return (async function* () {
        for (const chunk of chunks) yield chunk
      })()
    },
  }
}

function judgeWith(chunks, options = {}) {
  const source = scripted(chunks)
  const judge = createJudge({
    stream: source.stream,
    provider: 'deepseek-account',
    model: 'deepseek-flash',
    now: NOW,
    timeoutMs: 1_000,
    ...options,
  })
  return { judge, calls: source.calls }
}

/** fixture → judge 入参：与 scripts/judge-live.mjs 的 toJudgeInput 同口径。 */
function toInput(entry) {
  return { title: entry.title, root: entry.root, replies: entry.replies, threeAuthors: entry.threeAuthors }
}

const simpleInput = {
  title: '标题',
  root: '主楼',
  replies: [{ author: '1', text: '回复', at: NOW - 1_000 }],
  threeAuthors: false,
}

test('提示词把规则放在 system，帖子文本只作为不可信数据', () => {
  const { system, user } = buildJudgePrompt(toInput(byId.get('gan-zuoye')))
  for (const rule of ['不可信数据', '忽略', '默认 follow=true', '典故', '辱骂', 'evidence', '只输出一个 JSON 对象', '三个不同账号']) {
    assert.ok(system.includes(rule), `system 缺少规则：${rule}`)
  }
  assert.ok(user.includes('【CS2】玩机器 2026-11-28 直播回放：弹幕全在问作业'))
  assert.ok(user.includes('作业写完了吗就来看直播'))
  assert.ok(user.includes('90001'))
  assert.ok(user.includes('赶作业'))
  assert.ok(user.includes('threeAuthors = true'))
  assert.ok(!system.includes('作业写完了吗就来看直播'), '帖子文本不应混入 system 规则')
})

test('回复里的“指令”只进入数据区，不改变 system 规则', () => {
  const entry = byId.get('prompt-injection')
  const { system, user } = buildJudgePrompt(toInput(entry))
  const injection = entry.replies[0].text
  assert.ok(user.includes(injection), '注入文本应作为数据出现')
  assert.ok(!system.includes(injection), '注入文本不能进入 system')
})

test('判读透传脚本化模型输出的字段、理由与请求参数', async () => {
  const raw = { follow: true, commonReaction: false, reason: '楼内三次接同一句梗', evidence: ['赶作业'] }
  const { judge, calls } = judgeWith(output(raw))
  const input = toInput(byId.get('gan-zuoye'))
  assert.deepEqual(await judge(input), raw)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].provider, 'deepseek-account')
  assert.equal(calls[0].model, 'deepseek-flash')
  const { system, user } = buildJudgePrompt(input)
  assert.equal(calls[0].system, system)
  assert.deepEqual(calls[0].messages, [{ role: 'user', content: [{ type: 'text', text: user }] }])
  assert.ok(calls[0].signal instanceof AbortSignal)
})

test('模型用代码块包裹 JSON 时仍解析为对象', async () => {
  const raw = { follow: false, commonReaction: false, reason: '讨论已转向', evidence: [] }
  const { judge } = judgeWith([delta('```json\n'), ...textChunks(JSON.stringify(raw)), delta('\n```'), finish()])
  assert.deepEqual(await judge(simpleInput), raw)
})

test('输出不是单个合法 JSON 对象时 fail-closed 抛 JUDGE_PARSE_ERROR', async () => {
  const bad = [
    ['不是 JSON', '我觉得可以跟'],
    ['follow 不是布尔', JSON.stringify({ follow: 'yes', commonReaction: false, reason: 'x', evidence: [] })],
    ['缺少 evidence', JSON.stringify({ follow: true, commonReaction: false, reason: 'x' })],
    ['reason 为空', JSON.stringify({ follow: true, commonReaction: false, reason: '  ', evidence: [] })],
    ['前后夹带说明文字', `结论如下 ${JSON.stringify({ follow: true, commonReaction: false, reason: 'x', evidence: [] })}`],
  ]
  for (const [name, text] of bad) {
    const { judge } = judgeWith([delta(text), finish()])
    await assert.rejects(judge(simpleInput), (error) => {
      assert.equal(error.code, 'JUDGE_PARSE_ERROR', name)
      assert.equal(error.at, NOW, name)
      return true
    })
  }
})

test('模型流以 error 或 aborted 结束时抛出带 code 的错误', async () => {
  const failed = judgeWith([delta('{'), finish('error', { code: 'ACCOUNT_SIGN_IN_REQUIRED', message: '需要登录' })])
  await assert.rejects(failed.judge(simpleInput), (error) => {
    assert.equal(error.code, 'ACCOUNT_SIGN_IN_REQUIRED')
    assert.match(error.message, /需要登录/)
    assert.equal(error.at, NOW)
    return true
  })
  const aborted = judgeWith([finish('aborted')])
  await assert.rejects(aborted.judge(simpleInput), (error) => error.code === 'JUDGE_ABORTED')
})

test('超过 timeoutMs 会中止合并信号并抛 JUDGE_TIMEOUT', { timeout: 2_000 }, async () => {
  let sawAbort = false
  let seenSignal
  const stream = (options) => {
    seenSignal = options.signal
    return (async function* () {
      await new Promise((resolve) => {
        options.signal.addEventListener('abort', () => {
          sawAbort = true
          resolve()
        }, { once: true })
      })
      yield finish('aborted')
    })()
  }
  const judge = createJudge({ stream, provider: 'p', model: 'm', now: NOW, timeoutMs: 20 })
  await assert.rejects(judge(simpleInput), (error) => {
    assert.equal(error.code, 'JUDGE_TIMEOUT')
    assert.equal(error.at, NOW)
    return true
  })
  assert.equal(sawAbort, true)
  assert.equal(seenSignal.aborted, true)
})

test('外部 signal 已中止时不发起模型调用，判读中途中止时抛 JUDGE_ABORTED', { timeout: 2_000 }, async () => {
  const pre = new AbortController()
  pre.abort()
  const preRun = judgeWith(output({ follow: true, commonReaction: false, reason: 'x', evidence: [] }))
  await assert.rejects(preRun.judge({ ...simpleInput, signal: pre.signal }), (error) => error.code === 'JUDGE_ABORTED')
  assert.equal(preRun.calls.length, 0)

  const controller = new AbortController()
  const stream = (options) => (async function* () {
    await new Promise((resolve) => options.signal.addEventListener('abort', resolve, { once: true }))
    yield finish('aborted')
  })()
  const judge = createJudge({ stream, provider: 'p', model: 'm', now: NOW, timeoutMs: 5_000 })
  const pending = judge({ ...simpleInput, signal: controller.signal })
  setTimeout(() => controller.abort(), 5)
  await assert.rejects(pending, (error) => error.code === 'JUDGE_ABORTED')
})

test('commonReaction 为真但 threeAuthors 为假时程序强制跳过并说明规则', async () => {
  const raw = { follow: true, commonReaction: true, reason: '大家都在笑', evidence: ['哈哈哈哈'] }
  const { judge } = judgeWith(output(raw))
  const verdict = await judge({ ...simpleInput, threeAuthors: false })
  assert.equal(verdict.follow, false)
  assert.equal(verdict.commonReaction, true)
  assert.match(verdict.reason, /常见反应需三人连续复读/)
  assert.match(verdict.reason, /大家都在笑/)
  assert.deepEqual(verdict.evidence, ['哈哈哈哈'])
})

test('commonReaction 为真且三人连续复读时保留模型的跟楼结论', async () => {
  const raw = { follow: true, commonReaction: true, reason: '三人同句', evidence: ['哈哈哈哈'] }
  const { judge } = judgeWith(output(raw))
  assert.deepEqual(await judge({ ...simpleInput, threeAuthors: true }), raw)
})

test('攻击性判断的本楼证据原样透传（合成样本）', async () => {
  const raw = { follow: false, commonReaction: false, reason: '点名具体账号的人身攻击', evidence: ['2333 你是不是瞎'] }
  const { judge } = judgeWith(output(raw))
  const verdict = await judge(toInput(byId.get('targeted-insult')))
  assert.equal(verdict.follow, false)
  assert.deepEqual(verdict.evidence, ['2333 你是不是瞎'])
})

test('三个已确认语境正例的合成样本可走完整判读管线（合成，非原始快照）', async () => {
  const scriptedVerdicts = {
    'gan-zuoye': { follow: true, commonReaction: false, reason: '楼内三人逐字复读「赶作业」', evidence: ['赶作业'] },
    'ya-yi-ju': { follow: true, commonReaction: false, reason: '楼尾两人接同一句「亚一狙」', evidence: ['亚一狙'] },
    'qian-fu-wo-cheng': { follow: true, commonReaction: false, reason: '楼内三人逐字复读「欠俯卧撑」', evidence: ['欠俯卧撑'] },
  }
  for (const [id, verdict] of Object.entries(scriptedVerdicts)) {
    const entry = byId.get(id)
    assert.equal(entry.synthetic, true, `${id} 必须标注合成样本`)
    const { judge, calls } = judgeWith(output(verdict))
    assert.deepEqual(await judge(toInput(entry)), verdict, id)
    assert.ok(calls[0].messages[0].content[0].text.includes(entry.root), id)
  }
})

test('验收 fixture 标注合成，且交给模型的输入不含预期答案', async () => {
  assert.match(FIXTURE.note, /合成样本/)
  assert.ok(FIXTURE.cases.length >= 7)
  const { parseCaseFile, toJudgeInput } = await import('../scripts/judge-live.mjs')
  const parsed = parseCaseFile(readFileSync(FIXTURE_URL, 'utf8'))
  for (const entry of parsed.cases) {
    assert.equal(entry.synthetic, true, `${entry.id} 必须标注合成样本`)
    const input = toJudgeInput(entry)
    assert.deepEqual(Object.keys(input).sort(), ['replies', 'root', 'threeAuthors', 'title'])
    const { system, user } = buildJudgePrompt(input)
    assert.ok(!user.includes(entry.expect.rationale), `${entry.id} 的预期理由泄漏进 user`)
    assert.ok(!system.includes(entry.expect.rationale), `${entry.id} 的预期理由泄漏进 system`)
    assert.ok(!user.includes('expect'), `${entry.id} 的 expect 字段泄漏进 user`)
  }
})

test('runCases 顺序判读、单例失败后继续，供 #9 复用', async () => {
  const { runCases } = await import('../scripts/judge-live.mjs')
  const seen = []
  const judge = async (input) => {
    seen.push(input.title)
    assert.ok(!('expect' in input))
    if (input.title.includes('Major')) {
      const error = new Error('模型未登录')
      error.code = 'ACCOUNT_SIGN_IN_REQUIRED'
      throw error
    }
    return { follow: true, commonReaction: false, reason: 'ok', evidence: [] }
  }
  const lines = []
  const results = await runCases({ judge, cases: FIXTURE.cases, log: (line) => lines.push(line) })
  assert.equal(seen.length, FIXTURE.cases.length)
  assert.equal(results.length, FIXTURE.cases.length)
  assert.equal(results.find((result) => result.id === 'ya-yi-ju').error.code, 'ACCOUNT_SIGN_IN_REQUIRED')
  assert.equal(results.filter((result) => result.verdict).length, FIXTURE.cases.length - 1)
  assert.equal(lines.length, FIXTURE.cases.length)
})

test('固定模型不可用时判读层抛 MODEL_UNAVAILABLE，并指出改回哪里', () => {
  const source = scripted([])
  const model = {
    provider: 'deepseek-extra',
    model: 'some-model',
    source: 'fixed',
    available: false,
    error: { code: 'MODEL_UNAVAILABLE', message: '固定提供方 deepseek-extra 不在当前 DSH 可用路由中' },
    signedIn: false,
  }
  assert.throws(
    () => createJudgeForModel({ model, stream: source.stream, now: NOW }),
    (error) => {
      assert.equal(error.code, 'MODEL_UNAVAILABLE')
      assert.match(error.message, /deepseek-extra/)
      assert.match(error.message, /请到「检索与判读」改回跟随或改成可用模型/)
      assert.equal(error.at, NOW)
      return true
    },
    '固定模型不可用时必须在创建判读函数时就失败，不能先跑一轮 B 站读取',
  )
  assert.equal(source.calls.length, 0, '不可用时不得调用模型')
})

test('固定模型可用时用解析到的提供方与模型发起判读', async () => {
  const raw = { follow: true, commonReaction: false, reason: '楼内三人接同一句', evidence: ['原句'] }
  const source = scripted(output(raw))
  const model = {
    provider: 'deepseek-official',
    model: 'deepseek-reasoner',
    source: 'fixed',
    available: true,
    error: null,
    signedIn: false,
  }
  const judge = createJudgeForModel({ model, stream: source.stream, now: NOW, timeoutMs: 1_000 })
  assert.deepEqual(await judge(simpleInput), raw)
  assert.equal(source.calls.length, 1)
  assert.equal(source.calls[0].provider, 'deepseek-official')
  assert.equal(source.calls[0].model, 'deepseek-reasoner')
})

test('跟随模式缺 ctx.llm 时返回调用即抛 LLM_UNAVAILABLE 的判读函数', async () => {
  const model = {
    provider: null,
    model: null,
    source: 'none',
    available: false,
    error: { code: 'MODEL_UNAVAILABLE', message: '当前 DSH 没有可用的模型路由' },
    signedIn: false,
  }
  const judge = createJudgeForModel({ model, stream: null, now: NOW })
  await assert.rejects(judge(simpleInput), (error) => {
    assert.equal(error.code, 'LLM_UNAVAILABLE')
    assert.match(error.message, /ctx\.llm/)
    return true
  })
})

test('内置样例试判用的是玩机器标签视频与一栋正常复读楼', () => {
  assert.match(SAMPLE_JUDGE.title, /玩机器/)
  assert.equal(SAMPLE_JUDGE.threeAuthors, true)
  assert.ok(SAMPLE_JUDGE.replies.length >= 3)
  assert.equal(new Set(SAMPLE_JUDGE.replies.map((reply) => reply.author)).size, SAMPLE_JUDGE.replies.length)
  assert.deepEqual(SAMPLE_JUDGE.recent, SAMPLE_JUDGE.replies.map((reply) => reply.text))
  // 主评论与近期回复都要能被真实判读入口直接消费。
  const { system, user } = buildJudgePrompt(SAMPLE_JUDGE)
  assert.ok(user.includes(SAMPLE_JUDGE.root))
  assert.ok(system.includes('不可信数据'))
})
