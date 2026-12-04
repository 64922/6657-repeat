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

    // 会话标签「跟楼记录」的显隐缓存（#20）：DSH 没有按会话隐藏 conversation.view 的开关，
    // 只能靠隐藏探针问宿主 session-scope 后动态注册。缓存按 sessionId 记 match，
    // 设置保存 / 窗口回前台 / 15 秒兜底轮询都会清空重查（契约 §9 的 15 秒上限）。
    const SCOPE_TTL = 20_000
    const scopeCache = new Map()
    const scopeSubs = new Set()
    const bumpScope = () => {
      scopeCache.clear()
      for (const fn of [...scopeSubs]) {
        try { fn() } catch { /* 单个探针报错不影响别的 */ }
      }
    }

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
      credentials: '缺少凭据服务',
    }
    // 页签只负责把已有分区按使用目的重新分组，不新增配置字段（#11）。
    const TAB_ITEMS = [
      ['run', '运行'],
      ['search', '检索与判读'],
      ['quota', '跟楼与额度'],
      ['account', '账号与诊断'],
    ]
    const NUMBER_FIELDS = {
      intervalHours: { label: '检查间隔', unit: '小时' },
      dailyLimit: { label: '滚动 24 小时额度', unit: '栋' },
      lookbackHours: { label: '回看窗口', unit: '小时' },
    }
    // 每视频热门主楼读取目标：契约 §2 只允许这三档。
    const ROOT_TARGETS = [10, 20, 40]
    // 每视频覆盖状态（契约 §5）→ 页面文案；ok 不加字，避免每行都拖一个“正常”。
    const COVERAGE_STATUS_TEXT = {
      short: '实读不足',
      error: '读取失败',
      incomplete: '楼尾不完整',
      empty: '没有可见热评',
    }
    // 逐栋发送回执（契约 §5）：unknown 表示请求可能已发出，不能显示成“失败”。
    const SEND_STATUS_TEXT = {
      sent: '已跟楼',
      unknown: '待确认',
      failed: '未发送',
    }
    // 跟楼记录（契约 §9）：筛选、轮次模式与候选状态的页面文案。
    // 13 个未命中原因的键与中文由宿主 /status.skipLabels 下发（lib/coverage.mjs 单一来源），
    // 客户端不再维护键表；记录视图只按宿主标签翻译宿主算好的计数。
    const RECORD_FILTERS = [['all', '全部'], ['candidate', '候选'], ['sent', '已发送'], ['pending', '待确认']]
    const RECORD_MODE_TEXT = { auto: '自动检查', readonly: '只读试跑' }
    const RECORD_STATUS_TEXT = { candidate: '候选', sent: '已发送', pending: '待确认', failed: '失败', skipped: '跳过' }
    /** /status.skipLabels 的进程内缓存：会话视图没有设置页轮询，挂载时取一次即可。 */
    let hostSkipLabels = []

    const CSS = `
[data-rp-page]{display:flex;flex-direction:column;gap:12px;max-width:720px;color:var(--dsw-alias-label-primary,inherit);}
[data-rp-title]{margin:0;font-size:16px;line-height:24px;font-weight:500;}
[data-rp-intro],[data-rp-note]{margin:0;font-size:14px;line-height:22px;color:var(--dsw-alias-label-tertiary,#7d828a);}
[data-rp-tabs]{display:flex;flex-wrap:wrap;gap:2px;border-bottom:0.5px solid var(--dsw-alias-border-l2,#0002);}
[data-rp-tab]{appearance:none;background:none;border:none;border-bottom:2px solid transparent;margin-bottom:-1px;padding:8px 10px;border-radius:6px 6px 0 0;font:inherit;font-size:13px;line-height:18px;color:var(--dsw-alias-label-secondary,#5b6068);cursor:pointer;}
[data-rp-tab]:hover{color:var(--dsw-alias-label-primary,inherit);background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.08));}
[data-rp-tab][aria-selected=true]{color:var(--dsw-alias-label-primary,inherit);font-weight:500;border-bottom-color:var(--dsw-alias-brand-primary,#4c8dff);}
[data-rp-panel]{display:flex;flex-direction:column;gap:12px;}
[data-rp-section]{display:flex;flex-direction:column;gap:4px;margin-top:8px;}
[data-rp-h]{margin:8px 0 0;font-size:14px;line-height:20px;font-weight:500;}
[data-rp-row]{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:12px 24px;padding:16px 0;border-bottom:0.5px solid var(--dsw-alias-border-l2,#0002);}
[data-rp-row]:last-child{border-bottom:none;}
/* 文字列必须保底宽度：右侧控件（分段按钮+输入框+保存）比 0.2.0 宽得多，
   只写 flex:1;min-width:0 会在窄面板里把描述压成每行一个字。空间不够时
   让整行换行，而不是压缩文字列（1.0.1 修复）。 */
[data-rp-grow]{flex:1 1 260px;min-width:260px;}
[data-rp-label]{font-size:14px;line-height:20px;}
[data-rp-desc]{margin-top:4px;color:var(--dsw-alias-label-secondary,#5b6068);font-size:12px;line-height:18px;overflow-wrap:anywhere;}
[data-rp-inline]{display:flex;align-items:center;gap:8px;flex-wrap:wrap;max-width:100%;}
/* 二选一（判读模型来源）：原生 radio 保证键盘可达，标签只补排版。 */
[data-rp-choice]{display:inline-flex;align-items:center;gap:6px;font-size:13px;line-height:18px;cursor:pointer;}
[data-rp-choice] input{accent-color:var(--dsw-alias-brand-primary,#4c8dff);margin:0;}
[data-rp-input]{box-sizing:border-box;flex:none;width:120px;padding:6px 8px;border-radius:6px;font:inherit;font-size:13px;color:inherit;background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.08));border:1px solid var(--dsw-alias-border-l2,#0002);}
[data-rp-input][data-wide]{width:280px;max-width:100%;}
[data-rp-textarea]{box-sizing:border-box;width:100%;min-height:200px;padding:8px;border-radius:6px;font:inherit;font-size:12px;line-height:18px;color:inherit;background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.08));border:1px solid var(--dsw-alias-border-l2,#0002);}
/* 主按钮与开关的颜色一律取宿主主题 token：品牌底色在深色主题下是近白，
   写死前景色会让文字/圆点变成白块（ADR 0004）。 */
[data-rp-btn]{padding:6px 12px;border-radius:6px;font:inherit;font-size:13px;cursor:pointer;color:var(--dsw-alias-label-primary,inherit);background:var(--dsw-alias-bg-layer-4,rgba(128,128,128,.14));border:1px solid var(--dsw-alias-border-l2,#0002);}
[data-rp-btn]:disabled{cursor:default;opacity:.55;}
[data-rp-btn][data-primary]{background:var(--dsw-alias-button-primary-fill,#0f1115);border-color:transparent;color:var(--dsw-alias-label-primary-foreground,#fff);}
[data-rp-btn][data-primary]:not(:disabled):hover{background:var(--dsw-alias-button-primary-hover,#2b2f36);}
/* 禁用态用宿主给主按钮的弱化底色，文字回到正文色；仍用前景色会在这两个主题里看不清。 */
[data-rp-btn][data-primary]:disabled{opacity:1;background:var(--dsw-alias-button-primary-dimmed,#e5e7eb);color:var(--dsw-alias-label-primary,#0f1115);}
[data-rp-switch]{position:relative;flex:none;width:38px;height:22px;padding:0;border:none;border-radius:11px;cursor:pointer;background:var(--dsw-alias-bg-layer-4,rgba(128,128,128,.25));}
[data-rp-switch]:disabled{cursor:default;opacity:.5;}
[data-rp-switch][data-on]{background:var(--dsw-alias-button-primary-fill,#0f1115);}
/* 关闭态圆点用正文色（浅色近黑、深色近白），在灰色轨道上两种主题都能看见；
   开启态圆点用前景色，与品牌轨道一深一浅。 */
[data-rp-switch] i{position:absolute;top:3px;left:3px;width:16px;height:16px;border-radius:50%;background:var(--dsw-alias-label-primary,#0f1115);transition:left .15s;}
[data-rp-switch][data-on] i{left:19px;background:var(--dsw-alias-label-primary-foreground,#fff);}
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
/* 跟楼记录：轮次卡片可折叠，轮头整行可点；组内候选复用 item/desc 排版，不再另造一套。 */
[data-rp-records]{display:flex;flex-direction:column;gap:8px;}
[data-rp-record]{display:flex;flex-direction:column;gap:4px;padding:10px 0;border-bottom:0.5px solid var(--dsw-alias-border-l2,#0002);}
[data-rp-record]:last-child{border-bottom:none;}
[data-rp-record-head]{display:flex;align-items:center;justify-content:space-between;gap:12px;width:100%;text-align:left;appearance:none;background:none;border:none;padding:0;cursor:pointer;color:inherit;font:inherit;}
[data-rp-record-head]:hover [data-rp-text]{text-decoration:underline;}
[data-rp-record-body]{display:flex;flex-direction:column;gap:4px;padding-top:4px;}
[data-rp-group]{display:flex;flex-direction:column;gap:2px;padding:6px 0 2px;}
[data-rp-context]{margin:2px 0 0;padding-left:18px;font-size:12px;line-height:20px;color:var(--dsw-alias-label-secondary,#5b6068);}
`
    // 焦点样式交给宿主自己的 :focus-visible，这里不写 outline；禁用按钮/开关无法聚焦，
    // 自然也不会出现焦点环（ADR 0004）。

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
      // 从未跑过时用「首次检查」：让用户知道开启后不会马上发送，第一轮在计划时刻。
      const label = schedule.firstRun ? '首次检查：' : '下次检查：'
      if (hasWait && (!hasDue || waitUntil >= dueAt)) return '平台要求等待至 ' + fmtTime(waitUntil)
      if (hasWait) return '平台要求等待至 ' + fmtTime(waitUntil) + '；' + label + fmtTime(dueAt)
      return hasDue ? label + fmtTime(dueAt) : label + '启用后立即检查'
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
    /** 错号的下一步：只说“不一致”用户不知道该怎么办。 */
    function mismatchGuide(bound) {
      const target = bound && bound.nickname
        ? bound.nickname
        : (bound && bound.uid ? 'UID ' + bound.uid : '已绑定账号')
      return '当前扫码账号与已绑定账号不一致。请用已绑定账号（' + target + '）重新扫码；错号期间自动跟楼保持暂停。'
    }

    // ===== 共用组件：行、分区、徽标、按钮、开关、数字输入、消息行 =====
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
    function Msg({ msg }) {
      if (!msg || !msg.text) return null
      return h('p', { 'data-rp-msg': '', 'data-tone': msg.tone || undefined }, msg.text)
    }
    function Button({ primary, children, ...props }) {
      return h('button', {
        type: 'button',
        'data-rp-btn': '',
        'data-primary': primary ? '' : undefined,
        ...props,
      }, children)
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
    function NumberInput({ value, onChange, onCommit }) {
      return h('input', {
        'data-rp-input': '',
        type: 'number',
        min: 1,
        step: 1,
        value,
        onChange: e => onChange(e.target.value),
        onBlur: onCommit,
        onKeyDown: e => { if (e.key === 'Enter') { e.preventDefault(); onCommit() } },
      })
    }
    function NumberField({ form, fieldKey }) {
      const meta = NUMBER_FIELDS[fieldKey]
      return h('label', { 'data-rp-inline': '' },
        h('span', { 'data-rp-label': '' }, meta.label),
        h(NumberInput, {
          value: form.draft ? form.draft[fieldKey] : '',
          onChange: value => form.setDraft(old => ({ ...(old || {}), [fieldKey]: value })),
          onCommit: () => form.saveOne(fieldKey),
        }),
        h('span', { 'data-rp-label': '' }, meta.unit))
    }

    /**
     * 数字设置项的本地草稿与提交。
     * 为什么草稿留在本地：/status 每 5 秒轮询一次，直接受控会把正在输入的值冲掉。
     * 这里只把输入字符串序列化成 number；是否为合法正整数由宿主 POST /config 判定，
     * 客户端只显示返回的错误文本，不做校验与额度计算（ADR 0004）。
     */
    function useNumberForm(cfg, keys, tab, patch) {
      const [draft, setDraft] = React.useState(() => {
        const initial = {}
        for (const key of keys) initial[key] = String(cfg[key] ?? '')
        return initial
      })
      const valueOf = (key) => Number(draft ? draft[key] : '')
      const saveOne = (key) => {
        patch({ [key]: valueOf(key) }, NUMBER_FIELDS[key].label, tab)
      }
      const saveAll = () => {
        const body = {}
        for (const key of keys) body[key] = valueOf(key)
        patch(body, '运行参数', tab)
      }
      return { draft, setDraft, saveOne, saveAll }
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
            if (data && data.ok) {
              // 未命中标签随 /status 一起缓存，记录视图不用再单独请求一次。
              if (Array.isArray(data.skipLabels)) hostSkipLabels = data.skipLabels
              setSt(data)
              setFails(0)
            } else setFails(n => n + 1)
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

    // ===== 页签外壳：标题、简介、页签条与内容区 =====
    function SettingsShell({ tab, onTab, note, children }) {
      return h('div', { 'data-rp-page': '' },
        h('h2', { 'data-rp-title': '' }, '自动跟楼'),
        h('p', { 'data-rp-intro': '' }, '先用只读试跑确认选楼理由，再决定是否启用无人值守检查。判读复用 DSH 已登录的 DeepSeek，不额外配置模型凭证。'),
        note ? h('p', { 'data-rp-note': '' }, note) : null,
        h('div', { 'data-rp-tabs': '', role: 'tablist', 'aria-label': '自动跟楼设置' },
          TAB_ITEMS.map(([key, label]) => h('button', {
            key,
            type: 'button',
            role: 'tab',
            id: 'rp-tab-' + key,
            'data-rp-tab': '',
            'aria-selected': tab === key ? 'true' : 'false',
            'aria-controls': 'rp-panel-' + key,
            onClick: () => onTab(key),
          }, label))),
        h('div', {
          'data-rp-panel': '',
          role: 'tabpanel',
          id: 'rp-panel-' + tab,
          'aria-labelledby': 'rp-tab-' + tab,
        }, children))
    }

    // ===== 运行页：启用开关、两种运行操作、进度与最近结果 =====
    function RunTab({ st, patch, optim, msg, refresh }) {
      const cfg = st.config || {}
      const account = st.account || {}
      const running = st.running || null
      const schedule = st.schedule || {}
      const paused = schedule.paused || null
      const runningAuto = Boolean(running && running.mode === 'auto')
      const runningTrial = Boolean(running && running.mode === 'readonly')
      const enabled = 'autoEnabled' in optim ? optim.autoEnabled : Boolean(cfg.autoEnabled)
      const [runMsg, setRunMsg] = React.useState('')
      const run = async (mode) => {
        setRunMsg('')
        try {
          const r = await jpost('/run', { mode })
          if (r && r.ok) setRunMsg('已开始' + (mode === 'auto' ? '自动跟楼' : '只读试跑') + '，进度会在几秒内刷新')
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
      // 本轮上限由宿主算好（/status.quota.roundCap = min(每轮上限, 剩余额度)）：
      // 客户端只显示，不重复计算额度或上限（ADR 0004）。
      const quota = st.quota || {}
      const roundCap = Number(quota.roundCap) || 0
      const hint = '专用账号 ' + (account.bound && account.bound.nickname ? account.bound.nickname : (account.bound ? 'UID ' + account.bound.uid : '未绑定'))
        + ' · 滚动 24 小时最多成功跟 ' + (cfg.dailyLimit || 0) + ' 栋 · 开启后按间隔检查'
      return h(React.Fragment, null,
        h(Section, { title: '运行控制' },
          h(Row, { label: '启用自动跟楼', desc: hint },
            h(Switch, { on: enabled, onChange: value => patch({ autoEnabled: value }, '自动跟楼开关', 'run') })),
          paused ? h('div', { 'data-rp-pause': '' },
            h('div', { 'data-rp-label': '' }, '自动跟楼已暂停：' + (PAUSE_TEXT[paused.kind] || '需要处理')),
            h('div', { 'data-rp-desc': '' },
              (paused.reason || '处理完下面的原因后点「已处理，恢复」。') + (paused.at ? '（' + fmtTime(paused.at) + '）' : '')),
            h(Button, { onClick: resume }, '已处理，恢复')) : null,
          h('div', { 'data-rp-inline': '' },
            enabled ? h(Button, {
              primary: true,
              disabled: Boolean(running),
              onClick: () => run('auto'),
            }, runningAuto ? '自动跟楼中…' : '立即运行并跟楼') : null,
            enabled ? h('span', { 'data-rp-desc': '' }, '本轮最多跟 ' + roundCap + ' 栋') : null,
            h(Button, {
              disabled: Boolean(running),
              onClick: () => run('readonly'),
            }, runningTrial ? '试跑进行中…' : '只读试跑')),
          running ? h('div', { 'data-rp-progress': '' },
            '运行中：' + (PHASE_TEXT[running.progress && running.progress.phase] || (running.progress && running.progress.message) || '准备中')
              + (progress ? ' · 视频 ' + (progress.videos || 0) + '/' + (progress.videosTotal || 0)
                + ' · 主楼 ' + (progress.roots || 0) + ' · 楼尾 ' + (progress.threads || 0) : ''),
            running.maySend ? ' · 本轮可能发送，公开回复最多 ' + roundCap + ' 栋' : ' · 只读试跑，不会发送') : null,
          h(Msg, { msg }),
          runMsg ? h('p', { 'data-rp-msg': '' }, runMsg) : null),
        h(ResultsSection, { st }),
        h(RecordsSection, { st, patch }))
    }

    // ===== 检索与判读页：读取范围、模型、回看窗口与规则摘要 =====
    function SearchTab({ st, patch, msg }) {
      const cfg = st.config || {}
      const form = useNumberForm(cfg, ['lookbackHours'], 'search', patch)
      const rootsTarget = ROOT_TARGETS.includes(Number(cfg.rootsTarget)) ? Number(cfg.rootsTarget) : 20
      return h(React.Fragment, null,
        h(ModelSection, { st, patch }),
        h(Section, { title: '每视频读取范围' },
          h(Row, {
            label: '每视频热门主楼读取目标',
            desc: '每轮最多检查 20 个精确匹配「玩机器」标签的视频。目标越高读得越全也越慢；40 档会读第二页热门主楼。',
          },
            h('div', { 'data-rp-inline': '' },
              ROOT_TARGETS.map(value => h(Button, {
                key: 'roots-target-' + value,
                primary: rootsTarget === value,
                'aria-pressed': rootsTarget === value,
                onClick: () => patch({ rootsTarget: value }, '每视频主楼读取目标', 'search'),
              }, String(value))))),
          h('p', { 'data-rp-note': '' },
            '当前每视频读 ' + rootsTarget + ' 栋；实读不足、读取失败、楼尾不完整与没有可见热评会逐视频标在最近结果里。')),
        h(Section, { title: '回看窗口' },
          h(Row, {
            label: '只看最近多久的楼尾',
            desc: '楼尾最后一句超出这个窗口就不参与判读；改完按回车或失焦即保存。',
          },
            h('div', { 'data-rp-inline': '' },
              h(NumberField, { form, fieldKey: 'lookbackHours' }),
              h(Button, { primary: true, onClick: form.saveAll }, '保存')))),
        h(Msg, { msg }),
        h(RulesSection, { st }))
    }

    // ===== 跟楼与额度页：检查间隔与滚动 24 小时额度 =====
    function QuotaTab({ st, patch, msg }) {
      const cfg = st.config || {}
      const quota = st.quota || {}
      const form = useNumberForm(cfg, ['intervalHours', 'dailyLimit'], 'quota', patch)
      // 额度与本轮上限都是宿主算好的只读结果：这里只格式化显示，不再回算 remaining/roundCap。
      const limit = Number(quota.limit) || 0
      const used = Number(quota.used) || 0
      const pending = Number(quota.pending) || 0
      const remaining = Number(quota.remaining) || 0
      const roundCap = Number(quota.roundCap) || 0
      // 每轮上限只认 1–3；config 来自宿主 normalizeSettings，正常路径已经是合法值。
      const roundLimit = [1, 2, 3].includes(Number(cfg.roundLimit)) ? Number(cfg.roundLimit) : 1
      return h(Section, { title: '跟楼与额度' },
        h(Row, {
          label: '滚动 24 小时额度',
          desc: '已用 ' + used + ' / ' + limit + ' · 待确认 ' + pending + ' · 剩余 ' + remaining + '（窗口 ' + (quota.windowHours || 24) + ' 小时）',
        },
          h(Badge, { text: '剩余 ' + remaining, tone: remaining > 0 ? 'good' : 'warn' })),
        h(Row, {
          label: '每轮跟楼上限',
          desc: '一轮自动检查最多跟几栋不同主楼，默认 1 栋；实际仍受剩余额度约束（当前本轮最多 ' + roundCap + ' 栋）。',
        },
          h('div', { 'data-rp-inline': '' },
            [1, 2, 3].map((value) => h(Button, {
              key: value,
              primary: roundLimit === value,
              'aria-pressed': roundLimit === value ? 'true' : 'false',
              onClick: () => patch({ roundLimit: value }, '每轮跟楼上限', 'quota'),
            }, value + ' 栋')))),
        h(Row, {
          label: '检查间隔与每轮额度',
          desc: '到点才检查；每轮最多跟 ' + (Number(cfg.roundLimit) > 0 ? Number(cfg.roundLimit) : 1) + ' 栋；额度按成功跟楼计数，待确认的楼暂占一个名额。改完按回车或失焦即保存。',
        },
          h('div', { 'data-rp-inline': '' },
            h(NumberField, { form, fieldKey: 'intervalHours' }),
            h(NumberField, { form, fieldKey: 'dailyLimit' }),
            h(Button, { primary: true, onClick: form.saveAll }, '保存'))),
        h(Msg, { msg }),
        h('p', { 'data-rp-note': '' }, '完整判定规则见「检索与判读」页的规则摘要。'))
    }

    // ===== 账号与诊断页：扫码登录、运行环境与版本诊断 =====
    function DiagnosticsSection({ st }) {
      const plugin = st.plugin || {}
      const host = (st.diagnostics && st.diagnostics.host) || {}
      const checks = st.diagnostics && Array.isArray(st.diagnostics.checks) ? st.diagnostics.checks : []
      const errors = Array.isArray(st.errors) ? st.errors : []
      const [copyMsg, setCopyMsg] = React.useState('')
      const [copyTone, setCopyTone] = React.useState('')
      const [copyText, setCopyText] = React.useState('')
      const copy = async () => {
        setCopyMsg('正在读取脱敏诊断…')
        setCopyTone('')
        setCopyText('')
        try {
          const report = await jget('/diagnostics')
          if (!report || !report.ok || typeof report.text !== 'string') {
            throw new Error((report && report.error) || '诊断接口没有返回文本')
          }
          try {
            if (typeof navigator === 'undefined' || !navigator.clipboard
              || typeof navigator.clipboard.writeText !== 'function') {
              throw new Error('没有剪贴板接口')
            }
            await navigator.clipboard.writeText(report.text)
            setCopyTone('good')
            setCopyMsg('已复制脱敏诊断到剪贴板')
          } catch {
            // 宿主禁用剪贴板时退回只读文本框，让用户自己选中复制（不丢结果）。
            setCopyText(report.text)
            setCopyTone('warn')
            setCopyMsg('无法访问剪贴板，请在下面的文本框里手动复制')
          }
        } catch (e) {
          setCopyTone('warn')
          setCopyMsg(String(e && e.message ? e.message : e))
        }
      }
      const runtimeText = 'DSH ' + (host.dsh || '未知')
        + ' · Node ' + (host.node || plugin.node || '未知')
        + ' · ' + (host.electron ? 'Electron ' + host.electron : '未运行在 Electron')
        + ' · ' + (host.platform || '未知')
      return h(Section, { title: '诊断' },
        h(Row, {
          label: '插件版本',
          desc: '版本与运行环境来自插件自己上报的 /status；自检项来自同一份状态快照。',
        },
          h(Badge, { text: plugin.version || '未知', tone: 'good' })),
        h(Row, { label: 'DSH 与运行时', desc: runtimeText },
          h(Badge, {
            text: host.dsh && host.dsh !== '未知' ? host.dsh : '版本未知',
            tone: host.dsh && host.dsh !== '未知' ? 'good' : 'warn',
          })),
        h(Row, { label: '设置服务', desc: '只读时设置页无法保存，通常是 DSH 设置服务不可用。' },
          h(Badge, { text: st.settingsWritable ? '可写' : '只读', tone: st.settingsWritable ? 'good' : 'warn' })),
        h(Row, {
          label: '环境自检',
          desc: '凭据服务、设置服务、数据目录、模型、绑定账号与 Node 运行时；复制内容已脱敏，不含凭据。',
        },
          h(Button, { onClick: copy }, '复制脱敏诊断')),
        checks.length > 0 ? h('div', { 'data-rp-item': '' },
          h('div', { 'data-rp-label': '' }, '自检结果'),
          checks.map(check => h('div', { key: check.id, 'data-rp-desc': '' },
            (check.ok ? '正常' : '异常') + ' · ' + check.label + '：' + (check.detail || '')))) : null,
        copyMsg ? h('p', { 'data-rp-msg': '', 'data-tone': copyTone || undefined }, copyMsg) : null,
        copyText ? h('textarea', {
          'data-rp-textarea': '',
          readOnly: true,
          rows: 12,
          value: copyText,
          'aria-label': '脱敏诊断文本',
        }) : null,
        errors.length > 0 ? h('div', { 'data-rp-item': '' },
          h('div', { 'data-rp-label': '' }, '最近诊断信息'),
          errors.map((line, index) => h('div', { key: index, 'data-rp-desc': '' }, line))) : null)
    }
    function AccountTab({ st, setSt, patch, msg, refresh }) {
      return h(React.Fragment, null,
        h(AccountSection, { st, setSt, refresh }),
        h(EnvironmentSection, { st, patch, msg }),
        h(DiagnosticsSection, { st }))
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
                stopPolling(); setQr(null); setTone('warn'); setLoginMsg(mismatchGuide(bound))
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
      const credentials = st.credentials || {}
      const credentialsMissing = credentials.service === 'missing'
      const legacyFilePresent = credentials.legacyFilePresent === true
      const credentialsDesc = credentialsMissing
        ? '当前 profile 没有可用的 DSH 凭据服务：扫码绑定与自动发送已暂停。请换到带凭据服务的桌面 profile，或安装/启用凭据服务后重启 DSH。'
        : '登录凭证只保存在 DSH 凭据服务中，不写明文文件；重新扫码会用 nav 接口核对真实账号。'
      return h(Section, { title: '账号' },
        h(Row, {
          label: 'B 站专用账号',
          desc: bound
            ? '已绑定：' + (bound.nickname || '（未取到昵称）') + ' · UID ' + bound.uid
            : '未绑定。扫码后会用 nav 接口核对实际昵称与 UID，绑定按 UID 校验。',
        },
          h('div', { 'data-rp-inline': '' },
            h(Badge, { text: badge.text, tone: badge.tone }),
            h(Button, {
              primary: bound ? false : true,
              disabled: busy || credentialsMissing,
              onClick: startLogin,
            }, bound ? '重新登录' : '扫码登录'))),
        h(Row, {
          label: '凭据服务',
          desc: credentialsDesc,
        },
          h(Badge, {
            text: credentialsMissing ? '缺少凭据服务' : '可用',
            tone: credentialsMissing ? 'warn' : 'good',
          })),
        legacyFilePresent ? h('p', { 'data-rp-msg': '', 'data-tone': 'warn' },
          '检测到旧版明文凭据文件，已停用，请删除后重新扫码（插件数据目录下的 credential.json，可在下方「运行环境」查看数据目录）。') : null,
        account.status === 'mismatch' ? h('p', { 'data-rp-msg': '', 'data-tone': 'warn' }, mismatchGuide(bound)) : null,
        qr ? h('div', { 'data-rp-qr': '' },
          h('img', {
            alt: 'B 站登录二维码',
            src: 'data:image/svg+xml;utf8,' + encodeURIComponent(qr.svg),
          }),
          h('div', { 'data-rp-note': '' }, '手机 B 站 → 我的 → 扫一扫。请选择长期有效的登录。')) : null,
        loginMsg ? h('p', { 'data-rp-msg': '', 'data-tone': tone || undefined }, loginMsg) : null,
        loginMsg && tone === 'warn' ? h(Button, { onClick: startLogin, disabled: busy || credentialsMissing }, '重新生成') : null)
    }
    // ===== 检索与判读页：判读模型块（#13） =====
    const MODEL_SOURCE_TEXT = {
      follow: '跟随 DSH',
      fixed: '固定',
      fallback: '跟随 DSH 的回退路由',
      none: '无可用路由',
    }
    /** 实际组合一行：provider / model + 来源；不可用时必须把原因说清（#13 验收）。 */
    function modelActualText(model) {
      const value = model || {}
      const combo = value.provider && value.model ? value.provider + ' / ' + value.model : '没有可用的模型路由'
      const source = MODEL_SOURCE_TEXT[value.source] || '未知来源'
      const head = '实际组合：' + combo + '（来源：' + source + '）'
      if (value.available) return head
      const why = value.error && value.error.message ? value.error.message : '模型不可用'
      return head + ' · 不可用：' + why
    }
    /** 样例试判结果：与 /judge/sample 的成功/失败形状一一对应。 */
    function SampleResult({ result }) {
      if (!result) return null
      if (!result.ok) {
        return h('p', { 'data-rp-msg': '', 'data-tone': 'warn' }, '样例试判失败：' + (result.error || '未知原因'))
      }
      const decision = result.decision || {}
      const combo = result.model || {}
      const comboText = combo.provider && combo.model
        ? combo.provider + ' / ' + combo.model
        : '未知'
      const lines = [
        '判断：' + (decision.follow ? '可以跟' : '跳过')
          + (decision.commonReaction ? '（常见反应，需三人连续复读）' : ''),
        '理由：' + (decision.reason || '—'),
        evidenceText(decision.evidence),
        '试判组合：' + comboText + '（来源：' + (MODEL_SOURCE_TEXT[combo.source] || '未知来源') + '）',
      ].filter(Boolean)
      return h('div', { 'data-rp-item': '' },
        h('div', { 'data-rp-text': '' }, '样例：' + ((result.sample && result.sample.title) || '—')),
        lines.map((line, index) => h('div', { key: 'sample-' + index, 'data-rp-desc': '' }, line)))
    }
    function ModelSection({ st, patch }) {
      const cfg = st.config || {}
      const model = st.model || {}
      const savedMode = cfg.judgeModelMode === 'fixed' ? 'fixed' : 'follow'
      // 模式与固定字段先留在本地：固定模式要求提供方和模型一起保存（后端跨字段校验），
      // 只点一下单选项不能先落一个「fixed 但没填模型」的配置。
      const [mode, setMode] = React.useState(null)
      const [provider, setProvider] = React.useState(null)
      const [modelId, setModelId] = React.useState(null)
      const [sample, setSample] = React.useState(null)
      const [busy, setBusy] = React.useState(false)
      const current = mode === null ? savedMode : mode
      const providerValue = provider === null ? String(cfg.judgeProvider || '') : provider
      const modelValue = modelId === null ? String(cfg.judgeModel || '') : modelId
      const chooseFollow = () => {
        setMode('follow')
        if (savedMode !== 'follow') patch({ judgeModelMode: 'follow' }, '判读模型来源', 'search')
      }
      const chooseFixed = () => setMode('fixed')
      const saveFixed = () => patch({
        judgeModelMode: 'fixed',
        judgeProvider: providerValue.trim(),
        judgeModel: modelValue.trim(),
      }, '固定判读模型', 'search')
      const runSample = async () => {
        setBusy(true)
        setSample(null)
        try {
          const result = await jpost('/judge/sample', {})
          setSample(result || { ok: false, error: '没有返回结果' })
        } catch (error) {
          setSample({ ok: false, error: String(error && error.message ? error.message : error) })
        } finally {
          setBusy(false)
        }
      }
      // 不可用时把解析原因原样展示：用户要照着它去改固定模型或换回跟随。
      const actual = modelActualText(model)
      const signedIn = model.signedIn === true
      const signedInText = savedMode === 'follow'
        ? (signedIn ? '；DSH 账号已登录' : '；未检测到 DSH 的 DeepSeek 登录态')
        : ''
      return h(Section, { title: '判读模型' },
        h(Row, {
          label: '模型来源',
          desc: '跟随 DSH：使用 DSH 当前的提供方与模型；固定：始终使用下面填写的提供方与模型，解析不到就暂停判读、不发送。',
        },
          h('div', { 'data-rp-inline': '', role: 'radiogroup', 'aria-label': '判读模型来源' },
            h('label', { 'data-rp-choice': '' },
              h('input', {
                type: 'radio',
                name: 'rp-judge-mode',
                value: 'follow',
                checked: current === 'follow',
                onChange: chooseFollow,
              }),
              '跟随 DSH'),
            h('label', { 'data-rp-choice': '' },
              h('input', {
                type: 'radio',
                name: 'rp-judge-mode',
                value: 'fixed',
                checked: current === 'fixed',
                onChange: chooseFixed,
              }),
              '固定模型'))),
        current === 'fixed' ? h(Row, {
          label: '固定提供方与模型',
          desc: '要能在 DSH 当前可用路由里解析到；保存后样例试判与真实轮次都用这份组合。',
        },
          h('div', { 'data-rp-inline': '' },
            h('input', {
              'data-rp-input': '',
              'data-wide': '',
              type: 'text',
              placeholder: '提供方，如 deepseek-account',
              value: providerValue,
              onChange: e => setProvider(e.target.value),
            }),
            h('input', {
              'data-rp-input': '',
              'data-wide': '',
              type: 'text',
              placeholder: '模型，如 deepseek-flash',
              value: modelValue,
              onChange: e => setModelId(e.target.value),
            }),
            h(Button, { primary: true, onClick: saveFixed }, '保存'))) : null,
        h(Row, {
          label: '实际组合',
          desc: actual + signedInText,
        },
          h(Badge, {
            text: model.available ? (MODEL_SOURCE_TEXT[model.source] || '可用') : '不可用',
            tone: model.available ? 'good' : 'warn',
          })),
        h('div', { 'data-rp-inline': '' },
          h(Button, { disabled: busy, onClick: runSample }, busy ? '试判中…' : '样例试判'),
          h('span', { 'data-rp-desc': '' }, '用内置样例调用一次判读；不读 B 站、不发评论、不改设置。')),
        h(SampleResult, { result: sample }))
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
        patch({ dshHome: value }, 'DSH 数据目录', 'account')
      }
      const needsRestart = Boolean(saved) && saved !== plugin.dshHome
      return h(Section, { title: '运行环境' },
        h(Row, {
          label: 'DSH 数据目录',
          desc: '插件状态与运行记录保存在 <目录>/6657-repeat；登录凭证只存 DSH 凭据服务。空 = 自动检测（当前：' + (plugin.dshHome || '未知') + '，' + (plugin.dshHomeSource === 'override' ? '设置覆盖' : '自动检测') + '）。',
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
        h(Msg, { msg }),
        h(Row, { label: 'Node 版本', desc: '本插件直接使用宿主 Node 的 fetch，不需要 Python、不需要额外运行时。' },
          h(Badge, { text: plugin.node || '未知', tone: 'good' })))
    }

    /** 实查数量一行：自动检查与只读试跑共用同一口径。 */
    const examinedText = (e) => '实查：视频 ' + (e.videos || 0) + ' · 主楼 ' + (e.roots || 0) + ' · 楼尾 ' + (e.threads || 0) + ' · 候选 ' + (e.candidates || 0)
    /** 每视频覆盖（ADR 0001）：目标/实读 + 状态；最多展示前 5 个，其余给总数，避免长列表撑爆设置页。 */
    function coverageText(list) {
      const rows = Array.isArray(list) ? list : []
      const lineOf = (item) => {
        const statusText = COVERAGE_STATUS_TEXT[item.status]
        return (item.bvid || '') + ' ' + (item.read || 0) + '/' + (item.target || 0)
          + (statusText ? ' ' + statusText : '')
      }
      const shown = rows.slice(0, 5).map(lineOf)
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
    /** 本轮拟跟顺序：宿主已按契约 §4 排好序，前端只按顺序展示，不重算。 */
    function picksRows(result, keyPrefix) {
      const picks = Array.isArray(result.picks) ? result.picks : []
      if (picks.length === 0) return []
      return [
        h('div', { key: keyPrefix + '-picks-title', 'data-rp-desc': '' },
          '本轮拟跟顺序（' + picks.length + ' 栋，按楼尾从新到旧）：'),
        ...picks.map((pick, index) => h('div', { key: keyPrefix + '-pick-' + index, 'data-rp-item': '' },
          h('div', { 'data-rp-text': '' }, (index + 1) + '. ' + (pick.text || '（没有原文）')),
          h('div', { 'data-rp-desc': '' }, '原楼：', h(ExtLink, { href: pick.link }, pick.link)),
          pick.reason ? h('div', { 'data-rp-desc': '' }, '判读：' + pick.reason) : null,
          evidenceText(pick.evidence) ? h('div', { 'data-rp-desc': '' }, evidenceText(pick.evidence)) : null)),
      ]
    }
    /** 本轮逐栋结果（#18）：宿主按发送顺序给出回执，失败行带错误码与原因。 */
    function sendsRows(result, keyPrefix) {
      const sends = Array.isArray(result.sends) ? result.sends : []
      if (sends.length === 0) return []
      return [
        h('div', { key: keyPrefix + '-sends-title', 'data-rp-desc': '' }, '本轮逐栋结果（按发送顺序）：'),
        ...sends.map((item, index) => h('div', { key: keyPrefix + '-send-' + index, 'data-rp-item': '' },
          h('div', { 'data-rp-text': '' },
            (index + 1) + '. 楼 ' + (item.rootId || '—') + ' · ' + (SEND_STATUS_TEXT[item.status] || item.status || '—')),
          item.rpid ? h('div', { 'data-rp-desc': '' }, '回复 ID：' + item.rpid) : null,
          Number(item.at) > 0 ? h('div', { 'data-rp-desc': '' }, '时间：' + fmtTime(item.at)) : null,
          item.error ? h('div', { 'data-rp-desc': '' }, errorText(item.error)) : null)),
      ]
    }
    /** 未选原因：模型跳过 / 剩余额度不足 / 超出每轮上限 / 发送前复核未通过。 */
    function notSelectedRows(result, keyPrefix) {
      const list = Array.isArray(result.notSelected) ? result.notSelected : []
      if (list.length === 0) return []
      return [
        h('div', { key: keyPrefix + '-none-title', 'data-rp-desc': '' }, '未选原因：'),
        ...list.map((item, index) => h('div', { key: keyPrefix + '-none-' + index, 'data-rp-desc': '' },
          (item.bvid || '') + ' 楼 ' + (item.rootId || '—') + '：' + (item.reason || ''))),
      ]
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
        autoBody.push(...picksRows(auto, 'auto'), ...sendsRows(auto, 'auto'), ...notSelectedRows(auto, 'auto'))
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
      if (trial) {
        // 只渲染宿主当前形状（toResultView 保证 evaluated/notSelected 等字段存在）；
        // 旧结果的字段补全属于 lib/state.mjs 的迁移职责，客户端不做兼容回退。
        trialBody.push(...picksRows(trial, 'trial'), ...notSelectedRows(trial, 'trial'))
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
    // ===== 跟楼记录（#20，契约 §9）：设置页内联与 conversation.view 共用同一份渲染 =====
    /** 候选状态徽标色调：已发送算正常，待确认/失败需要提示，候选与跳过保持中性。 */
    function recordStatusTone(status) {
      if (status === 'sent') return 'good'
      if (status === 'pending' || status === 'failed') return 'warn'
      return ''
    }
    /** 筛选键 → 页面文案；未知键回「全部」，坏数据不能把筛选条弄没。 */
    function recordFilterLabel(filter) {
      return (RECORD_FILTERS.find(([key]) => key === filter) || RECORD_FILTERS[0])[1]
    }
    /** 普通未命中按宿主下发的 13 键标签翻译成中文计数；只显示真实发生的原因。 */
    function skipCountsText(counts, labels) {
      const source = counts && typeof counts === 'object' ? counts : {}
      const list = Array.isArray(labels) ? labels : []
      return list
        .map((item) => [item && item.key, Number(source[item && item.key]) || 0, item && item.label])
        .filter(([key, value]) => key && value > 0)
        .map(([, value, label]) => label + ' ' + value)
        .join(' · ')
    }

    /** 单栋候选：主楼原文、拟发原文、最近回复上下文、理由/证据、时间、原楼、状态与回复 ID。 */
    function RecordCandidate({ item }) {
      const context = Array.isArray(item.context) ? item.context : []
      // context 首项是主评论（round 的 contextOf 口径），已在「主楼原文」里展示，回复只看其后。
      const replies = context.slice(1)
      const evidence = evidenceText(item.evidence)
      return h('div', { 'data-rp-item': '' },
        h('div', { 'data-rp-inline': '' },
          h(Badge, { text: RECORD_STATUS_TEXT[item.status] || '候选', tone: recordStatusTone(item.status) }),
          h('span', { 'data-rp-desc': '' }, '判读顺序 #' + (item.place || '—') + ' · 楼尾时间 ' + fmtTime(item.lastAt))),
        item.rootText ? h('div', { 'data-rp-desc': '' }, '主楼原文：' + item.rootText) : null,
        item.text ? h('div', { 'data-rp-text': '' }, '拟发原文：' + item.text) : null,
        h('div', { 'data-rp-desc': '' }, '原楼：', h(ExtLink, { href: item.link }, item.link)),
        h('div', { 'data-rp-desc': '' }, '最近回复：' + (replies.length ? '' : '（没有回复）')),
        replies.length > 0 ? h('ul', { 'data-rp-context': '' }, replies.map((entry, index) => h('li', { key: 'reply-' + index },
          (entry.author || '匿名') + '：' + (entry.text || '')))) : null,
        item.reason ? h('div', { 'data-rp-desc': '' }, '判定理由：' + item.reason) : null,
        evidence ? h('div', { 'data-rp-desc': '' }, evidence) : null,
        item.rpid ? h('div', { 'data-rp-desc': '' }, '回复 ID：' + item.rpid) : null)
    }

    /** 单轮：折叠头（模式/时间/结果/实查/原因/错误）+ 展开后的未命中计数、回执、按视频分组候选。 */
    function RecordRound({ round, filter, expanded, onToggle, skipLabels }) {
      const examined = round.examined || {}
      const groups = Array.isArray(round.groups) ? round.groups : []
      const groupRows = []
      for (const group of groups) {
        const candidates = Array.isArray(group.rounds) ? group.rounds : []
        // 筛选只作用于候选状态；全部模式下保留覆盖行，读取失败/无热评的视频也解释得清。
        const visible = filter === 'all' ? candidates : candidates.filter((item) => item.status === filter)
        if (filter !== 'all' && visible.length === 0) continue
        const coverage = COVERAGE_STATUS_TEXT[group.status]
        groupRows.push(h('div', { key: 'record-group-' + group.bvid, 'data-rp-group': '' },
          h('div', { 'data-rp-label': '' }, '视频 ' + group.bvid + (group.title ? ' · ' + group.title : '')),
          h('div', { 'data-rp-desc': '' }, '实读 ' + (group.read || 0) + '/' + (group.target || 0) + (coverage ? ' · ' + coverage : '')),
          visible.map((item, index) => h(RecordCandidate, { key: group.bvid + '-' + item.rootId + '-' + index, item }))))
      }
      if (filter !== 'all' && groupRows.length === 0) {
        groupRows.push(h('p', { key: 'record-filter-empty', 'data-rp-note': '' },
          '本轮没有「' + recordFilterLabel(filter) + '」的候选楼。'))
      }
      return h('div', { 'data-rp-record': '' },
        h('button', {
          type: 'button',
          'data-rp-record-head': '',
          'aria-expanded': expanded ? 'true' : 'false',
          onClick: () => onToggle(round.id, expanded),
        },
          h('span', { 'data-rp-text': '' },
            (RECORD_MODE_TEXT[round.mode] || round.mode || '—') + ' · ' + fmtTime(round.finishedAt)
              + ' · ' + (OUTCOME_TEXT[round.outcome] || round.outcome || '—')),
          h('span', { 'data-rp-desc': '' }, expanded ? '收起' : '展开')),
        h('div', { 'data-rp-desc': '' }, examinedText(examined)),
        round.reason ? h('div', { 'data-rp-desc': '' }, round.reason) : null,
        round.error ? h('div', { 'data-rp-desc': '' }, errorText(round.error)) : null,
        expanded ? h('div', { 'data-rp-record-body': '' },
          h('div', { 'data-rp-desc': '' }, '普通未命中：' + (skipCountsText(round.skipCounts, skipLabels) || '无')),
          sendsRows(round, 'record-' + round.id),
          notSelectedRows(round, 'record-' + round.id),
          groupRows.length > 0 ? groupRows : h('p', { 'data-rp-note': '' }, '本轮没有判读过的候选楼。')) : null)
    }

    /**
     * 记录视图（受控组件）：/records 已按新到旧返回，默认展开第一条。
     * expandedId 为 null 表示「跟随最新」；空串表示用户把全部轮次都收起了。
     */
    function RecordsView({ rounds, total, filter = 'all', expandedId = null, onFilter = () => {}, onToggle = () => {}, skipLabels }) {
      const list = Array.isArray(rounds) ? rounds : []
      if (list.length === 0) {
        return h('p', { 'data-rp-note': '' }, '还没有跟楼记录：先在「运行」页点一次只读试跑，或等一次自动检查完成后，这里会按轮次展示候选、跳过与发送结果。')
      }
      const expanded = expandedId === null ? list[0].id : expandedId
      return h('div', { 'data-rp-records': '' },
        h('div', { 'data-rp-inline': '', role: 'group', 'aria-label': '筛选跟楼记录' },
          RECORD_FILTERS.map(([key, label]) => h(Button, {
            key: 'record-filter-' + key,
            primary: filter === key,
            'aria-pressed': filter === key ? 'true' : 'false',
            onClick: () => onFilter(key),
          }, label))),
        h('p', { 'data-rp-note': '' }, '共 ' + (Number(total) || list.length) + ' 轮记录（新到旧，保留最近 50 轮）'),
        list.map((round) => h(RecordRound, {
          key: round.id,
          round,
          filter,
          expanded: round.id === expanded,
          onToggle,
          skipLabels,
        })))
    }

    /** 记录数据的状态壳：加载中 / 读取失败 / 空记录都有可读文案。 */
    function RecordsPanel({ state, filter, expandedId, onFilter, onToggle, onRetry, skipLabels }) {
      const current = state || {}
      if (current.error) {
        return h('div', { 'data-rp-item': '' },
          h('p', { 'data-rp-msg': '', 'data-tone': 'warn' }, '读取跟楼记录失败：' + current.error),
          h(Button, { onClick: onRetry || (() => {}) }, '重试'))
      }
      // data=null 同时覆盖「首次挂载尚未发请求」与「请求中」：先给读文案，避免闪现空记录。
      if (!current.data) return h('p', { 'data-rp-note': '' }, '正在读取跟楼记录…')
      return h(RecordsView, {
        rounds: current.data.rounds,
        total: current.data.total,
        filter,
        expandedId,
        onFilter,
        onToggle,
        skipLabels,
      })
    }

    /** 读 /records?limit=50；enabled=false 时等用户点开再拉（设置页内联不白耗一个请求）。 */
    function useRecords(enabled) {      const [state, setState] = React.useState({ loading: false, error: '', data: null })
      const load = () => {
        setState((old) => ({ loading: true, error: '', data: old && old.data ? old.data : null }))
        jget('/records?limit=50')
          .then((data) => {
            if (data && data.ok === true) {
              setState({
                loading: false,
                error: '',
                data: { total: Number(data.total) || 0, rounds: Array.isArray(data.rounds) ? data.rounds : [] },
              })
            } else {
              setState({ loading: false, error: (data && data.error) || '记录接口没有返回数据', data: null })
            }
          })
          .catch((error) => {
            // 读取失败也要有可读状态：保留错误文案，界面给「重试」。
            setState({ loading: false, error: String(error && error.message ? error.message : error), data: null })
          })
      }
      // 只在「刚打开」时自动拉；已有数据时不重复请求，重试走显式 reload。
      React.useEffect(() => {
        if (enabled && !state.data && !state.loading) load()
      }, [enabled])
      return [state, load]
    }

    /**
     * 宿主下发的未命中标签（契约 §10）：设置页由 /status 轮询顺带缓存；
     * 会话视图没有轮询，缓存为空时取一次 /status，失败就先按原始键展示，不阻塞记录加载。
     */
    function useSkipLabels(enabled = true) {
      const [labels, setLabels] = React.useState(hostSkipLabels)
      React.useEffect(() => {
        if (!enabled || hostSkipLabels.length > 0) return
        jget('/status')
          .then((data) => {
            if (data && data.ok === true && Array.isArray(data.skipLabels)) {
              hostSkipLabels = data.skipLabels
              setLabels(hostSkipLabels)
            }
          })
          .catch(() => {
            // 标签只是展示增强；读取失败时记录本身仍然可用。
          })
      }, [enabled])
      return labels
    }

    /** 会话视图「跟楼记录」页签：读同一份 /records 数据。 */
    function RecordsTab() {
      const [state, reload] = useRecords(true)
      const skipLabels = useSkipLabels()
      const [filter, setFilter] = React.useState('all')
      const [expandedId, setExpandedId] = React.useState(null)
      return h('div', { 'data-rp-page': '' },
        h('h2', { 'data-rp-title': '' }, '跟楼记录'),
        h('p', { 'data-rp-intro': '' }, '每一轮按视频分组展示候选、跳过与发送结果；普通未命中按原因计数。设置页「运行」页也能查看同一份记录。'),
        h(RecordsPanel, {
          state,
          filter,
          expandedId,
          skipLabels,
          onFilter: setFilter,
          onToggle: (id, active) => setExpandedId(active ? '' : id),
          onRetry: reload,
        }))
    }

    /** 运行页底部：展示工作区选择/手填 + 内联记录入口（页签数量不变）。 */
    function RecordsSection({ st, patch }) {
      const cfg = st.config || {}
      const skipLabels = Array.isArray(st.skipLabels) ? st.skipLabels : []
      const saved = typeof cfg.recordsWorkspace === 'string' ? cfg.recordsWorkspace : ''
      const [workspaces, setWorkspaces] = React.useState([])
      const [open, setOpen] = React.useState(false)
      const [filter, setFilter] = React.useState('all')
      const [expandedId, setExpandedId] = React.useState(null)
      // 手填路径的本地草稿；宿主配置变化（下拉选择或别处保存）后回到已保存值。
      const [manual, setManual] = React.useState(saved)
      const [state, reload] = useRecords(open)
      React.useEffect(() => {
        jget('/workspaces')
          .then((data) => {
            if (data && data.ok === true && Array.isArray(data.workspaces)) setWorkspaces(data.workspaces)
          })
          .catch(() => {
            // 取不到工作区列表时仍可留空/保留手填路径，记录本身照常能看。
          })
      }, [])
      React.useEffect(() => setManual(saved), [saved])
      const options = workspaces.slice()
      // 保存的路径可能来自手填或别的机器：下拉里补一项，避免 select 显示成别的值。
      if (saved && !options.some((item) => item.path === saved)) options.unshift({ path: saved, name: saved })
      const choose = (event) => {
        // 保存成功后 patch 内部会 bumpScope：隐藏探针立刻按新工作区重查，不等 15 秒轮询。
        patch({ recordsWorkspace: event.target.value }, '跟楼记录工作区', 'run')
      }
      /**
       * 手填路径与下拉是同一个设置项：都走 POST /config 的 recordsWorkspace，
       * 绝对路径/空串由宿主校验，客户端只提交并显示错误文本（/workspaces 取不到时仍可用）。
       */
      const commitManual = (event) => {
        const target = event && event.target
        const value = target && typeof target.value === 'string' ? target.value : manual
        patch({ recordsWorkspace: value.trim() }, '跟楼记录工作区', 'run')
      }
      const toggleOpen = () => setOpen((value) => !value)
      return h(Section, { title: '跟楼记录' },
        h(Row, {
          label: '展示工作区',
          desc: '选一个工作区或手填它的绝对路径后，该工作区会话顶部会出现「跟楼记录」标签；留空则不注册会话标签，仍可在这里查看全部历史。',
        },
          h('div', { 'data-rp-inline': '' },
            h('select', {
              'data-rp-input': '',
              'data-wide': '',
              'aria-label': '跟楼记录展示工作区',
              value: saved,
              onChange: choose,
            },
              h('option', { value: '' }, '不注册会话标签（仅设置页查看）'),
              options.map((item) => h('option', { key: 'workspace-' + item.path, value: item.path }, item.name || item.path))),
            h('input', {
              type: 'text',
              'data-rp-input': '',
              'data-wide': '',
              'aria-label': '跟楼记录工作区绝对路径',
              placeholder: '或手填绝对路径，留空 = 不注册标签',
              value: manual,
              onChange: (event) => setManual(event.target.value),
              onBlur: commitManual,
              onKeyDown: (event) => {
                if (event.key !== 'Enter') return
                event.preventDefault?.()
                commitManual(event)
              },
            }),
            h(Button, { onClick: commitManual }, '保存路径'),
            h(Button, { onClick: toggleOpen }, open ? '收起跟楼记录' : '查看跟楼记录'))),
        open ? h(RecordsPanel, {
          state,
          filter,
          expandedId,
          skipLabels,
          onFilter: setFilter,
          onToggle: (id, active) => setExpandedId(active ? '' : id),
          onRetry: reload,
        }) : null)
    }

    function RulesSection({ st }) {
      const cfg = (st && st.config) || {}
      // 优先用 host 的 /status.rules（lib/config.mjs 单一来源）；旧 host 缺字段时才回退。
      const lines = (st && Array.isArray(st.rules) && st.rules.length > 0 ? st.rules : null) || [
        '每 ' + (cfg.intervalHours || '—') + ' 小时自动检查一次；开启后按间隔检查，下一个计划时间显示在运行页。',
        '滚动 24 小时最多成功跟 ' + (cfg.dailyLimit || '—') + ' 栋，每轮最多 ' + (cfg.roundLimit || 1) + ' 栋。',
        '只看楼尾最后一句在 ' + (cfg.lookbackHours || '—') + ' 小时内的楼（含边界）。',
        '复读成立：最近两句来自不同账号、仅去首尾空白后原文相同；主评论也算第一句。',
        '「哈哈哈哈」等常见反应需最近三句相同且来自三个不同账号连续复读。',
        '专用账号已参与、已发送或待确认的楼跳过；不同主楼下的相同原文互不影响。',
        '实际提及、针对个人的辱骂、骚扰和围攻一律跳过；发送文本保留原句用字和标点。',
      ]
      return h(Section, { title: '规则摘要' }, h('ul', { 'data-rp-rules': '' }, lines.map((line, index) => h('li', { key: index }, line))))
    }

    /** 页签 id → 页组件；新增页签时只改这一处和渲染函数。 */
    const TAB_PANELS = { run: RunTab, search: SearchTab, quota: QuotaTab, account: AccountTab }

    function RepeatSection() {
      const [st, setSt, fails, refresh] = useStatus()
      const [tab, setTab] = React.useState('run')
      const [optim, setOptim] = React.useState({})
      const [msg, setMsg] = React.useState(null)

      const patch = async (body, what, tabId) => {
        setOptim(old => ({ ...old, ...body }))
        setMsg({ tone: '', text: (what || '设置') + '：保存中…', tab: tabId })
        try {
          const r = await jpost('/config', body)
          if (r && r.ok) {
            setSt(old => old ? { ...old, config: r.config } : old)
            setMsg({ tone: 'good', text: (what || '设置') + '：已保存', tab: tabId })
            // 工作区等设置保存后立刻重查会话范围：标签显隐要马上正确，不等 15 秒轮询。
            try { bumpScope() } catch { /* 没有探针时忽略 */ }
          } else {
            setMsg({ tone: 'warn', text: (what || '设置') + '：' + ((r && r.error) || '保存失败'), tab: tabId })
          }
        } catch (e) {
          setMsg({ tone: 'warn', text: (what || '设置') + '：' + String(e && e.message ? e.message : e), tab: tabId })
        } finally {
          setOptim({})
        }
      }

      const ready = st && st.ok === true
      let body = null
      if (st === null) {
        body = h('p', { 'data-rp-note': '' }, '正在读取插件状态…')
      } else if (!ready) {
        body = h('p', { 'data-rp-msg': '', 'data-tone': 'warn' }, '插件状态读取失败；请确认插件已加载并重启 DSH。')
      } else {
        const Panel = TAB_PANELS[tab] || RunTab
        body = h(Panel, { st, setSt, patch, optim, refresh, msg: msg && msg.tab === tab ? msg : null })
      }
      return h(SettingsShell, {
        tab,
        onTab: setTab,
        note: fails > 0 ? '读取状态失败 ' + fails + ' 次，正在自动重试…' : '',
        children: body,
      })
    }

    const apply = (ctx) => {
      const style = document.createElement('style')
      style.setAttribute('data-plugin-css', 'dsh-6657-repeat')
      style.textContent = CSS
      document.head.appendChild(style)
      if (typeof ctx.effect === 'function') {
        ctx.effect(() => () => style.remove(), '6657-repeat: 设置页样式')
      }

      // 窗口回到前台就重查「这个会话在哪个工作区」：用户在设置里改了工作区后，
      // 不用刷新整页，切回来一会儿标签就跟着显隐。
      const bumpOnFocus = () => { try { bumpScope() } catch { /* 忽略 */ } }
      const bumpOnVisible = () => { if (!document.hidden) bumpOnFocus() }
      if (typeof window !== 'undefined' && typeof window.addEventListener === 'function'
        && typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
        window.addEventListener('focus', bumpOnFocus)
        document.addEventListener('visibilitychange', bumpOnVisible)
        if (typeof ctx.effect === 'function') {
          ctx.effect(() => () => {
            window.removeEventListener('focus', bumpOnFocus)
            document.removeEventListener('visibilitychange', bumpOnVisible)
          }, '6657-repeat: 工作区缓存失效')
        }
      }

      const slots = ctx.slots || (typeof ctx.get === 'function' ? ctx.get('slots') : undefined)
      if (!slots || typeof slots.inject !== 'function') return
      slots.inject('settings.section', () => slots.register({
        name: 'settings.section',
        id: '6657-repeat',
        order: 30,
        label: '自动跟楼',
      }, RepeatSection))

      // ⭐ 会话标签「跟楼记录」必须按当前会话的工作区动态注册/撤销：
      //    conversation.view 是 list 槽，壳子会给每个注册项画标签，**没有按会话隐藏的开关**。
      //    所以往每个会话都渲染的 composer 左边栏塞一个隐藏探针拿 sessionId，
      //    让宿主（GET /session-scope）回答「这个会话在不在设置的工作区里」：
      //      是 ⇒ 注册「跟楼记录」；不是 ⇒ 撤销。recordsWorkspace 留空时同样不注册。
      //    多标签/多窗口会同时挂着多个探针，因此用「处于目标工作区的 sessionId 集合」记账：
      //    集合非空才注册、清空才撤销；单个探针卸载只移除自己，不能覆盖别的会话的状态。
      try {
        const inScopeSessions = new Set()
        let viewOff = null
        let viewSlotReady = false
        const dropView = () => {
          if (!viewOff) return
          try { viewOff() } catch { /* 已经撤过了 */ }
          viewOff = null
        }
        const ensureView = () => {
          if (viewOff || !viewSlotReady) return
          try {
            viewOff = slots.register({
              name: 'conversation.view',
              id: '6657-repeat-records',
              order: 60,
              label: '跟楼记录',
              scope: 'session',
            }, () => h(RecordsTab))
          } catch { viewOff = null }
        }
        /** 集合是注册/撤销的唯一依据：还有别的会话匹配时不能因为一个探针的变化撤掉标签。 */
        const syncView = () => {
          if (inScopeSessions.size === 0) { dropView(); return }
          ensureView()
        }
        const markInScope = (sid) => {
          if (!sid) return
          inScopeSessions.add(sid)
          syncView()
        }
        const markOutOfScope = (sid) => {
          inScopeSessions.delete(sid)
          syncView()
        }
        // 槽位就绪之前 register 会被拒；inject 的回调就是「槽位已经在了」的信号。
        slots.inject('conversation.view', () => {
          viewSlotReady = true
          if (inScopeSessions.size > 0) ensureView()   // 探针比槽位先跑完时补一次
          return () => { viewSlotReady = false; dropView() }
        })
        const ScopeProbe = ({ sessionId }) => {
          const [nonce, setNonce] = React.useState(0)
          // 设置保存 / 窗口回前台 / 15 秒兜底轮询都会 bumpScope ⇒ 重查一次。
          React.useEffect(() => {
            const fn = () => setNonce((value) => value + 1)
            scopeSubs.add(fn)
            return () => { scopeSubs.delete(fn) }
          }, [])
          React.useEffect(() => {
            const timer = setInterval(() => bumpScope(), 15_000)
            timer.unref?.()
            return () => clearInterval(timer)
          }, [])
          React.useEffect(() => {
            const sid = String(sessionId || '')
            // 拿不到 sessionId（槽位没给 / 老版本）：不注册标签，避免在没有工作区概念时乱显示。
            if (!sid) return () => {}
            const hit = scopeCache.get(sid)
            if (hit && Date.now() - hit.at < SCOPE_TTL) {
              if (hit.match) markInScope(sid); else markOutOfScope(sid)
              // 探针卸载（切到别的会话/别的面板）只移除自己；别的会话仍匹配时标签继续存在。
              return () => markOutOfScope(sid)
            }
            // 没缓存 / 缓存过期：先把本会话移出集合（宁可晚一帧出现，也别让标签落错会话），再问宿主。
            markOutOfScope(sid)
            let alive = true
            jget('/session-scope?session=' + encodeURIComponent(sid))
              .then((result) => {
                if (!alive) return
                // 宿主正常应答才算数；scope 为空表示设置里没选展示工作区，此时也不注册标签
                // （契约 §9：recordsWorkspace 非空且会话在该工作区里才显示）。
                const match = Boolean(result && result.ok === true && result.scope && result.match)
                scopeCache.set(sid, { match, at: Date.now() })
                if (match) markInScope(sid); else markOutOfScope(sid)
              })
              .catch(() => {
                if (alive) markOutOfScope(sid)
              })
            return () => { alive = false; markOutOfScope(sid) }
          }, [sessionId, nonce])
          return h('span', { 'data-rp-scope-probe': '', style: { display: 'none' } })
        }
        slots.inject('conversation.input.left', () => slots.register({
          name: 'conversation.input.left',
          id: '6657-repeat-scope',
          order: 5,
        }, (props) => h(ScopeProbe, props || {})))
      } catch {
        // 没有这些槽位就算了：设置页「运行」页的记录入口仍然可用。
      }
    }

    return {
      inject: ['slots'],
      apply,
      // 离线渲染测试入口：纯展示组件与纯函数，不含业务状态。
      __test: {
        fmtTime, nextCheckText, mismatchGuide, ResultsSection, RulesSection, SettingsShell,
        RunTab, SearchTab, QuotaTab, AccountTab, ModelSection, SampleResult, modelActualText, TAB_ITEMS,
        // 跟楼记录（#20）：记录视图与状态壳都是无 hooks 的受控组件，便于离线断言。
        RecordsTab, RecordsSection, RecordsView, RecordsPanel, RecordRound, skipCountsText, RECORD_FILTERS,
      },
    }
  },
})
