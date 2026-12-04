import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const packageJson = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

/** 假 React：只实现 client.js 外壳/组件声明会碰到的入口；不真正渲染组件。 */
const fakeReact = {
  createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
  useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
  useEffect: () => {},
  useRef: (initial) => ({ current: initial }),
  Fragment: 'Fragment',
}

function fakeDocument() {
  const styles = []
  const document = {
    createElement(tag) {
      return {
        tagName: tag,
        attrs: {},
        textContent: '',
        setAttribute(name, value) { this.attrs[name] = value },
        remove() { this.removed = true },
      }
    },
    head: { appendChild(element) { styles.push(element) } },
  }
  return { document, styles }
}

function fakeSlots() {
  const injected = []
  const registered = []
  const slots = {
    inject(name, callback) {
      injected.push(name)
      return callback()
    },
    register(spec, component) {
      registered.push({ spec, component })
      return () => {}
    },
  }
  return { slots, injected, registered }
}

function fakeCtx(slots) {
  const disposers = []
  const ctx = {
    slots,
    get: (name) => (name === 'slots' ? slots : undefined),
    effect: (callback, label) => {
      const cleanup = callback()
      disposers.push({ cleanup, label })
      return () => {}
    },
  }
  return { ctx, disposers }
}

test('client.js 自注册外壳：id 等于包名，factory 返回 settings.section 插件', async () => {
  const { document } = fakeDocument()
  globalThis.document = document
  let loaded = null
  globalThis.window = { __ModuleLoader__: { load(spec) { loaded = spec } } }

  await import(`../client.js?smoke=${Date.now()}`)

  assert.ok(loaded, 'client.js 必须调用 window.__ModuleLoader__.load')
  assert.equal(loaded.id, packageJson.name)
  const plugin = loaded.factory((name) => {
    if (name === 'react') return fakeReact
    throw new Error('client.js require 了没预料到的包：' + name)
  })
  assert.deepEqual(plugin.inject, ['slots'])
  assert.equal(typeof plugin.apply, 'function')
})

test('apply：注入样式并注册 settings.section 与跟楼记录探针（id/order/label 正确）', async () => {
  const { document, styles } = fakeDocument()
  globalThis.document = document
  let loaded = null
  globalThis.window = { __ModuleLoader__: { load(spec) { loaded = spec } } }
  await import(`../client.js?apply=${Date.now()}`)
  const plugin = loaded.factory(() => fakeReact)

  const { slots, injected, registered } = fakeSlots()
  const { ctx, disposers } = fakeCtx(slots)
  assert.doesNotThrow(() => plugin.apply(ctx))

  // 设置页 + 会话标签的两个槽位都要接：conversation.view 只有隐藏探针确认工作区后才注册。
  assert.deepEqual(injected, ['settings.section', 'conversation.view', 'conversation.input.left'])
  assert.equal(registered.length, 2)
  assert.deepEqual(registered[0].spec, {
    name: 'settings.section',
    id: '6657-repeat',
    order: 30,
    label: '自动跟楼',
  })
  assert.equal(typeof registered[0].component, 'function')
  assert.deepEqual(registered[1].spec, {
    name: 'conversation.input.left',
    id: '6657-repeat-scope',
    order: 5,
  })
  assert.equal(typeof registered[1].component, 'function')

  assert.equal(styles.length, 1)
  assert.equal(styles[0].attrs['data-plugin-css'], 'dsh-6657-repeat')
  assert.match(styles[0].textContent, /data-rp-page/)
  assert.match(styles[0].textContent, /data-rp-switch/)
  // 官方内容列风格：标题 16px/500，行 padding 16px + 0.5px 分隔线。
  assert.match(styles[0].textContent, /font-size:16px/)
  assert.match(styles[0].textContent, /padding:16px 0/)
  assert.match(styles[0].textContent, /0\.5px solid/)

  // 卸载时清理样式。
  assert.equal(disposers.length, 1)
  disposers[0].cleanup()
  assert.equal(styles[0].removed, true)
})

test('apply：slots 服务缺失时只注入样式、不抛错（插件仍能加载）', async () => {
  const { document, styles } = fakeDocument()
  globalThis.document = document
  let loaded = null
  globalThis.window = { __ModuleLoader__: { load(spec) { loaded = spec } } }
  await import(`../client.js?noslots=${Date.now()}`)
  const plugin = loaded.factory(() => fakeReact)

  const ctx = { get: () => undefined, effect: (callback) => { callback() } }
  assert.doesNotThrow(() => plugin.apply(ctx))
  assert.equal(styles.length, 1)
})

test('样式只用 --dsw-alias-* token 且每个 var() 都有 fallback，不引外部资源', async () => {
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  const css = /const CSS = `([\s\S]*?)`/.exec(source)
  assert.ok(css, '没有找到 CSS 模板字符串')
  const text = css[1]

  // 每个 var(--token) 都必须带 fallback，避免某个主题缺 token 时文字不可读。
  for (const match of text.matchAll(/var\((--[a-z0-9-]+)\)/gi)) {
    assert.fail(`var(${match[1]}) 缺少 fallback`)
  }
  for (const match of text.matchAll(/var\((--[a-z0-9-]+)/gi)) {
    assert.match(match[1], /^--dsw-alias-/, `非 DSH 主题 token：${match[1]}`)
  }
  assert.equal(/@import|url\(|https?:\/\//i.test(text), false, '样式不得引入外部 CSS/字体/图片')
})

test('client.js 控制在 1600 行内（ADR 0004 放宽单文件上限，配合每页一个渲染函数）', () => {
  const lines = readFileSync(new URL('../client.js', import.meta.url), 'utf8').split('\n').length
  assert.ok(lines <= 1600, `client.js 有 ${lines} 行，超过 1600 行上限`)
})

test('带控件的行不把描述列压窄：整行可换行且文字列有保底宽度（1.0.1 修复）', () => {
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  const css = /const CSS = `([\s\S]*?)`/.exec(source)
  assert.ok(css, '没有找到 CSS 模板字符串')
  const text = css[1]
  const row = /\[data-rp-row\]\{([^}]*)\}/.exec(text)
  assert.ok(row, '没有 data-rp-row 规则')
  // 0.2.0 的写法是 flex + min-width:0：右侧控件变宽后会把中文描述压成每行一个字。
  assert.match(row[1], /flex-wrap:wrap/, '行必须允许换行，空间不够时让控件落到下一行')
  const grow = /\[data-rp-grow\]\{([^}]*)\}/.exec(text)
  assert.ok(grow, '没有 data-rp-grow 规则')
  assert.doesNotMatch(grow[1], /min-width:0(;|$)/, '描述列不能再被压到 0 宽')
  assert.match(grow[1], /min-width:2\d\dpx/, '描述列要有 ≥200px 的保底宽度')
  // 输入框不能被 flex 压缩：数字框缩到几个像素就没法用了。
  const input = /\[data-rp-input\]\{([^}]*)\}/.exec(text)
  assert.ok(input, '没有 data-rp-input 规则')
  assert.match(input[1], /flex:none/, '输入框不参与 flex 压缩')
})

test('package.json 元数据：client 导出、dsh.client、qrcode 依赖与版本', () => {
  assert.equal(packageJson.version, '1.0.1')
  assert.equal(packageJson.exports['./client'], './client.js')
  assert.equal(packageJson.exports['./icon'], './icon.svg')
  assert.equal(packageJson.dsh.client.platform, 'web')
  assert.equal(packageJson.dsh.bundle.patch, './cordis.patch.yml')
  assert.match(packageJson.dependencies.qrcode, /^\^1\.5\./)
  for (const item of ['index.js', 'client.js', 'lib', 'locale', 'docs', 'icon.svg', 'cordis.patch.yml']) {
    assert.ok(packageJson.files.includes(item), `files 缺少 ${item}`)
  }
})
