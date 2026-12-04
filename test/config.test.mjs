import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  DEFAULTS,
  modelSelectionError,
  normalizeSettings,
  numberSettingOf,
  ruleLines,
  validatePatch,
} from '../lib/config.mjs'
import { pluginHome } from '../lib/home.mjs'

/** schemastery 的 volatile 字段是引用：配置读值必须同时兼容 .get() 和普通值。 */
const ref = (value) => ({ get: () => value })

test('默认值与 ARCH §2、公开版契约 §2 一致', () => {
  assert.deepEqual(DEFAULTS, {
    autoEnabled: false,
    intervalHours: 6,
    dailyLimit: 3,
    lookbackHours: 72,
    dshHome: '',
    roundLimit: 1,
    rootsTarget: 20,
    judgeModelMode: 'follow',
    judgeProvider: '',
    judgeModel: '',
    recordsWorkspace: '',
  })
  assert.deepEqual(normalizeSettings(undefined), DEFAULTS)
  assert.deepEqual(normalizeSettings({}), DEFAULTS)
})

test('normalizeSettings 解引用并保留合法值', () => {
  const config = normalizeSettings({
    autoEnabled: ref(true),
    intervalHours: ref(12),
    dailyLimit: 5,
    lookbackHours: ref(48),
    dshHome: ref('/srv/dsh-home'),
  })
  assert.deepEqual(config, {
    autoEnabled: true,
    intervalHours: 12,
    dailyLimit: 5,
    lookbackHours: 48,
    dshHome: '/srv/dsh-home',
    roundLimit: 1,
    rootsTarget: 20,
    judgeModelMode: 'follow',
    judgeProvider: '',
    judgeModel: '',
    recordsWorkspace: '',
  })
})

test('normalizeSettings 丢弃非法值，回落到默认（含非正整数、相对目录、错误类型）', () => {
  const config = normalizeSettings({
    autoEnabled: 'true',
    intervalHours: 0,
    dailyLimit: 1.5,
    lookbackHours: '72',
    dshHome: 'relative/path',
  })
  assert.deepEqual(config, DEFAULTS)
  // NaN / 负数 / 空字符串目录同样是非法值。
  assert.deepEqual(
    normalizeSettings({
      intervalHours: Number.NaN,
      dailyLimit: -3,
      lookbackHours: 1e20,
      dshHome: 42,
    }),
    DEFAULTS,
  )
})

test('normalizeSettings 读取抛错的引用按缺省处理，不让配置读取炸掉装配', () => {
  const throwing = { get: () => { throw new Error('bad ref') } }
  assert.deepEqual(normalizeSettings({ intervalHours: throwing, dshHome: throwing }), DEFAULTS)
})

test('numberSettingOf 统一数字配置读法：解引用，坏值回退 DEFAULTS', () => {
  assert.equal(numberSettingOf(ref(12), DEFAULTS.intervalHours), 12)
  assert.equal(numberSettingOf(48, DEFAULTS.lookbackHours), 48)
  assert.equal(numberSettingOf(undefined, DEFAULTS.dailyLimit), DEFAULTS.dailyLimit)
  assert.equal(numberSettingOf('坏值', DEFAULTS.rootsTarget), DEFAULTS.rootsTarget)
  // 引用读取抛错时同样回退，不能因一层坏引用让轮次复核失败。
  assert.equal(numberSettingOf({ get: () => { throw new Error('bad ref') } }, DEFAULTS.rootsTarget), DEFAULTS.rootsTarget)
})

test('validatePatch 接受正整数、布尔与绝对目录', () => {
  assert.deepEqual(validatePatch({ intervalHours: 12 }), { ok: true, patch: { intervalHours: 12 } })
  assert.deepEqual(validatePatch({ autoEnabled: true }), { ok: true, patch: { autoEnabled: true } })
  assert.deepEqual(
    validatePatch({ intervalHours: 1, dailyLimit: 7, lookbackHours: 200, dshHome: 'C:\\dsh-home' }),
    {
      ok: true,
      patch: { intervalHours: 1, dailyLimit: 7, lookbackHours: 200, dshHome: 'C:\\dsh-home' },
    },
  )
  // 空字符串表示改回自动检测。
  assert.deepEqual(validatePatch({ dshHome: '' }), { ok: true, patch: { dshHome: '' } })
})

test('validatePatch 拒绝非法数字与类型，并给出字段级错误', () => {
  for (const value of [0, -1, 1.5, '6', null, true, Number.MAX_SAFE_INTEGER + 1]) {
    const result = validatePatch({ intervalHours: value })
    assert.equal(result.ok, false, `intervalHours=${String(value)} 应被拒绝`)
    assert.match(result.error, /intervalHours/)
  }
  for (const key of ['dailyLimit', 'lookbackHours']) {
    assert.equal(validatePatch({ [key]: 0 }).ok, false)
  }
  assert.equal(validatePatch({ autoEnabled: 'yes' }).ok, false)
  assert.match(validatePatch({ autoEnabled: 'yes' }).error, /autoEnabled/)
})

test('validatePatch 只接受空或绝对 dshHome，未知字段被忽略', () => {
  assert.equal(validatePatch({ dshHome: 'relative/path' }).ok, false)
  assert.equal(validatePatch({ dshHome: 42 }).ok, false)
  assert.match(validatePatch({ dshHome: 'relative/path' }).error, /绝对/)
  assert.deepEqual(
    validatePatch({ intervalHours: 4, unknown: 'ignored' }),
    { ok: true, patch: { intervalHours: 4 } },
  )
  assert.deepEqual(validatePatch({}), { ok: true, patch: {} })
})

test('validatePatch 拒绝非对象请求体', () => {
  for (const value of [null, [], 'x', 3]) {
    const result = validatePatch(value)
    assert.equal(result.ok, false)
    assert.equal(typeof result.error, 'string')
  }
})

test('ruleLines 生成包含间隔、额度、回看、复读与专用账号规则的短句', () => {
  const lines = ruleLines({ intervalHours: 8, dailyLimit: 2, lookbackHours: 36, autoEnabled: true })
  assert.ok(Array.isArray(lines))
  assert.ok(lines.length >= 4)
  for (const line of lines) {
    assert.equal(typeof line, 'string')
    assert.ok(line.trim().length > 0)
  }
  const text = lines.join('\n')
  assert.match(text, /8 小时/)
  assert.match(text, /最多成功跟 2 栋/)
  assert.match(text, /36 小时/)
  assert.match(text, /复读/)
  assert.match(text, /常见反应/)
  assert.match(text, /专用账号/)
  assert.match(text, /已参与/)
  // 首次开启不再立即检查：只说明按间隔检查，计划时间在运行页可见。
  assert.match(lines[0], /开启后按间隔检查/)
  assert.match(lines[0], /下一个计划时间显示在运行页/)
  assert.equal(text.includes('首次开启会立即检查'), false)
})

test('ruleLines 对缺省配置也能生成规则', () => {
  const text = ruleLines({}).join('\n')
  assert.match(text, /6 小时/)
  assert.match(text, /3 栋/)
  assert.match(text, /72 小时/)
  assert.equal(text.includes('首次开启会立即检查'), false)
})

test('normalizeSettings 只接受契约范围内的公开版字段，越界回到默认', () => {
  const accepted = normalizeSettings({
    roundLimit: 3,
    rootsTarget: 40,
    judgeModelMode: 'fixed',
    judgeProvider: ' deepseek-account ',
    judgeModel: 'deepseek-flash',
    recordsWorkspace: 'D:\\6657-repeat',
  })
  assert.equal(accepted.roundLimit, 3)
  assert.equal(accepted.rootsTarget, 40)
  assert.equal(accepted.judgeModelMode, 'fixed')
  // 模型名去首尾空白：手填 YAML 常带空格，逐字比较会让「固定模型可用」判断失效。
  assert.equal(accepted.judgeProvider, 'deepseek-account')
  assert.equal(accepted.judgeModel, 'deepseek-flash')
  assert.equal(accepted.recordsWorkspace, 'D:\\6657-repeat')

  const rejected = normalizeSettings({
    roundLimit: 0,
    rootsTarget: 30,
    judgeModelMode: 'auto',
    judgeProvider: 42,
    judgeModel: ['x'],
    recordsWorkspace: 'relative/path',
  })
  assert.equal(rejected.roundLimit, DEFAULTS.roundLimit)
  assert.equal(rejected.rootsTarget, DEFAULTS.rootsTarget)
  assert.equal(rejected.judgeModelMode, DEFAULTS.judgeModelMode)
  assert.equal(rejected.judgeProvider, '')
  assert.equal(rejected.judgeModel, '')
  assert.equal(rejected.recordsWorkspace, '')
})

test('validatePatch 校验公开版字段范围并归一模型名', () => {
  assert.deepEqual(validatePatch({ roundLimit: 2 }), { ok: true, patch: { roundLimit: 2 } })
  assert.deepEqual(validatePatch({ rootsTarget: 40 }), { ok: true, patch: { rootsTarget: 40 } })
  assert.deepEqual(
    validatePatch({ judgeModelMode: 'fixed', judgeProvider: ' deepseek-account ', judgeModel: 'deepseek-flash' }),
    { ok: true, patch: { judgeModelMode: 'fixed', judgeProvider: 'deepseek-account', judgeModel: 'deepseek-flash' } },
  )
  assert.deepEqual(validatePatch({ recordsWorkspace: 'D:\\6657-repeat' }), { ok: true, patch: { recordsWorkspace: 'D:\\6657-repeat' } })

  for (const value of [0, 4, '2', null, true]) {
    const result = validatePatch({ roundLimit: value })
    assert.equal(result.ok, false, `roundLimit=${String(value)} 应被拒绝`)
    assert.match(result.error, /roundLimit/)
  }
  for (const value of [0, 15, 30, '20']) {
    const result = validatePatch({ rootsTarget: value })
    assert.equal(result.ok, false, `rootsTarget=${String(value)} 应被拒绝`)
    assert.match(result.error, /rootsTarget/)
  }
  assert.match(validatePatch({ judgeModelMode: 'auto' }).error, /judgeModelMode/)
  assert.match(validatePatch({ judgeProvider: 42 }).error, /judgeProvider/)
  assert.match(validatePatch({ recordsWorkspace: 'relative/path' }).error, /recordsWorkspace/)
  assert.match(validatePatch({ judgeModel: 'x'.repeat(201) }).error, /judgeModel/)
})

test('modelSelectionError：固定模型必须同时填写提供方与模型', () => {
  assert.equal(modelSelectionError({ judgeModelMode: 'follow' }), null)
  assert.equal(modelSelectionError({ judgeModelMode: 'fixed', judgeProvider: 'p', judgeModel: 'm' }), null)
  assert.match(modelSelectionError({ judgeModelMode: 'fixed', judgeProvider: 'p', judgeModel: '  ' }), /固定模型/)
  assert.match(modelSelectionError({ judgeModelMode: 'fixed' }), /固定模型/)
})

test('ruleLines 用每轮跟楼上限生成额度短句', () => {
  const text = ruleLines({ dailyLimit: 5, roundLimit: 3 }).join('\n')
  assert.match(text, /最多成功跟 5 栋/)
  assert.match(text, /每轮最多 3 栋/)
  assert.equal(text.includes('每轮最多 1 栋'), false)
})

test('pluginHome：配置覆盖优先，目录落在 <dshHome>/6657-repeat 并自动创建', () => {
  const root = mkdtempSync(join(tmpdir(), 'repeat-home-'))
  try {
    const home = pluginHome({ get: () => undefined }, () => ({ dshHome: root }))
    assert.deepEqual(home, { base: resolve(root), dir: join(resolve(root), '6657-repeat'), source: 'override' })
    assert.ok(existsSync(home.dir))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('pluginHome：未覆盖时用 ctx.dshHomePath（函数、无参）自动检测', () => {
  const root = mkdtempSync(join(tmpdir(), 'repeat-home-'))
  try {
    const ctx = { get: (name) => (name === 'dshHomePath' ? () => root : undefined) }
    const home = pluginHome(ctx, () => ({ dshHome: '' }))
    assert.equal(home.base, resolve(root))
    assert.equal(home.dir, join(resolve(root), '6657-repeat'))
    assert.equal(home.source, 'auto')
    assert.ok(existsSync(home.dir))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('pluginHome：没有 dshHomePath 时回退 $DSH_HOME，再回退 ~/.dsh', () => {
  const root = mkdtempSync(join(tmpdir(), 'repeat-home-'))
  const realEnv = { DSH_HOME: process.env.DSH_HOME, USERPROFILE: process.env.USERPROFILE, HOME: process.env.HOME }
  try {
    process.env.DSH_HOME = root
    assert.deepEqual(
      pluginHome({ get: () => undefined }, () => ({ dshHome: '' })),
      { base: resolve(root), dir: join(resolve(root), '6657-repeat'), source: 'auto' },
    )
    // 测试不能写真实 home：把 homedir() 也临时指到 mkdtemp。
    delete process.env.DSH_HOME
    process.env.USERPROFILE = root
    process.env.HOME = root
    assert.deepEqual(
      pluginHome({ get: () => undefined }, () => ({ dshHome: '' })),
      { base: resolve(root, '.dsh'), dir: join(resolve(root, '.dsh'), '6657-repeat'), source: 'auto' },
    )
  } finally {
    for (const [key, value] of Object.entries(realEnv)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(root, { recursive: true, force: true })
  }
})

test('pluginHome：dshHomePath 抛错或返回空值时仍回退到环境变量', () => {
  const root = mkdtempSync(join(tmpdir(), 'repeat-home-'))
  const realEnv = process.env.DSH_HOME
  try {
    process.env.DSH_HOME = root
    assert.equal(
      pluginHome({ get: () => () => { throw new Error('not ready') } }, () => ({ dshHome: '' })).base,
      resolve(root),
    )
    assert.equal(
      pluginHome({ get: () => () => '' }, () => ({ dshHome: '' })).base,
      resolve(root),
    )
  } finally {
    if (realEnv === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = realEnv
    rmSync(root, { recursive: true, force: true })
  }
})
