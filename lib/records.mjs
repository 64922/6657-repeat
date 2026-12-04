// 跟楼记录（公开版契约 §9）。
//
// 为什么独立于 state.json：记录是只读历史，体量随轮次增长，而 state.json 承载
// 额度、待确认、去重等可写事实。拆成独立文件后，任何一次记录写入失败都只记 warn，
// 不会污染额度与发送结果（engine 在轮次收尾时容错调用这里）。
//
// 文件格式固定为 `{ version, rounds }`，rounds 新到旧、最多 50 轮；写入用
// home.mjs 的临时文件 + rename 原子替换，避免进程被杀时留下截断 JSON。
// 读取侧对旧/坏值做规范化（缺字段给默认、非法枚举收敛），坏记录不能把设置页打挂。

import { join } from 'node:path'
import { SKIP_KEYS } from './coverage.mjs'
import { readJson, writeJsonAtomic } from './home.mjs'

export const RECORDS_FILE_NAME = 'records.json'
export const RECORDS_VERSION = 1
export const RECORDS_LIMIT = 50
export const DEFAULT_RECORDS_LIMIT = 20

const MODES = new Set(['readonly', 'auto'])
const OUTCOMES = new Set(['would', 'chosen', 'none', 'quota', 'error'])
const SEND_STATUSES = new Set(['sent', 'unknown', 'failed'])
const CANDIDATE_STATUSES = new Set(['candidate', 'sent', 'pending', 'failed', 'skipped'])
const DECISIONS = new Set(['follow', 'skip'])
const VIDEO_STATUSES = new Set(['ok', 'short', 'error', 'incomplete', 'empty'])
const CONTEXT_LIMIT = 5
const CONTEXT_TEXT_LIMIT = 500
const EVIDENCE_LIMIT = 5

const text = (value) => (typeof value === 'string' ? value : null)
const time = (value) => {
  if (value === null || value === undefined || value === '') return null
  const number = Number(value)
  return Number.isFinite(number) ? number : null
}
const count = (value) => {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : 0
}

/** `$DSH_HOME/6657-repeat/records.json`；家目录由 pluginHome 解析后传入 dir。 */
export function recordsFile(dir) {
  return join(dir, RECORDS_FILE_NAME)
}

/** limit 只影响展示条数：1–50 收敛，非法值回默认 20（不值得让整张页面因此报错）。 */
export function normalizeLimit(value) {
  const number = Math.trunc(Number(value))
  if (!Number.isFinite(number)) return DEFAULT_RECORDS_LIMIT
  return Math.min(RECORDS_LIMIT, Math.max(1, number))
}

/**
 * 回执 rpid：只用于展示「回复 ID 有时」。数字按正整数收；字符串原样保留（追溯真实回执，
 * 不在这里猜平台格式），但空串与 0 视为没有 ID。
 */
function normalizeRpid(value) {
  if (value === null || value === undefined) return null
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? String(value) : null
  const raw = String(value).trim()
  return raw === '' || raw === '0' ? null : raw
}

function normalizeError(value) {
  if (!value || typeof value !== 'object') return null
  const error = {
    kind: text(value.kind) ?? 'unknown',
    code: value.code ?? null,
    message: text(value.message) ?? '',
    at: time(value.at),
  }
  const retryAfterMs = time(value.retryAfterMs)
  if (retryAfterMs !== null && retryAfterMs > 0) error.retryAfterMs = retryAfterMs
  return error
}

function normalizeContext(value) {
  if (!Array.isArray(value)) return []
  const context = []
  for (const entry of value) {
    if (!entry || typeof entry !== 'object') continue
    context.push({
      author: text(entry.author) ?? '',
      // 与契约 §5 的 context 同一截断口径，避免坏输入把文件撑大。
      text: (text(entry.text) ?? '').slice(0, CONTEXT_TEXT_LIMIT),
      at: time(entry.at),
    })
    if (context.length >= CONTEXT_LIMIT) break
  }
  return context
}

function normalizeEvidence(value) {
  if (!Array.isArray(value)) return []
  return value
    .filter((item) => typeof item === 'string' && item.trim())
    .slice(0, EVIDENCE_LIMIT)
}

function normalizeSkipCounts(value) {
  const source = value && typeof value === 'object' ? value : {}
  const counts = {}
  for (const key of SKIP_KEYS) counts[key] = count(source[key])
  return counts
}

function normalizePerVideo(value) {
  if (!Array.isArray(value)) return []
  const rows = []
  for (const item of value) {
    if (!item || typeof item !== 'object') continue
    const bvid = text(item.bvid)
    if (!bvid) continue
    rows.push({
      bvid,
      title: text(item.title) ?? '',
      target: count(item.target),
      read: count(item.read),
      status: VIDEO_STATUSES.has(item.status) ? item.status : 'ok',
    })
  }
  return rows
}

function normalizeExamined(value) {
  const source = value && typeof value === 'object' ? value : {}
  return {
    videos: count(source.videos),
    roots: count(source.roots),
    threads: count(source.threads),
    candidates: count(source.candidates),
    perVideo: normalizePerVideo(source.perVideo),
  }
}

/** 候选状态：有回执时按回执（unknown → 待确认），否则用轮内状态，缺省按是否选中推断。 */
const SEND_TO_CANDIDATE = { sent: 'sent', unknown: 'pending', failed: 'failed' }

function normalizeCandidate(raw, fallbackBvid) {
  if (!raw || typeof raw !== 'object') return null
  const bvid = text(raw.bvid) ?? fallbackBvid
  const rootId = raw.rootId === null || raw.rootId === undefined ? null : String(raw.rootId)
  if (!bvid || !rootId) return null
  const selected = raw.selected === true
  const status = CANDIDATE_STATUSES.has(raw.status) ? raw.status : (selected ? 'candidate' : 'skipped')
  return {
    bvid,
    rootId,
    link: text(raw.link) ?? '',
    text: text(raw.text) ?? '',
    rootText: text(raw.rootText) ?? '',
    context: normalizeContext(raw.context),
    lastAt: time(raw.lastAt),
    author: text(raw.author) ?? '',
    decision: DECISIONS.has(raw.decision) ? raw.decision : 'skip',
    selected,
    place: count(raw.place),
    status,
    reason: text(raw.reason) ?? '',
    evidence: normalizeEvidence(raw.evidence),
    rpid: normalizeRpid(raw.rpid),
  }
}

function normalizeGroup(raw) {
  if (!raw || typeof raw !== 'object') return null
  const bvid = text(raw.bvid)
  if (!bvid) return null
  const rounds = []
  for (const item of (Array.isArray(raw.rounds) ? raw.rounds : [])) {
    const candidate = normalizeCandidate(item, bvid)
    if (candidate) rounds.push(candidate)
  }
  return {
    bvid,
    title: text(raw.title) ?? '',
    target: count(raw.target),
    read: count(raw.read),
    status: VIDEO_STATUSES.has(raw.status) ? raw.status : 'ok',
    rounds,
  }
}

function normalizeSend(raw) {
  if (!raw || typeof raw !== 'object') return null
  const bvid = text(raw.bvid)
  const rootId = raw.rootId === null || raw.rootId === undefined ? null : String(raw.rootId)
  if (!bvid || !rootId || !SEND_STATUSES.has(raw.status)) return null
  return {
    bvid,
    rootId,
    status: raw.status,
    rpid: normalizeRpid(raw.rpid),
    at: time(raw.at),
    error: normalizeError(raw.error),
  }
}

function normalizeNotSelected(raw) {
  if (!raw || typeof raw !== 'object') return null
  const bvid = text(raw.bvid)
  const rootId = raw.rootId === null || raw.rootId === undefined ? null : String(raw.rootId)
  if (!bvid || !rootId) return null
  return { bvid, rootId, reason: text(raw.reason) ?? '' }
}

/** 单轮规范化：id/开始时间缺失的记录无法排序，直接丢弃；其余字段给安全默认值。 */
function normalizeRound(raw) {
  if (!raw || typeof raw !== 'object') return null
  const startedAt = time(raw.startedAt)
  if (startedAt === null) return null
  const mode = MODES.has(raw.mode) ? raw.mode : 'readonly'
  const finishedAt = time(raw.finishedAt)
  const groups = []
  for (const item of (Array.isArray(raw.groups) ? raw.groups : [])) {
    const group = normalizeGroup(item)
    if (group) groups.push(group)
  }
  const sends = []
  for (const item of (Array.isArray(raw.sends) ? raw.sends : [])) {
    const send = normalizeSend(item)
    if (send) sends.push(send)
  }
  const notSelected = []
  for (const item of (Array.isArray(raw.notSelected) ? raw.notSelected : [])) {
    const entry = normalizeNotSelected(item)
    if (entry) notSelected.push(entry)
  }
  return {
    id: text(raw.id) ?? `${startedAt}-${mode}`,
    mode,
    startedAt,
    finishedAt: finishedAt ?? startedAt,
    outcome: OUTCOMES.has(raw.outcome) ? raw.outcome : 'error',
    reason: text(raw.reason) ?? '',
    error: normalizeError(raw.error),
    examined: normalizeExamined(raw.examined),
    groups,
    skipCounts: normalizeSkipCounts(raw.skipCounts),
    sends,
    notSelected,
  }
}

/**
 * 录制一轮的候选：`evaluated` 是「通过硬规则并进入判读」的全部楼，
 * `picks` 给出本轮选中集合，`sends` 覆盖逐栋回执（unknown 在记录里叫 pending）。
 */
function buildCandidate(record, { selected, send }) {
  return {
    bvid: record.bvid,
    rootId: record.rootId,
    link: record.link,
    text: record.text,
    rootText: record.rootText,
    context: record.context,
    lastAt: record.lastAt,
    author: record.author,
    decision: record.decision,
    selected,
    place: record.place,
    // 回执优先级最高：发送循环可能把候选状态从 candidate 改成 sent/pending/failed。
    status: send ? SEND_TO_CANDIDATE[send.status] : record.status,
    reason: record.reason,
    evidence: record.evidence,
    rpid: send ? send.rpid : null,
  }
}

function buildGroups(result) {
  const cellOf = (item) => `${item?.bvid ?? ''}:${item?.rootId ?? ''}`
  const evaluated = Array.isArray(result.evaluated) ? result.evaluated : []
  const picks = Array.isArray(result.picks) ? result.picks : []
  const sends = Array.isArray(result.sends) ? result.sends : []
  const selectedKeys = new Set(picks.map(cellOf))
  const sendByKey = new Map(sends.map((send) => [cellOf(send), send]))
  const perVideo = Array.isArray(result.examined?.perVideo) ? result.examined.perVideo : []

  // 组序沿用本轮覆盖顺序（perVideo），候选按轮内判读顺序落进各自视频组。
  const groups = []
  const byBvid = new Map()
  const ensure = (bvid, source = {}) => {
    let group = byBvid.get(bvid)
    if (!group) {
      group = {
        bvid,
        title: text(source.title) ?? '',
        target: source.target ?? 0,
        read: source.read ?? 0,
        status: source.status ?? 'ok',
        rounds: [],
      }
      byBvid.set(bvid, group)
      groups.push(group)
    }
    return group
  }
  for (const video of perVideo) {
    if (video && text(video.bvid)) ensure(video.bvid, video)
  }
  for (const record of evaluated) {
    if (!record || !text(record.bvid)) continue
    // evaluated 在错误中断的轮次里可能没有对应覆盖行，兜底补一个只有候选的组。
    ensure(record.bvid).rounds.push(buildCandidate(record, {
      selected: selectedKeys.has(cellOf(record)),
      send: sendByKey.get(cellOf(record)),
    }))
  }
  return groups
}

/** `runRound`/engine 的最终结果 → 契约 §9 的 RoundRecord（不修改入参）。 */
export function buildRoundRecord(result) {
  const source = result && typeof result === 'object' ? result : {}
  const startedAt = time(source.startedAt) ?? 0
  const mode = MODES.has(source.mode) ? source.mode : 'readonly'
  return normalizeRound({
    id: `${startedAt}-${mode}`,
    mode,
    startedAt,
    finishedAt: time(source.finishedAt) ?? startedAt,
    outcome: source.outcome,
    reason: source.reason,
    error: source.error,
    examined: source.examined,
    groups: buildGroups(source),
    skipCounts: source.skipCounts,
    sends: source.sends,
    notSelected: source.notSelected,
  })
}

/** 读全部轮次（规范化后新到旧）；文件缺失/损坏视为空记录，不阻塞启动。 */
function loadRounds(file) {
  const raw = readJson(file, null)
  const list = raw && typeof raw === 'object' && Array.isArray(raw.rounds) ? raw.rounds : []
  const rounds = []
  for (const item of list) {
    const round = normalizeRound(item)
    if (round) rounds.push(round)
  }
  return rounds.sort((a, b) => b.startedAt - a.startedAt)
}

/** `GET /records` 的处理器数据：{ total, rounds }，新到旧并按 limit 截断。 */
export function readRecords(file, { limit = DEFAULT_RECORDS_LIMIT } = {}) {
  const rounds = loadRounds(file)
  return { total: rounds.length, rounds: rounds.slice(0, normalizeLimit(limit)) }
}

/**
 * 追加一轮：与已有记录合并、按开始时间新到旧排序并裁到 50 轮后原子写。
 * 写失败直接抛出，由调用方（engine）决定只记 warn——记录不能影响轮次结果。
 */
export function appendRoundRecord(file, result, { limit = RECORDS_LIMIT } = {}) {
  const record = buildRoundRecord(result)
  const cap = Math.min(RECORDS_LIMIT, Math.max(1, Math.trunc(Number(limit)) || RECORDS_LIMIT))
  const rounds = [record, ...loadRounds(file)]
    .sort((a, b) => b.startedAt - a.startedAt)
    .slice(0, cap)
  writeJsonAtomic(file, { version: RECORDS_VERSION, rounds })
  return record
}

/**
 * 待确认核实成功后回写历史（#7/#20 交叉）：把对应轮次、对应楼（bvid+rootId）的
 * pending 候选改成 sent，并同步该轮 sends 的 rpid 与确认时间。
 *
 * 记录只是只读历史：找不到对应轮次/候选时静默返回 false，不影响核实结果；
 * 文件读写失败直接抛出，由调用方（pending 的确认回调）记 warn。
 */
export function confirmRecordRound({ dir, bvid, rootId, rpid = null, at = null } = {}) {
  const bvidText = text(bvid)
  const rootText = rootId === null || rootId === undefined ? null : String(rootId)
  if (!dir || !bvidText || !rootText) return false
  const file = recordsFile(dir)
  const rounds = loadRounds(file)
  const sameCell = (item) =>
    String(item?.bvid ?? '') === bvidText && String(item?.rootId ?? '') === rootText

  for (const round of rounds) {
    let candidate = null
    for (const group of round.groups) {
      candidate = group.rounds.find((item) => sameCell(item) && item.status === 'pending') ?? null
      if (candidate) break
    }
    if (!candidate) continue
    candidate.status = 'sent'
    candidate.rpid = normalizeRpid(rpid)
    // 逐栋回执与候选共用同一栋楼：确认时间用回复时间（拿不到就保留原发送时间）。
    const send = round.sends.find(sameCell)
    if (send) {
      send.status = 'sent'
      send.rpid = candidate.rpid
      send.at = time(at) ?? send.at
    }
    writeJsonAtomic(file, { version: RECORDS_VERSION, rounds })
    return true
  }
  return false
}

/** /status 的 records 摘要（契约 §10）：只暴露总数与最新一轮，不重复整份历史。 */
export function recordsSummary(file) {
  const rounds = loadRounds(file)
  const latest = rounds[0] ?? null
  return {
    total: rounds.length,
    latestId: latest ? latest.id : null,
    latestAt: latest ? latest.finishedAt : null,
  }
}

/** 工作区路径归一：正反斜杠、大小写、尾部斜杠都不应造成「明明在同一个工作区却不显示」。 */
export function normalizeWorkspacePath(value) {
  return String(value ?? '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

/**
 * 会话是否属于「跟楼记录展示工作区」。
 *
 * 宿主壳没有「按会话隐藏 conversation.view」的开关（参考实现已验证），所以客户端用一个
 * 隐藏探针把 sessionId 交给这里判断：`match=true` 才注册「跟楼记录」标签，否则撤销。
 * 语义按契约 §9：没配工作区 ⇒ 不注册（match=true 只是让探针知道「不算不匹配」，客户端
 * 自己还会看 recordsWorkspace 是否为空）；配了 ⇒ 只有会话所属工作区路径规范化后相等才匹配。
 * 取不到 workspaceRegistry 时列表为空 ⇒ 一律不匹配（宁可不显示，也别在别的会话上乱显示）。
 */
export function sessionScope({ scope, session, workspaces } = {}) {
  const want = normalizeWorkspacePath(scope)
  const sid = String(session ?? '').trim()
  const list = Array.isArray(workspaces) ? workspaces : []
  const hit = list.find((workspace) => {
    const sessionIds = Array.isArray(workspace?.sessionIds) ? workspace.sessionIds : []
    return sessionIds.some((id) => String(id) === sid)
  }) ?? null
  const workspace = hit
    ? { path: String(hit.path ?? ''), name: String(hit.name ?? hit.title ?? '') }
    : null
  // 只回消费方实际使用的字段：client 只用 ok/scope/match，workspace 供设置页/诊断说明
  // 「这个会话现在在哪个工作区」；sessionId 本身由请求方提供，不需要回传。
  return {
    ok: true,
    scope: want,
    workspace,
    match: Boolean(!want || (sid && workspace && normalizeWorkspacePath(workspace.path) === want)),
  }
}
