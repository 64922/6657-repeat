// `/api/6657-repeat/*` 路由表。
//
// 为什么把处理器做成依赖注入的数组：connection.fetch.register 只认精确路径，
// 由 index.js 逐条注册；路由本身不碰 ctx，测试可以直接调 fetch(Request)。
//
// 约定（ARCH §5）：
//   - 业务错误一律 HTTP 200 + {ok:false,error}（前端 asJson 只看 res.ok）；
//   - 请求体非法 JSON 才是 400；
//   - 处理器抛错也折成 200 + {ok:false}，绝不冒泡（框架会把它变成 400，掩盖真实故障）；
//   - 未知路径 404，防止错误挂载时误处理别的请求。

const BASE_PATH = '/api/6657-repeat'

const json = (body, status = 200) => Response.json(body, { status })

const failure = (error) => json({ ok: false, error: String(error?.message ?? error ?? '未知错误') })

function pathOf(request) {
  try {
    return new URL(request.url, 'http://127.0.0.1').pathname
  } catch {
    return ''
  }
}

function notFound(request) {
  return json({ ok: false, error: `未知路径 ${pathOf(request) || '(无法解析)'}` }, 404)
}

function routeHandler(path, fetch) {
  return async (request) => {
    if (pathOf(request) !== path) return notFound(request)
    try {
      return await fetch(request)
    } catch (error) {
      return failure(error)
    }
  }
}

/** 所有返回都是 Response；index.js 原样交给 ctx.connection.fetch.register。 */
export function createRoutes({ getStatus, saveConfig, startRun, resume, login, getDiagnostics, judgeSample }) {
  const route = (path, methods, handler) => ({
    path,
    methods,
    requestBody: 'buffered',
    fetch: routeHandler(path, handler),
  })

  return [
    route(`${BASE_PATH}/status`, ['GET'], async () => {
      // getStatus 已包含 ok:true；原样序列化，避免这里再包一层造成字段漂移。
      return json(await getStatus())
    }),

    route(`${BASE_PATH}/config`, ['POST'], async (request) => {
      let body
      try {
        body = await request.json()
      } catch {
        return json({ ok: false, error: '请求体不是合法 JSON' }, 400)
      }
      const result = await saveConfig(body)
      if (result?.ok) {
        return json({ ok: true, config: result.config, revision: result.revision })
      }
      return json({ ok: false, error: result?.error ?? '保存失败' })
    }),

    route(`${BASE_PATH}/run`, ['POST'], async (request) => {
      // 空体 = 没给 mode，按默认只读处理；非空却解析失败是坏 JSON，按 ARCH §5 返回 400。
      let body = {}
      const raw = await request.text()
      if (raw.trim() !== '') {
        try {
          body = JSON.parse(raw)
        } catch {
          return json({ ok: false, error: '请求体不是合法 JSON' }, 400)
        }
      }
      const mode = body?.mode === 'auto' ? 'auto' : body?.mode === 'readonly' ? 'readonly' : 'readonly'
      const result = await startRun(mode)
      if (result?.started === true) {
        return json({ ok: true, started: true, mode: result.mode ?? mode })
      }
      const response = { ok: false, error: result?.error ?? '未能启动' }
      if (result?.running) response.running = result.running
      return json(response)
    }),

    route(`${BASE_PATH}/resume`, ['POST'], async () => {
      await resume()
      return json({ ok: true })
    }),

    route(`${BASE_PATH}/diagnostics`, ['GET'], async () => {
      // 报告由 host 生成，text 与 checks 都是脱敏后的展示字段；这里不再加工。
      const report = await getDiagnostics()
      return json({ ok: true, text: report?.text ?? '', checks: Array.isArray(report?.checks) ? report.checks : [] })
    }),

    route(`${BASE_PATH}/login/start`, ['POST'], async () => {
      const started = await login.start()
      return json({
        ok: true,
        key: started.key,
        svg: started.svg,
        url: started.url,
        expiresAt: started.expiresAt,
      })
    }),

    route(`${BASE_PATH}/login/poll`, ['GET'], async (request) => {
      let key = ''
      try {
        key = new URL(request.url, 'http://127.0.0.1').searchParams.get('key') ?? ''
      } catch {
        key = ''
      }
      if (!key) return json({ ok: false, error: '缺少二维码 key' }, 400)
      const result = await login.poll(key)
      return json({ ok: true, ...result })
    }),

    // 样例试判（#13）：请求体不参与，始终用内置样例——前端传任何楼内容都不能把它
    // 变成一次真实判读；组合与失败口径由 index.js 的装配层算好。
    route(`${BASE_PATH}/judge/sample`, ['POST'], async () => {
      return json(await judgeSample())
    }),
  ]
}
