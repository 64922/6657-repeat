// B 站「回复主评论」的发送层：把一轮选中的楼变成一次 POST，并把回执解释成三种状态。
//
// 为什么单独成模块：发送是唯一会改变线上世界状态的动作，必须和读取/判读分开，
// 便于测试注入假 client、便于 round 按回执写 pending/successes/attempted。
// 三条硬约束（ARCH §3.3/§3.5、工单 #6）：
//   1. 请求走 lib/net.mjs 的 requestJson：Cookie、WBI、超时与重试只有一份实现；
//   2. message 原样发送，不改写用字、标点与表情；
//   3. 任何返回值/错误都不包含 message、csrf、cookie，发送层不打印日志。
//
// 参数层级（依据本机 bilibili-api 源码 utils/network.py 的 _enc_dm / _enc_wbi /
// _prepare_request）：dm_* 与 web_location 属于 URL query params，会和 wts 一起参与
// WBI 签名；oid/message/root/csrf 等业务字段才在 form body。所以 dm_*/web_location
// 必须拼进 URL，sign:true 才会覆盖它们；放进 body 的话签名不包含这些参数，线上容易
// 被 -352/-403 拒绝。
//
// 风险（未核实项）：本机从未向线上 /x/v2/reply/add 发过真实请求，端点、参数与回执
// 结构来自 B 笔记 §5 和 bilibili-api 源码。启用自动跟楼前必须用专用账号做一次受控的
// 真实发送验收；若线上返回 -352/-403，先检查 WBI 是否覆盖了 query 里的 dm_*。
//
// 回执语义：
//   sent    — code 0 且拿到有效回复 ID；
//   unknown — 网络/超时/响应不可解析，或 code 0 但 rpid 缺失/非法：请求可能已到达
//             服务端，宁可占额度也不能重复发；
//   failed  — 收到明确的业务错误（业务码或 HTTP 4xx/5xx），可以释放名额。

import crypto from 'node:crypto'

export const REPLY_ADD_URL = 'https://api.bilibili.com/x/v2/reply/add'
const STATISTICS = JSON.stringify({ appId: 100, platform: 5 })
const GAIA_SOURCE = 'main_web'
// bilibili_api 在 send.dm=true 时固定带这个字串；它不含用户数据，直接按原样发送。
const DM_IMG_INTER = '{"ds":[],"wh":[0,0,0],"of":[0,0,0]}'
const WEB_LOCATION = '1550101'
// 明确是「请求可能已经发出、但结果没拿到」的错误码；这些必须按 unknown 处理。
const UNKNOWN_CODES = new Set(['TIMEOUT', 'NETWORK', 'INVALID_JSON'])

/** dm_img_str / dm_cover_img_str 是行为模拟用的随机短串，取两位字母数字。 */
function randomTwo() {
  const alphabet = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
  const bytes = crypto.randomBytes(2)
  return alphabet[bytes[0] % alphabet.length] + alphabet[bytes[1] % alphabet.length]
}

/** dm_* 与 web_location 是「params 层」参数：先拼进 URL query，再由 net 的 wbi 签名覆盖。 */
function replyAddUrl() {
  const params = new URLSearchParams({
    dm_img_list: '[]',
    dm_img_str: randomTwo(),
    dm_cover_img_str: randomTwo(),
    dm_img_inter: DM_IMG_INTER,
    web_location: WEB_LOCATION,
  })
  return `${REPLY_ADD_URL}?${params}`
}

const errorOf = (kind, code, message, at) => ({ kind, code, message: String(message ?? ''), at })

// 「有效回复 ID」只在这里定义，发送回执判定与测试断言都用它：
// 十进制正整数字符串（不含前导 0、不等于 '0'）或安全正整数。平台偶尔在 code 0 的
// 回执里漏掉 rpid 或给 0/负数占位，这时请求很可能已经落库，必须按 unknown 记待确认。
const REPLY_ID_PATTERN = /^[1-9]\d*$/

export function isValidReplyId(value) {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0
  if (typeof value === 'string') return REPLY_ID_PATTERN.test(value)
  return false
}

/**
 * @param {object} options
 * @param {{ requestJson: Function }} options.client  lib/net.mjs 的客户端
 * @param {() => string|Promise<string>} options.getCsrf  返回 bili_jct；无凭证时为空串
 * @param {() => number} [options.now]  固定时钟（测试用）；也接受数字
 */
export function createSend({ client, getCsrf, now = Date.now } = {}) {
  const stamp = () => Number(typeof now === 'function' ? now() : now)

  return async function send({ video, root, text, signal } = {}) {
    const at = stamp()
    let csrf = ''
    try {
      csrf = String((await getCsrf?.()) ?? '')
    } catch {
      // 凭证服务异常等同于没有 csrf：不发请求，避免发出必然被 -111 拒绝的回复。
      csrf = ''
    }
    if (!csrf) {
      return {
        status: 'failed',
        error: errorOf('auth', 'NO_CSRF', '缺少 csrf（未登录或凭证无效）', at),
      }
    }

    const body = new URLSearchParams({
      oid: String(video?.aid ?? ''),
      type: '1',
      root: String(root?.id ?? ''),
      // 直接回复主评论：root 与 parent 都是主楼 rpid（B 笔记 §5.1）。
      parent: String(root?.id ?? ''),
      message: String(text ?? ''),
      plat: '1',
      csrf,
      // bilibili_api 同时发 csrf 与 csrf_token；B 站只要求前者，多带一个保持与参考实现一致。
      csrf_token: csrf,
      statistics: STATISTICS,
      gaia_source: GAIA_SOURCE,
    })

    let response
    try {
      // dm_*/web_location 放在 URL query（参与 WBI 签名），业务字段放在 form body；
      // sign:true 让 net 补 wts/w_rid，并在 -403 时刷新 WBI 后重试一次；
      // 外部取消会从 net 以 AbortError 抛出，交回 round 结束本轮。
      response = await client.requestJson(replyAddUrl(), {
        method: 'POST', body, sign: true, signal,
      })
    } catch (error) {
      if (error?.name === 'AbortError') throw error
      // requestJson 正常不会抛错；一旦抛了，无法确认请求是否到达服务端。
      return {
        status: 'unknown',
        at: stamp(),
        error: errorOf('unknown', 'REQUEST_THREW', error?.message ?? String(error), stamp()),
      }
    }

    if (response?.ok) {
      const data = response.data
      // rpid 与 rpid_str 只差在有账号返回数字、有账号返回字符串；两个都无效时按 unknown，
      // 不能把「code 0」本身当成功，否则会释放名额并让该楼在下一轮被重复发送。
      const replyId = data?.rpid ?? data?.rpid_str
      if (!isValidReplyId(replyId)) {
        return {
          status: 'unknown',
          at: stamp(),
          error: errorOf('unknown', 'INVALID_RPID', '平台返回成功但缺少有效回复 ID', stamp()),
        }
      }
      return {
        status: 'sent',
        rpid: String(replyId),
        at: stamp(),
      }
    }

    const error = response?.error ?? errorOf('unknown', 'SEND_ERROR', '发送失败但未返回错误', stamp())
    // 网络/超时/响应不可解析：请求可能已到达服务端，按待确认处理，绝不重复发送。
    if (error?.kind === 'unknown' && UNKNOWN_CODES.has(String(error?.code))) {
      return { status: 'unknown', at: stamp(), error }
    }
    // 其余都是服务端给出的明确业务错误（含 HTTP 4xx/5xx）：本轮不成功、可释放名额。
    return { status: 'failed', error }
  }
}
