// 模块行数上限（契约 §1、ADR 0004）。
//
// 文件长度是「职责是否被拆开」的可测代理：index.js 只做装配、lib/* 各管一件事、
// client.js 只渲染。超过上限通常意味着又有一个模块开始承担第二职责，这里提前拦下。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'

const root = new URL('../', import.meta.url)
const linesOf = (relative) => {
  const text = readFileSync(new URL(relative, root), 'utf8').replace(/\n+$/, '')
  return text === '' ? 0 : text.split('\n').length
}

test('单文件行数上限：index.js 与 lib/*.mjs ≤500，client.js ≤1600', () => {
  assert.ok(linesOf('index.js') <= 500, `index.js 为 ${linesOf('index.js')} 行，超过装配层上限 500`)

  const libFiles = readdirSync(new URL('lib/', root)).filter((file) => file.endsWith('.mjs'))
  assert.ok(libFiles.length > 0)
  for (const file of libFiles) {
    const count = linesOf(`lib/${file}`)
    assert.ok(count <= 500, `lib/${file} 为 ${count} 行，超过 500 行上限`)
  }

  assert.ok(linesOf('client.js') <= 1600, `client.js 为 ${linesOf('client.js')} 行，超过 1600 行上限`)
})
