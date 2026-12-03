// 家目录解析与持久化原语。
//
// 为什么单独成模块：状态文件与凭证回退文件都要落在 `$DSH_HOME/6657-repeat/`，
// 而 `ctx.get('dshHomePath')` 在不同宿主版本里可能是函数、字符串或不存在；
// 配置又允许手填覆盖。路径规则集中在这里，engine/login/status 只消费结果。
//
// 写盘必须是「临时文件 + rename」：进程在写一半被杀时，非原子写会留下截断 JSON，
// 读取侧会静默回落到空状态，等于额度与去重记录无声丢失。

import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'

export const PLUGIN_DIR_NAME = '6657-repeat'

/** 读 JSON；文件不存在、损坏或没有权限都返回 fallback，由调用方 normalize。 */
export function readJson(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

/** 同目录临时文件 + rename，NTFS/POSIX 下都是原子替换。 */
export function writeJsonAtomic(file, value) {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  renameSync(tmp, file)
  return file
}

/** 只用于错误诊断的追加日志；日志失败绝不能影响主流程。 */
export function appendLog(file, line) {
  try {
    mkdirSync(dirname(file), { recursive: true })
    appendFileSync(file, `${line}\n`, 'utf8')
  } catch {
    // 日志是诊断附属品，写不进去就算了。
  }
}

/**
 * 解析插件家目录。
 * 顺序：配置里的绝对路径覆盖 → ctx.dshHomePath()（权威自动检测）→ $DSH_HOME → ~/.dsh。
 * `ctx.dshHomePath` 是函数（B 笔记记录过把它当字符串会拼出函数源码的事故），
 * 这里兼容字符串形态，但只在函数不可用时才用。
 */
export function pluginHome(ctx, getConfig = () => ({})) {
  let base = ''
  let source = 'auto'

  let override = ''
  try {
    override = String(getConfig?.()?.dshHome ?? '')
  } catch {
    // 读取配置失败时继续自动检测。
  }
  if (override && isAbsolute(override)) {
    base = override
    source = 'override'
  }

  if (!base) {
    try {
      const auto = ctx?.get?.('dshHomePath')
      const value = typeof auto === 'function' ? auto() : auto
      if (typeof value === 'string' && value.trim()) base = value
    } catch {
      // 宿主尚未 provide 时回退环境变量。
    }
  }

  if (!base) base = process.env.DSH_HOME || join(homedir(), '.dsh')
  base = resolve(base)
  const dir = join(base, PLUGIN_DIR_NAME)
  mkdirSync(dir, { recursive: true })
  return { base, dir, source }
}
