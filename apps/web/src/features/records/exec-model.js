// 远程执行页模型：把各节点的 shell 审计合成「发起方 → 目标」卡片，卡里一行是一次操作，纯函数无副作用。
// 同一次操作在发起端（direction=out）和目标端（direction=in）各记一份，按编号合并、字段互补；
// 只有一端的记录照常展示，缺的字段留空。页面不展示原始事件名和会话编号，文案都在这里转成中文。

/** 同一发起方对同一目标的操作，相隔不超过这么久就放在一张卡里。 */
const GAP_MS = 5 * 60000
/** 同一次拒绝在两端各记一条，时间相差不超过这么久。 */
const TWIN_MS = 10000

const REASON_TEXT = {
  signaled: '被系统终止',
  timeout: '执行超时',
  canceled: '已取消',
  killed: '被终止',
  'killed-by-operator': '手动终止',
  'kill-skipped-invalid-target': '终止目标无效，已跳过',
  shutdown: '服务关闭',
  disconnected: '连接中断',
  'master-died': '连接中断',
  'lease-orphan': '连接已经结束',
  orphaned: '进程已经不在',
  'transport-error': '命令没有发出',
  'master-failed': '登录失败',
  'handshake-failed': '登录失败',
  'never-connected': '一直没有连上',
  idle: '空闲超时',
  expired: '到期结束',
  'max-duration': '超过时长上限',
  'max-sessions': '会话数已达上限',
  revoked: '授权被撤销',
  'grant-revoked': '授权被撤销',
  'not-enabled': '目标没有开启远程执行',
  'not-granted': '没有授权',
  'user-mismatch': '授权的账号不是服务账号',
  'signing-failed': '证书签发失败',
  'peer-unreachable': '目标节点连不上',
  'peer-error': '目标节点出错',
  'http-error': '目标节点出错',
  'unknown-session': '会话不存在',
  'session-unregistered': '证书没有登记',
  'session-used': '证书已经用过',
  'terminal-only': '证书只能用来打开终端',
  'lease-invalid': '连接无效',
  'lease-no-command': '没有要执行的命令',
  'lease-bad-header': '命令格式不对',
  'lease-no-sshd': '无法核实来源连接',
  'lease-conn-mismatch': '证书不属于这条连接',
  'lease-seq-reused': '命令重复发送',
}
/** 命令自己报错退出时，能从错误码看出原因的几种。 */
const EXIT_TEXT = { 124: '执行超时', 126: '无法执行', 127: '找不到命令', 130: '被中断', 137: '被强制终止', 143: '被终止' }
/** 传文件的报错是一句英文，认得出原因的写成日常说法，原话留在详情里。 */
const TRANSFER_TEXT = [
  [/no such file|enoent/i, '文件或目录不存在'],
  [/permission denied|operation not permitted|eacces|eperm/i, '没有读写权限'],
  [/no space left|enospc|disk quota/i, '磁盘空间不够'],
  [/must be a regular file|is a directory|eisdir/i, '不是一个文件'],
  [/timed out/i, '传输超时'],
  [/unreachable/i, '目标节点连不上'],
  [/limit reached/i, '会话数已达上限'],
  [/not allowlisted|not granted/i, '没有授权'],
  [/disconnected|exit code 255/i, '连接中断'],
  [/exit code 70|size mismatch|mesh-size/i, '没有传完整'],
]
const transferText = (error) => TRANSFER_TEXT.find(([pattern]) => pattern.test(error))?.[1] ?? '传输失败'
/** 发起端的原因代码是大写加下划线，目标端是小写加连字符，算同一个。 */
const codeOf = (r) =>
  String(r ?? '')
    .toLowerCase()
    .replaceAll('_', '-')
export const reasonText = (r) => (r ? (REASON_TEXT[codeOf(r)] ?? String(r)) : '')

// 命令开头的准备动作：切目录、建目录、导出变量、开关选项、加载环境、等待、打印标题和注释，看不出这条命令要做什么。
const PREPARE = /^(?:#|(?:cd|pushd|mkdir|export|unset|set|shopt|umask|source|\.|sleep|echo|printf|date|true|:)(?=\s|$))/
const ASSIGN = String.raw`[A-Za-z_]\w*=(?:"(?:[^"\\]|\\.)*"|'[^']*'|\$\([^()]*\)|\$(?!\()|[^\s"'$])*`
const ONLY_ASSIGN = new RegExp(`^(?:${ASSIGN}(?:\\s+|$))+$`)
const LEADING_ASSIGN = new RegExp(`^(?:${ASSIGN}\\s+)+`)
const SHELL_WRAP = /^(?:\S*\/)?(?:ba|z|da)?sh\s+(?:-[a-z]*\s+)*-[a-z]*c\s+(['"])([\s\S]+)\1$/

/** 按 ; && 和换行切开最外层的语句，引号、括号和注释里的不算。给出每一句的起止位置。 */
function* statements(text) {
  let [start, depth, quote] = [0, 0, '']
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (c === '\\' && quote !== "'") i++
    else if (quote) quote = c === quote ? '' : quote
    else if (c === '"' || c === "'" || c === '`') quote = c
    else if (c === '(' || c === '{') depth++
    else if (c === ')' || c === '}') depth--
    else if (c === '#' && (i === 0 || /\s/.test(text[i - 1]))) {
      const end = text.indexOf('\n', i)
      i = (end < 0 ? text.length : end) - 1
    } else if (depth <= 0 && (c === ';' || c === '\n' || (c === '&' && text[i + 1] === '&'))) {
      yield [start, i]
      if (c === '&') i++
      start = i + 1
    }
  }
  yield [start, text.length]
}

/** 命令里真正做事的那一行：略过开头的准备动作，后面还有别的行时以「…」结尾；整条都是准备动作时写它的第一行。 */
export function commandGist(command) {
  const text = String(command ?? '').trim()
  const [, quote, inner] = SHELL_WRAP.exec(text) ?? []
  if (inner && !inner.includes(quote)) return commandGist(inner)
  let from = 0
  for (const [start, end] of statements(text)) {
    const part = text.slice(start, end).trim()
    if (!part || PREPARE.test(part) || ONLY_ASSIGN.test(part)) continue
    from = start
    break
  }
  const [line, ...rest] = text.slice(from).trim().replace(LEADING_ASSIGN, '').split('\n')
  return rest.length ? `${line.trimEnd()} …` : line
}

/** 'node/agent' → {node, agent, operator}；'<node>/@operator' 是管理员。 */
export function party(ref) {
  const s = typeof ref === 'string' ? ref : ''
  const i = s.indexOf('/')
  const agent = s.slice(i + 1)
  return { node: i >= 0 ? s.slice(0, i) : '', agent, operator: agent === '@operator' }
}

const ms = (v) => {
  const t = typeof v === 'number' ? v : Date.parse(v)
  return Number.isFinite(t) ? t : null
}
const span = (startedAt, endedAt) => (ms(startedAt) === null || ms(endedAt) === null ? null : Math.max(0, ms(endedAt) - ms(startedAt)))
const first = (...values) => values.find((v) => v !== undefined && v !== null && v !== '')
const nodeOf = (m) => m.nodeId ?? m.alias ?? ''
const fileName = (path) =>
  String(path ?? '')
    .split('/')
    .filter(Boolean)
    .pop()
const folder = (path) => String(path ?? '').replace(/(?<=.)\/[^/]*$/, '')

/** 全部审计按时间排好，标上记录它的节点和操作的目标节点；同一节点重复写的只留一条。 */
function collect(meshes) {
  const seen = new Set()
  const events = []
  for (const m of meshes ?? []) {
    if (!m?.ok) continue
    const recorder = nodeOf(m)
    for (const e of m.result?.audit ?? []) {
      if (!e?.event) continue
      const id = e.event === 'transfer' ? e.transferId : e.sessionId
      const once = `${recorder}|${e.event}|${e.direction}|${id}`
      if (id && seen.has(once)) continue
      seen.add(once)
      events.push({ ...e, recorder, node: e.direction === 'in' ? recorder : (e.target?.nodeId ?? e.node) })
    }
  }
  return events.sort((a, b) => (ms(a.at) ?? 0) - (ms(b.at) ?? 0))
}

const ENDS = new Set(['kill', 'expired', 'aborted', 'grant-revoked', 'lease-end'])
const NOT_CONNECTED = new Set(['master-failed', 'handshake-failed', 'never-connected'])
const reasonOf = (e) => e?.exitReason ?? e?.reason
/** 共用连接上的命令，编号是「连接编号~序号」；终端和本机命令自成一条。 */
const linkOf = (id) => String(id).split('~')[0]

/** 审计 → 操作：events 是它自己的记录，link 是它所在连接的全部记录。 */
function operations(events) {
  const links = new Map()
  for (const e of events) {
    if (!e.sessionId) continue
    const id = linkOf(e.sessionId)
    links.set(id, links.get(id) ?? [])
    links.get(id).push(e)
  }
  const rows = new Map()
  const add = (key, type, e) => {
    if (!rows.has(key)) rows.set(key, { key, type, events: [], link: links.get(linkOf(e.sessionId)) ?? [] })
    const row = rows.get(key)
    // 传文件背后也是一条命令，只当作传文件展示
    if (type === 'transfer') row.type = type
    row.events.push(e)
    return row
  }
  const denied = []
  for (const e of events) {
    if (e.event === 'transfer') add(e.sessionId ?? `transfer:${e.transferId}`, 'transfer', e)
    else if (e.event === 'exec-requested' || e.event === 'exec-finished') add(e.sessionId, 'exec', e)
    else if (e.event === 'session-start' || e.event === 'session-end' || (e.event === 'certify' && e.target?.mode === 'pty')) add(e.sessionId, 'terminal', e)
    else if (e.event === 'deny') {
      const twin = denied.find(({ events: [d, other] }) => {
        const same = d.from === e.from && codeOf(d.reason) === codeOf(e.reason)
        return !other && same && d.direction !== e.direction && span(d.at, e.at) < TWIN_MS
      })
      if (twin) twin.events.push(e)
      else denied.push(add(`deny:${e.recorder}:${e.direction}:${e.at}`, 'deny', e))
    }
  }
  for (const e of events) {
    if (!ENDS.has(e.event)) continue
    if (rows.has(e.sessionId)) rows.get(e.sessionId).events.push(e)
    else if (NOT_CONNECTED.has(reasonOf(e))) add(`connect:${linkOf(e.sessionId)}`, 'connect', e)
  }
  return [...rows.values()]
}

const DESCRIBE = {
  exec({ events }, running) {
    const done = events.filter((e) => e.event === 'exec-finished')
    const out = done.find((e) => e.direction === 'out')
    const inn = done.find((e) => e.direction === 'in')
    // 被终止的命令在目标端只有终止记录，没有结束记录
    const end = inn ?? out ?? events.find((e) => ENDS.has(e.event))
    const all = [inn, out, ...events]
    const startedAt = first(...all.map((e) => e?.startedAt), events[0].at)
    const endedAt = end ? first(inn?.endedAt, out?.endedAt, end.endedAt, end.at) : null
    const exitCode = first(inn?.remoteExitCode, out?.remoteExitCode) ?? null
    const status = end ? (exitCode === 0 ? 'ok' : 'failed') : running ? 'running' : 'unknown'
    const command = first(...all.map((e) => e?.command)) ?? null
    // 发起端知道是超时还是取消，它记的原因更准；命令自己退出的看错误码
    const reason = codeOf(first(reasonOf(out), reasonOf(end)))
    const why = reason && reason !== 'exited' ? reasonText(reason) : (EXIT_TEXT[exitCode] ?? '')
    return {
      status,
      title: commandGist(command) || '执行命令',
      command,
      startedAt,
      endedAt,
      errorCode: exitCode || null,
      reasonText: status === 'failed' ? why : '',
      durationMs: first(inn?.durationMs, out?.durationMs) ?? span(startedAt, endedAt),
      timings: out?.timings ?? null,
      error: out?.error ?? null,
    }
  },
  transfer({ events }) {
    const e = events.find((x) => x.event === 'transfer')
    const startedAt = e.startedAt ?? e.at
    const endedAt = e.endedAt ?? e.at
    const ok = e.outcome === 'ok'
    const pull = e.direction === 'pull'
    const error = String(e.error ?? '').trim()
    return {
      status: ok ? 'ok' : 'failed',
      title: `${pull ? '下载' : '上传'} ${fileName(e.remotePath) ?? fileName(e.localPath) ?? '文件'}`,
      startedAt,
      endedAt,
      reasonText: ok ? '' : e.outcome === 'aborted' ? reasonText('canceled') : transferText(error),
      durationMs: e.durationMs ?? span(startedAt, endedAt),
      // 取消和超时，原话没有更多内容
      error: /^Transfer (?:aborted|timed out)$/.test(error) ? null : error || null,
      transfer: {
        dir: pull ? 'pull' : 'push',
        folder: folder(e.remotePath),
        remotePath: e.remotePath ?? '',
        localPath: e.localPath ?? '',
        bytes: e.bytes ?? null,
      },
    }
  },
  terminal({ events }, running) {
    const end = events.find((e) => e.event === 'session-end') ?? events.find((e) => ENDS.has(e.event))
    const startedAt = first(...events.map((e) => e.startedAt), events[0].at)
    const endedAt = end ? (end.endedAt ?? end.at) : null
    const failed = NOT_CONNECTED.has(reasonOf(end))
    return {
      status: end ? (failed ? 'failed' : 'ok') : running ? 'running' : 'unknown',
      title: '打开终端',
      startedAt,
      endedAt,
      reasonText: failed ? reasonText(reasonOf(end)) : '',
      durationMs: span(startedAt, endedAt),
    }
  },
  /** 没连上，命令也就没有发出。 */
  connect({ events, link }) {
    const startedAt = first(...link.map((e) => (e.event === 'certify' ? e.at : null)), events[0].at)
    const endedAt = events[0].at
    return {
      status: 'failed',
      title: '建立连接',
      startedAt,
      endedAt,
      reasonText: reasonText(reasonOf(events[0])),
      durationMs: span(startedAt, endedAt),
      error: first(...events.map((e) => e.error)) ?? null,
    }
  },
  deny({ events }) {
    const [e] = events
    return {
      status: 'denied',
      title: e.target?.mode === 'pty' ? '请求打开终端' : e.target ? '请求执行命令' : e.from ? '请求终止会话' : '请求登录',
      startedAt: e.at,
      endedAt: null,
      reasonText: reasonText(reasonOf(e)),
      durationMs: null,
      error: first(...events.map((x) => x.error)) ?? null,
    }
  },
}

/** 操作 → 页面上的一行。发起方、账号和来源先看它自己的记录，没有再看所在连接的。 */
function describe(row, running) {
  const all = [...row.events, ...row.link]
  const pick = (read) => first(...all.map(read)) ?? ''
  const from = pick((e) => e.from)
  const { node: fromNode, agent, operator } = party(from)
  return {
    key: row.key,
    type: row.type,
    from,
    fromNode,
    agent,
    operator,
    node: pick((e) => e.node),
    unixUser: pick((e) => e.unixUser ?? e.target?.unixUser),
    remoteAddress: pick((e) => e.remoteAddress),
    ...DESCRIBE[row.type](row, running.has(row.key)),
  }
}

/** 各节点登记着的会话，标上登记它的节点。离线节点的是断线前留下的，不知道现在怎样，不算。 */
const registered = (meshes) =>
  (meshes ?? [])
    .filter((m) => m?.ok && m.sync?.online !== false)
    .flatMap((m) => (m.result?.sessions ?? []).filter((r) => r?.sessionId).map((r) => ({ ...r, recorder: nodeOf(m) })))

const pairOf = ({ from, node, unixUser }) => JSON.stringify([from, node, unixUser])
const latestFirst = (key) => (a, b) => (ms(b[key]) ?? 0) - (ms(a[key]) ?? 0)

/** 历史卡片：最近的在前，卡里的操作也是最近的在前。 */
export function buildHistory(meshes) {
  const running = new Set(registered(meshes).map((r) => r.sessionId))
  const rows = operations(collect(meshes)).map((row) => describe(row, running))
  const cards = []
  const latest = new Map()
  for (const row of rows.sort(latestFirst('startedAt')).reverse()) {
    const pair = pairOf(row)
    let card = latest.get(pair)
    if (!card || ms(row.startedAt) - ms(card.lastAt) > GAP_MS) {
      const { key, from, fromNode, agent, operator, node, unixUser, startedAt } = row
      card = { key, from, fromNode, agent, operator, node, unixUser, startedAt, lastAt: startedAt, actions: [] }
      latest.set(pair, card)
      cards.push(card)
    }
    card.actions.unshift(row)
    const at = row.endedAt ?? row.startedAt
    if (ms(at) > ms(card.lastAt)) card.lastAt = at
  }
  return cards.sort(latestFirst('lastAt'))
}

/** 正在执行的命令和打开着的终端，同一发起方到同一目标放一张卡；空闲的连接不算。每一条的内容从历史卡片 cards 里取。 */
export function buildLive(meshes, cards = []) {
  const running = cards.flatMap((card) => card.actions).filter((a) => a.status === 'running')
  const sessions = new Map()
  for (const r of registered(meshes)) {
    if (r.mode === 'exec-lease') continue
    const cur = sessions.get(r.sessionId) ?? { terminal: r.mode === 'pty', from: r.from, unixUser: r.unixUser, startedAt: r.startedAt }
    cur.node ??= r.target?.nodeId ?? r.target ?? r.recorder
    sessions.set(r.sessionId, cur)
  }
  const pairs = new Map()
  for (const { terminal, from, node, unixUser, startedAt } of sessions.values()) {
    const key = pairOf({ from, node, unixUser })
    const { node: fromNode, agent, operator } = party(from)
    const cur = pairs.get(key) ?? { key, from, fromNode, agent, operator, node, unixUser, startedAt, commands: 0, terminals: 0 }
    cur[terminal ? 'terminals' : 'commands']++
    if (ms(startedAt) < ms(cur.startedAt)) cur.startedAt = startedAt
    pairs.set(key, cur)
  }
  return [...pairs.values()].map((pair) => ({ ...pair, actions: running.filter((a) => pairOf(a) === pair.key) })).sort(latestFirst('startedAt'))
}

const keep = (test) => (cards) => cards.map((s) => ({ ...s, actions: s.actions.filter(test) })).filter((s) => s.actions.length)
/** 只留失败和被拦下的操作。 */
export const failedOnly = keep((a) => a.status === 'failed' || a.status === 'denied')
/** 只留已经结束的操作，正在进行的单独列在最上面。 */
export const settledOnly = keep((a) => a.status !== 'running')

const sameRun = (a, b) =>
  a.from === b.from &&
  a.node === b.node &&
  a.unixUser === b.unixUser &&
  a.actions.length === b.actions.length &&
  a.actions.every((x, i) => [x, b.actions[i]].every((y) => y.type === 'exec' && y.status === 'ok' && y.command === x.command))

/** 相邻的卡发起方、目标和命令都一样、又全部成功时折成一张。页面显示最近一次，runs 是每一次，最近的在前。 */
export function foldRepeats(cards) {
  const out = []
  for (const card of cards) {
    const last = out.at(-1)
    if (last && sameRun(last, card)) last.runs.push(card)
    else out.push({ ...card, runs: [card] })
  }
  return out
}
