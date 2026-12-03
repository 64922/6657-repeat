// DSH 设置页「自动跟楼」——自注册客户端脚本。
//
// 为什么是单文件经典脚本：DSH 用 <script src> 加载 client.js，通过
// window.__ModuleLoader__.load 注册；没有打包器、没有 JSX/ESM。React 从模块表
// require 进来。页面只读 /api/6657-repeat/status，写只走 /config 与几个动作接口；
// 所有业务结果由 host 算好，前端不重复计算规则。
window.__ModuleLoader__.load({
  id: 'dsh-6657-repeat',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const API = '/api/6657-repeat'
    const asJson = async (res) => {
      let data = null
      try {
        data = await res.json()
      } catch {
        data = null
      }
      if (!res.ok) {
        const why = res.status === 401 ? '（未登录或没有权限）' : res.status === 403 ? '（请求被宿主拦截）' : ''
        throw new Error('HTTP ' + res.status + why)
      }
      return data
    }
    const jget = async (path) => asJson(await fetch(API + path, { credentials: 'same-origin' }))
    const jpost = async (path, body) => asJson(await fetch(API + path, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body || {}),
    }))

    const OUTCOME_TEXT = {
      would: '试跑选中',
      chosen: '已跟楼',
      none: '跳过（没有合格楼）',
      quota: '跳过（额度已用尽）',
      error: '出错',
    }
    const PHASE_TEXT = {
      discover: '发现视频',
      roots: '读取热门主楼',
      threads: '读取楼尾',
      judge: '模型判读',
      recheck: '发送前复核',
      send: '发送',
    }
    const BADGE_TEXT = {
      ok: '正常',
      expired: '登录过期',
      mismatch: '账号不一致',
      none: '未登录',
      unknown: '状态未知',
    }
    // engine 的暂停原因（ARCH §4）→ 页面文案；恢复条件不同，不能都说成“登录过期”。
    const PAUSE_TEXT = {
      'login-expired': '登录已过期',
      'wrong-account': '扫码账号与绑定账号不一致',
      verification: '需要人工验证',
    }
    const NUMBER_FIELDS = [
      ['intervalHours', '检查间隔', '小时'],
      ['dailyLimit', '滚动 24 小时额度', '栋'],
      ['lookbackHours', '回看窗口', '小时'],
    ]

    const CSS = `
[data-rp-page]{display:flex;flex-direction:column;gap:12px;max-width:720px;color:var(--dsw-alias-label-primary,inherit);}
[data-rp-title]{margin:0;font-size:16px;line-height:24px;font-weight:500;}
[data-rp-intro],[data-rp-note]{margin:0;font-size:14px;line-height:22px;color:var(--dsw-alias-label-tertiary,#7d828a);}
[data-rp-section]{display:flex;flex-direction:column;gap:4px;margin-top:8px;}
[data-rp-h]{margin:8px 0 0;font-size:14px;line-height:20px;font-weight:500;}
[data-rp-row]{display:flex;align-items:center;justify-content:space-between;gap:24px;padding:16px 0;border-bottom:0.5px solid var(--dsw-alias-border-l2,#0002);}
[data-rp-row]:last-child{border-bottom:none;}
[data-rp-grow]{flex:1;min-width:0;}
[data-rp-label]{font-size:14px;line-height:20px;}
[data-rp-desc]{margin-top:4px;color:var(--dsw-alias-label-secondary,#5b6068);font-size:12px;line-height:18px;}
[data-rp-inline]{display:flex;align-items:center;gap:8px;flex-wrap:wrap;}
[data-rp-input]{box-sizing:border-box;width:120px;padding:6px 8px;border-radius:6px;font:inherit;font-size:13px;color:inherit;background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.08));border:1px solid var(--dsw-alias-border-l2,#0002);}
[data-rp-input][data-wide]{width:280px;max-width:100%;}
[data-rp-btn]{padding:6px 12px;border-radius:6px;font:inherit;font-size:13px;cursor:pointer;color:inherit;background:var(--dsw-alias-bg-layer-4,rgba(128,128,128,.14));border:1px solid var(--dsw-alias-border-l2,#0002);}
[data-rp-btn]:disabled{cursor:default;opacity:.55;}
[data-rp-btn][data-primary]{background:var(--dsw-alias-brand-primary,#4c8dff);border-color:transparent;color:#fff;}
[data-rp-switch]{position:relative;flex:none;width:38px;height:22px;padding:0;border:none;border-radius:11px;cursor:pointer;background:var(--dsw-alias-bg-layer-4,rgba(128,128,128,.25));}
[data-rp-switch][data-on]{background:var(--dsw-alias-brand-primary,#4c8dff);}
[data-rp-switch] i{position:absolute;top:3px;left:3px;width:16px;height:16px;border-radius:50%;background:#fff;transition:left .15s;}
[data-rp-switch][data-on] i{left:19px;}
[data-rp-badge]{display:inline-block;padding:2px 8px;border-radius:10px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#5b6068);background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.1));}
[data-rp-badge][data-tone=good]{color:var(--dsw-alias-label-primary,inherit);background:var(--dsw-alias-bg-layer-3,rgba(127,127,127,.18));}
[data-rp-badge][data-tone=warn]{color:var(--dsw-alias-label-primary,inherit);background:var(--dsw-alias-bg-layer-3,rgba(127,127,127,.18));}
[data-rp-msg]{margin:4px 0 0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#5b6068);}
[data-rp-msg][data-tone=warn]{color:var(--dsw-alias-label-primary,inherit);font-weight:500;}
[data-rp-pause]{display:flex;flex-direction:column;align-items:flex-start;gap:6px;padding:10px 12px;border-radius:6px;background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.08));border:1px solid var(--dsw-alias-border-l2,#0002);}
[data-rp-qr]{display:flex;flex-direction:column;align-items:flex-start;gap:8px;padding:8px 0 4px;}
[data-rp-qr] img{width:180px;height:180px;padding:6px;border-radius:6px;background:#fff;}
[data-rp-progress]{margin-top:6px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#5b6068);}
[data-rp-item]{padding:10px 0;border-bottom:0.5px solid var(--dsw-alias-border-l2,#0002);font-size:13px;line-height:20px;}
[data-rp-item]:last-child{border-bottom:none;}
[data-rp-text]{color:var(--dsw-alias-label-primary,inherit);word-break:break-word;}
[data-rp-link]{color:var(--dsw-alias-brand-primary,#4c8dff);text-decoration:none;word-break:break-all;}
[data-rp-rules]{margin:0;padding-left:18px;font-size:12px;line-height:20px;color:var(--dsw-alias-label-secondary,#5b6068);}
`
    function fmtTime(value) {
      const at = Number(value)
      if (!Number.isFinite(at) || at <= 0) return '—'
      return new Date(at).toLocaleString('zh-CN', { hour12: false })
    }
    /** 「下次检查」文案：nextDueAt 已含平台等待；等待更早时并列显示，不吞掉真实计划。 */
    function nextCheckText(schedule, nowValue) {
      if (schedule.paused) return '下次检查：已暂停（' + (PAUSE_TEXT[schedule.paused.kind] || '需要处理') + '）'
      if (!schedule.enabled) return '下次检查：自动检查已关闭'
      const dueAt = Number(schedule.nextDueAt)
      const waitUntil = Number(schedule.waitUntil)
      const hasDue = Number.isFinite(dueAt) && dueAt > 0
      const hasWait = Number.isFinite(waitUntil) && waitUntil > 0 && waitUntil > Number(nowValue)
      if (hasWait && (!hasDue || waitUntil >= dueAt)) return '平台要求等待至 ' + fmtTime(waitUntil)
      if (hasWait) return '平台要求等待至 ' + fmtTime(waitUntil) + '；下次检查：' + fmtTime(dueAt)
      return hasDue ? '下次检查：' + fmtTime(dueAt) : '下次检查：启用后立即检查'
    }
    function sendText(result) {
      if (!result) return '暂无记录'
      const send = result.send
      if (send && send.status === 'sent') return '已跟楼'
      if (send && send.status === 'unknown') return '待确认'
      if (send && send.status === 'failed') return '未发送'
      return OUTCOME_TEXT[result.outcome] || result.outcome || '—'
    }
    function badgeOf(account, busy) {
      if (busy) return { text: '检查中', tone: '' }
      const status = account && account.status ? account.status : 'none'
      return { text: BADGE_TEXT[status] || '状态未知', tone: status === 'ok' ? 'good' : status === 'none' ? '' : 'warn' }
    }
    function ExtLink({ href, children }) {
      if (!href) return null
      return h('a', { 'data-rp-link': '', href, target: '_blank', rel: 'noreferrer' }, children || href)
    }
    function Badge({ text, tone }) {
      return h('span', { 'data-rp-badge': '', 'data-tone': tone || undefined }, text)
    }
    function Row({ label, desc, children }) {
      return h('div', { 'data-rp-row': '' },
        h('div', { 'data-rp-grow': '' },
          h('div', { 'data-rp-label': '' }, label),
          desc ? h('div', { 'data-rp-desc': '' }, desc) : null),
        children)
    }
    function Section({ title, children }) {
      return h('section', { 'data-rp-section': '' },
        title ? h('h3', { 'data-rp-h': '' }, title) : null,
        children)
    }
    function Switch({ on, onChange, disabled }) {
      return h('button', {
        type: 'button',
        'data-rp-switch': '',
        'data-on': on ? '' : undefined,
        role: 'switch',
        'aria-checked': on ? 'true' : 'false',
        'aria-label': on ? '关闭自动跟楼' : '启用自动跟楼',
        disabled: Boolean(disabled),
        onClick: () => { if (!disabled) onChange(!on) },
      }, h('i'))
    }
    /** null = 还没读到；[] = 读到了空。轮询在运行中加速到 2 秒。 */
    function useStatus() {
      const [st, setSt] = React.useState(null)
      const [fails, setFails] = React.useState(0)
      const interval = st && st.running ? 2000 : 5000
      React.useEffect(() => {
        let alive = true
        const tick = async () => {
          try {
            const data = await jget('/status')
            if (!alive) return
            if (data && data.ok) { setSt(data); setFails(0) } else setFails(n => n + 1)
          } catch {
            if (alive) setFails(n => n + 1)
          }
        }
        tick()
        const timer = setInterval(tick, interval)
        return () => { alive = false; clearInterval(timer) }
      }, [interval])
      const refresh = () => {
        jget('/status').then(data => { if (data && data.ok) setSt(data) }).catch(() => {})
      }
      return [st, setSt, fails, refresh]
    }

    function AccountSection({ st, setSt, refresh }) {
      const account = st.account || {}
      const bound = account.bound || null
      const [qr, setQr] = React.useState(null)
      const [loginMsg, setLoginMsg] = React.useState('')
      const [tone, setTone] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const timer = React.useRef(null)
      const alive = React.useRef(true)
      React.useEffect(() => () => {
        alive.current = false
        if (timer.current) { clearInterval(timer.current); timer.current = null }
      }, [])

      const stopPolling = () => {
        if (timer.current) { clearInterval(timer.current); timer.current = null }
      }

      const startLogin = async () => {
        stopPolling()
        setBusy(true)
        setQr(null)
        setTone('')
        setLoginMsg('正在生成二维码…')
        try {
          const r = await jpost('/login/start', {})
          if (!r || !r.ok) {
            setTone('warn')
            setLoginMsg((r && r.error) || '生成二维码失败')
            return
          }
          if (!r.svg) {
            setTone('warn')
            setLoginMsg('Host 没有生成二维码图片，请查看插件日志')
            return
          }
          setQr({ key: r.key, svg: r.svg })
          setLoginMsg('用手机 B 站扫码登录专用账号')
          let ticks = 0
          timer.current = setInterval(async () => {
            if (!alive.current) { stopPolling(); return }
            ticks += 1
            if (ticks > 90) { stopPolling(); setQr(null); setTone('warn'); setLoginMsg('二维码等待超时，请重新生成'); return }
            try {
              const p = await jget('/login/poll?key=' + encodeURIComponent(r.key))
              if (!p || !p.ok) {
                stopPolling(); setQr(null); setTone('warn'); setLoginMsg((p && p.error) || '登录轮询失败')
              } else if (p.state === 'ok') {
                stopPolling(); setQr(null); setTone('good')
                setLoginMsg('登录成功' + (p.account ? '：' + (p.account.nickname || '') + '（UID ' + p.account.uid + '）' : ''))
                setSt(old => old ? { ...old, account: { ...(old.account || {}), bound: p.account || null, status: 'ok', checkedAt: Date.now() } } : old)
                refresh()
              } else if (p.state === 'scanned') {
                setLoginMsg('已扫码，请在手机上确认登录')
              } else if (p.state === 'expired') {
                stopPolling(); setQr(null); setTone('warn'); setLoginMsg('二维码过期了，请重新生成')
              } else if (p.state === 'mismatch') {
                stopPolling(); setQr(null); setTone('warn'); setLoginMsg(p.error || '当前扫码账号与已绑定账号不一致')
              } else if (p.state === 'error') {
                stopPolling(); setQr(null); setTone('warn'); setLoginMsg(p.error || '登录失败，请重新生成')
              } else {
                setLoginMsg('等待扫码…')
              }
            } catch {
              // 网络抖动不终止轮询，下一次再问。
            }
          }, 2000)
        } catch (e) {
          setTone('warn')
          setLoginMsg(String(e && e.message ? e.message : e))
        } finally {
          setBusy(false)
        }
      }
      const badge = badgeOf(account, busy)
      return h(Section, { title: '账号' },
        h(Row, {
          label: 'B 站专用账号',
          desc: bound
            ? '已绑定：' + (bound.nickname || '（未取到昵称）') + ' · UID ' + bound.uid
            : '未绑定。扫码后会用 nav 接口核对实际昵称与 UID，绑定按 UID 校验。',
        },
          h('div', { 'data-rp-inline': '' },
            h(Badge, { text: badge.text, tone: badge.tone }),
            h('button', {
              type: 'button',
              'data-rp-btn': '',
              'data-primary': bound ? undefined : '',
              disabled: busy,
              onClick: startLogin,
            }, bound ? '重新登录' : '扫码登录'))),
        qr ? h('div', { 'data-rp-qr': '' },
          h('img', {
            alt: 'B 站登录二维码',
            src: 'data:image/svg+xml;utf8,' + encodeURIComponent(qr.svg),
          }),
          h('div', { 'data-rp-note': '' }, '手机 B 站 → 我的 → 扫一扫。请选择长期有效的登录。')) : null,
        loginMsg ? h('p', { 'data-rp-msg': '', 'data-tone': tone || undefined }, loginMsg) : null,
        loginMsg && tone === 'warn' ? h('button', {
          type: 'button', 'data-rp-btn': '', onClick: startLogin, disabled: busy,
        }, '重新生成') : null)
    }
    function ModelSection({ st }) {
      const model = st.model || {}
      const signedIn = model.signedIn === true
      return h(Section, { title: '模型' },
        h(Row, {
          label: model.provider && model.model ? model.provider + ' / ' + model.model : '没有可用的模型路由',
          desc: signedIn
            ? '使用 DSH 已登录的 DeepSeek，无需在本插件里填写模型凭证。'
            : '当前未检测到 DSH 的 DeepSeek 登录态；请先到 DSH 的账号设置登录，或让管理员配置 API key 路由。',
        },
          h(Badge, { text: signedIn ? '已登录' : '未登录', tone: signedIn ? 'good' : 'warn' })))
    }
    function EnvironmentSection({ st, patch, msg }) {
      const cfg = st.config || {}
      const plugin = st.plugin || {}
      const saved = cfg.dshHome || ''
      const [draft, setDraft] = React.useState(null)
      React.useEffect(() => { if (draft === null) setDraft(saved) }, [saved, draft])
      const commit = () => {
        if (draft === null) return
        const value = draft.trim()
        if (value === saved) return
        patch({ dshHome: value }, 'DSH 数据目录')
      }
      const needsRestart = Boolean(saved) && saved !== plugin.dshHome
      return h(Section, { title: '运行环境' },
        h(Row, {
          label: 'DSH 数据目录',
          desc: '插件状态与凭证回退文件保存在 <目录>/6657-repeat。空 = 自动检测（当前：' + (plugin.dshHome || '未知') + '，' + (plugin.dshHomeSource === 'override' ? '设置覆盖' : '自动检测') + '）。',
        },
          h('input', {
            'data-rp-input': '',
            'data-wide': '',
            type: 'text',
            placeholder: '自动检测（可手填绝对路径）',
            value: draft === null ? saved : draft,
            onChange: e => setDraft(e.target.value),
            onBlur: commit,
            onKeyDown: e => { if (e.key === 'Enter') { e.preventDefault(); commit() } },
          })),
        needsRestart ? h('p', { 'data-rp-msg': '' }, '目录已保存，重启 DSH 后按新目录读写状态。') : null,
        msg ? h('p', { 'data-rp-msg': '', 'data-tone': msg.tone || undefined }, msg.text) : null,
        h(Row, { label: 'Node 版本', desc: '本插件直接使用宿主 Node 的 fetch，不需要 Python、不需要额外运行时。' },
          h(Badge, { text: plugin.node || '未知', tone: 'good' })))
    }
    function RunSection({ st, patch, optim, msg, refresh }) {
      const cfg = st.config || {}
      const account = st.account || {}
      const running = st.running || null
      const schedule = st.schedule || {}
      const paused = schedule.paused || null
      const runningAuto = Boolean(running && running.mode === 'auto')
      const runningTrial = Boolean(running && running.mode === 'readonly')
      const enabled = 'autoEnabled' in optim ? optim.autoEnabled : Boolean(cfg.autoEnabled)
      const [draft, setDraft] = React.useState(null)
      const [error, setError] = React.useState('')
      const [runMsg, setRunMsg] = React.useState('')
      React.useEffect(() => {
        if (draft === null && cfg.intervalHours) {
          setDraft({
            intervalHours: String(cfg.intervalHours),
            dailyLimit: String(cfg.dailyLimit),
            lookbackHours: String(cfg.lookbackHours),
          })
        }
      }, [cfg, draft])
      const parseField = (key) => {
        const label = NUMBER_FIELDS.find(item => item[0] === key)[1]
        const value = Number(draft ? draft[key] : '')
        if (!Number.isSafeInteger(value) || value <= 0) {
          setError(label + '必须是正整数')
          return null
        }
        return value
      }
      const submitOne = (key) => {
        const value = parseField(key)
        if (value === null) return
        setError('')
        patch({ [key]: value }, NUMBER_FIELDS.find(item => item[0] === key)[1])
      }
      const submitAll = () => {
        const body = {}
        for (const [key] of NUMBER_FIELDS) {
          const value = parseField(key)
          if (value === null) return
          body[key] = value
        }
        setError('')
        patch(body, '运行参数')
      }
      const run = async (mode) => {
        setRunMsg('')
        try {
          const r = await jpost('/run', { mode })
          if (r && r.ok) setRunMsg('已开始' + (mode === 'auto' ? '自动检查' : '只读试跑') + '，进度会在几秒内刷新')
          else setRunMsg((r && r.error) || '未能启动本轮')
        } catch (e) {
          setRunMsg(String(e && e.message ? e.message : e))
        }
      }
      // 已经在 DSH 设置外处理完暂停原因（重新扫码 / 通过平台验证）后手动恢复。
      const resume = async () => {
        setRunMsg('')
        try {
          const r = await jpost('/resume', {})
          if (r && r.ok) {
            setRunMsg('已恢复：下一次检查按原计划进行')
            if (refresh) refresh()
          } else {
            setRunMsg((r && r.error) || '恢复失败')
          }
        } catch (e) {
          setRunMsg(String(e && e.message ? e.message : e))
        }
      }
      const progress = running && running.progress
      const hint = '专用账号 ' + (account.bound && account.bound.nickname ? account.bound.nickname : (account.bound ? 'UID ' + account.bound.uid : '未绑定'))
        + ' · 滚动 24 小时最多成功跟 ' + (cfg.dailyLimit || 0) + ' 栋 · 首次开启会立即检查'
      return h(Section, { title: '运行控制' },
        h(Row, { label: '启用自动跟楼', desc: hint },
          h(Switch, { on: enabled, onChange: value => patch({ autoEnabled: value }, '自动跟楼开关') })),
        paused ? h('div', { 'data-rp-pause': '' },
          h('div', { 'data-rp-label': '' }, '自动跟楼已暂停：' + (PAUSE_TEXT[paused.kind] || '需要处理')),
          h('div', { 'data-rp-desc': '' },
            (paused.reason || '处理完下面的原因后点「已处理，恢复」。') + (paused.at ? '（' + fmtTime(paused.at) + '）' : '')),
          h('button', { type: 'button', 'data-rp-btn': '', onClick: resume }, '已处理，恢复')) : null,
        h('div', { 'data-rp-inline': '' },
          enabled ? h('button', {
            type: 'button', 'data-rp-btn': '', 'data-primary': '',
            disabled: Boolean(running),
            onClick: () => run('auto'),
          }, runningAuto ? '自动检查中…' : '立即检查') : null,
          h('button', {
            type: 'button', 'data-rp-btn': '',
            disabled: Boolean(running),
            onClick: () => run('readonly'),
          }, runningAuto ? '自动检查中…' : runningTrial ? '试跑进行中…' : '只读试跑')),
        running ? h('div', { 'data-rp-progress': '' },
          '运行中：' + (PHASE_TEXT[running.progress && running.progress.phase] || (running.progress && running.progress.message) || '准备中')
            + (progress ? ' · 视频 ' + (progress.videos || 0) + '/' + (progress.videosTotal || 0)
              + ' · 主楼 ' + (progress.roots || 0) + ' · 楼尾 ' + (progress.threads || 0) : ''),
          running.maySend ? ' · 本轮可能发送，公开回复最多 1 栋' : ' · 只读试跑，不会发送') : null,
        h('div', { 'data-rp-inline': '' },
          NUMBER_FIELDS.map(([key, label, unit]) => h('label', { key, 'data-rp-inline': '' },
            h('span', { 'data-rp-label': '' }, label),
            h('input', {
              'data-rp-input': '',
              type: 'number',
              min: 1,
              step: 1,
              value: draft ? draft[key] : '',
              onChange: e => setDraft(old => ({ ...(old || {}), [key]: e.target.value })),
              onBlur: () => submitOne(key),
              onKeyDown: e => { if (e.key === 'Enter') { e.preventDefault(); submitOne(key) } },
            }),
            h('span', { 'data-rp-label': '' }, unit))),
          h('button', { type: 'button', 'data-rp-btn': '', 'data-primary': '', onClick: submitAll }, '保存')),
        error ? h('p', { 'data-rp-msg': '', 'data-tone': 'warn' }, error) : null,
        msg ? h('p', { 'data-rp-msg': '', 'data-tone': msg.tone || undefined }, msg.text) : null,
        runMsg ? h('p', { 'data-rp-msg': '' }, runMsg) : null)
    }
    /** 实查数量一行：自动检查与只读试跑共用同一口径。 */
    const examinedText = (e) => '实查：视频 ' + (e.videos || 0) + ' · 主楼 ' + (e.roots || 0) + ' · 楼尾 ' + (e.threads || 0) + ' · 候选 ' + (e.candidates || 0)
    /** 每视频覆盖（ADR 0001）：最多展示前 5 个，其余给总数，避免长列表撑爆设置页。 */
    function coverageText(list) {
      const rows = Array.isArray(list) ? list : []
      const shown = rows.slice(0, 5).map(item => (item.bvid || '') + ' ' + (item.read || 0) + '/' + (item.target || 0))
      return rows.length ? '覆盖：' + shown.join(' · ') + (rows.length > 5 ? ' 等 ' + rows.length + ' 个' : '') : ''
    }
    /** 错误详情：原始 code、message 与发生时间；自动与试跑展示同一份。 */
    const errorText = (error) => '错误：' + (error.code != null ? error.code + ' ' : '') + (error.message || '') + '（' + fmtTime(error.at) + '）'
    /** 模型证据最多展示 2 条（#4 AC1）；没有证据时整行不出现。 */
    function evidenceText(list) {
      const shown = (Array.isArray(list) ? list : []).filter(item => typeof item === 'string' && item).slice(0, 2)
      return shown.length > 0 ? '证据：' + shown.join('；') : ''
    }
    /** 自动与试跑共用的信息行：时间/结果、实查数、每视频覆盖、原因、错误。 */
    function infoRows(result) {
      const rows = [fmtTime(result.finishedAt) + ' · ' + sendText(result)]
      if (result.examined) rows.push(examinedText(result.examined), coverageText(result.examined.perVideo))
      if (result.reason) rows.push(result.reason); if (result.error) rows.push(errorText(result.error))
      return rows.filter(Boolean).map((line, index) => h('div', { key: 'info-' + index, 'data-rp-desc': '' }, line))
    }
    function ResultsSection({ st }) {
      const results = st.results || {}
      const schedule = st.schedule || {}
      const auto = results.lastAuto
      const trial = results.lastTrial
      const success = results.lastSuccess
      // 下次检查以 status.schedule 为准（含平台等待/暂停）；轮次里的 nextDueAt 只是快照。
      const nextText = nextCheckText(schedule, st.now)
      const autoBody = auto ? infoRows(auto) : [h('div', { key: 'empty', 'data-rp-desc': '' }, '还没有自动检查记录。')]
      if (auto) {
        if (auto.chosen) autoBody.push(h('div', { key: 'chosen', 'data-rp-desc': '' },
          '选中：', h(ExtLink, { href: auto.chosen.link }, auto.chosen.text || auto.chosen.link)))
        const autoProof = auto.chosen && evidenceText(auto.chosen.evidence)
        if (autoProof) autoBody.push(h('div', { key: 'proof', 'data-rp-desc': '' }, autoProof))
        autoBody.push(h('div', { key: 'next', 'data-rp-desc': '' }, nextText))
      } else if (schedule.enabled) autoBody.push(h('div', { key: 'next', 'data-rp-desc': '' }, nextText))
      const trialBody = trial ? infoRows(trial) : [h('div', { key: 'empty', 'data-rp-desc': '' }, '还没有只读试跑记录。')]
      if (trial && trial.chosen) {
        trialBody.push(h('div', { key: 'chosen', 'data-rp-text': '' },
          '原本会选：', h(ExtLink, { href: trial.chosen.link }, trial.chosen.link)))
        trialBody.push(h('div', { key: 'sentence', 'data-rp-text': '' }, '原句：' + (trial.chosen.text || '')))
        if (trial.chosen.reason) trialBody.push(h('div', { key: 'why', 'data-rp-desc': '' }, '理由：' + trial.chosen.reason))
        if (evidenceText(trial.chosen.evidence)) trialBody.push(h('div', { key: 'proof', 'data-rp-desc': '' }, evidenceText(trial.chosen.evidence)))
      }
      for (const item of (trial && Array.isArray(trial.modelSkipped) ? trial.modelSkipped.slice(0, 3) : [])) {
        trialBody.push(h('div', { key: 'skip-' + item.rootId, 'data-rp-item': '' },
          h('div', { 'data-rp-text': '' }, '被模型跳过：' + (item.text || '')),
          h('div', { 'data-rp-desc': '' }, '原楼：', h(ExtLink, { href: item.link }, item.link)),
          h('div', { 'data-rp-desc': '' }, '理由：' + (item.reason || '')),
          evidenceText(item.evidence) ? h('div', { 'data-rp-desc': '' }, evidenceText(item.evidence)) : null))
      }
      return h(Section, { title: '最近结果' },
        h('div', { 'data-rp-item': '' }, h('div', { 'data-rp-label': '' }, '最近自动检查'), autoBody),
        h('div', { 'data-rp-item': '' }, h('div', { 'data-rp-label': '' }, '最近只读试跑'), trialBody),
        h('div', { 'data-rp-item': '' },
          h('div', { 'data-rp-label': '' }, '上次成功跟楼'),
          success
            ? h('div', { 'data-rp-desc': '' },
                h(ExtLink, { href: success.link }, success.link),
                ' · ' + fmtTime(success.at))
            : h('div', { 'data-rp-desc': '' }, '还没有成功跟楼。试跑和跳过不会覆盖这里。')))
    }
    function RulesSection({ st }) {
      const cfg = (st && st.config) || {}
      // 优先用 host 的 /status.rules（lib/config.mjs 单一来源）；旧 host 缺字段时才回退。
      const lines = (st && Array.isArray(st.rules) && st.rules.length > 0 ? st.rules : null) || [
        '每 ' + (cfg.intervalHours || '—') + ' 小时自动检查一次；首次开启会立即检查。',
        '滚动 24 小时最多成功跟 ' + (cfg.dailyLimit || '—') + ' 栋，每轮最多 1 栋。',
        '只看楼尾最后一句在 ' + (cfg.lookbackHours || '—') + ' 小时内的楼（含边界）。',
        '复读成立：最近两句来自不同账号、仅去首尾空白后原文相同；主评论也算第一句。',
        '「哈哈哈哈」等常见反应需最近三句相同且来自三个不同账号连续复读。',
        '专用账号已参与、已发送或待确认的楼跳过；不同主楼下的相同原文互不影响。',
        '实际提及、针对个人的辱骂、骚扰和围攻一律跳过；发送文本保留原句用字和标点。',
      ]
      return h(Section, { title: '规则摘要' }, h('ul', { 'data-rp-rules': '' }, lines.map((line, index) => h('li', { key: index }, line))))
    }
    function RepeatSection() {
      const [st, setSt, fails, refresh] = useStatus()
      const [optim, setOptim] = React.useState({})
      const [msg, setMsg] = React.useState(null)

      const patch = async (body, what) => {
        setOptim(old => ({ ...old, ...body }))
        setMsg({ tone: '', text: (what || '设置') + '：保存中…' })
        try {
          const r = await jpost('/config', body)
          if (r && r.ok) {
            setSt(old => old ? { ...old, config: r.config } : old)
            setMsg({ tone: 'good', text: (what || '设置') + '：已保存' })
          } else {
            setMsg({ tone: 'warn', text: (what || '设置') + '：' + ((r && r.error) || '保存失败') })
          }
        } catch (e) {
          setMsg({ tone: 'warn', text: (what || '设置') + '：' + String(e && e.message ? e.message : e) })
        } finally {
          setOptim({})
        }
      }

      const ready = st && st.ok === true
      return h('div', { 'data-rp-page': '' },
        h('h2', { 'data-rp-title': '' }, '自动跟楼'),
        h('p', { 'data-rp-intro': '' }, '先用只读试跑确认选楼理由，再决定是否启用无人值守检查。判读复用 DSH 已登录的 DeepSeek，不额外配置模型凭证。'),
        fails > 0 ? h('p', { 'data-rp-note': '' }, '读取状态失败 ' + fails + ' 次，正在自动重试…') : null,
        st === null
          ? h('p', { 'data-rp-note': '' }, '正在读取插件状态…')
          : ready
            ? h(React.Fragment, null,
                h(AccountSection, { st, setSt, refresh }),
                h(ModelSection, { st }),
                h(EnvironmentSection, { st, patch, msg }),
                h(RunSection, { st, patch, optim, msg, refresh }),
                h(ResultsSection, { st }),
                h(RulesSection, { st }))
            : h('p', { 'data-rp-msg': '', 'data-tone': 'warn' }, '插件状态读取失败；请确认插件已加载并重启 DSH。'))
    }

    const apply = (ctx) => {
      const style = document.createElement('style')
      style.setAttribute('data-plugin-css', 'dsh-6657-repeat')
      style.textContent = CSS
      document.head.appendChild(style)
      if (typeof ctx.effect === 'function') {
        ctx.effect(() => () => style.remove(), '6657-repeat: 设置页样式')
      }
      const slots = ctx.slots || (typeof ctx.get === 'function' ? ctx.get('slots') : undefined)
      if (!slots || typeof slots.inject !== 'function') return
      slots.inject('settings.section', () => slots.register({
        name: 'settings.section',
        id: '6657-repeat',
        order: 30,
        label: '自动跟楼',
      }, RepeatSection))
    }

    return {
      inject: ['slots'],
      apply,
      __test: { fmtTime, nextCheckText, ResultsSection, RulesSection }, // 离线渲染测试入口
    }
  },
})
