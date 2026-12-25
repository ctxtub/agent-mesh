// 会话列表数据模型：
// 纯函数模块，将出站委派与入站任务归一为「Agent 间对话」的统一会话列表模型。
// 承担职责：出站与入站合并（对不上时各自成条）、标题与来源回退、父子委派指针、
// needsMe 判定、分组（需要你处理/今天/更早）、筛选参数与分页。

import { meshLabel, meshValue } from '../lib/api.js'
import { timeMs } from '../lib/format.js'
import { ASSISTANT, LOCAL_CALLER, OPERATOR } from '../lib/roles.js'
import { taskState } from '../lib/status.js'
import { isGenericStatusPhrase } from './transcript-model.js'

export { isGenericStatusPhrase }

/** 提取文本：接受 string、{text}、{parts:[{text}]} */
function extractText(v) {
  if (v == null) return ''
  if (typeof v === 'string') return v
  if (typeof v.text === 'string') return v.text
  if (Array.isArray(v.parts)) {
    return v.parts
      .map((p) => (p && typeof p === 'object' && typeof p.text === 'string' ? p.text : ''))
      .filter(Boolean)
      .join('\n')
  }
  return ''
}

/** 规范化节点名称：剥除 -primary 等内部后缀，呈现简短别名 */
export function cleanNode(node) {
  if (!node) return ''
  return String(node)
    .replace(/-primary$/, '')
    .trim()
}

/** 规范化发起方/调用方身份：绝不在界面暴露 local:<64hex> */
function cleanCaller(callerOrOwner, fallbackNode = '') {
  const fbNode = cleanNode(fallbackNode)
  if (!callerOrOwner) {
    return { agent: '调用方', node: fbNode || '' }
  }
  if (typeof callerOrOwner === 'object') {
    const rawAgent = callerOrOwner.agentId ?? callerOrOwner.alias ?? callerOrOwner.agent ?? ''
    const rawNode = callerOrOwner.alias ?? callerOrOwner.nodeId ?? fbNode ?? ''
    const isLocalHex = /^local:[0-9a-f]{16,}/i.test(rawAgent) || /^local:[0-9a-f]{16,}/i.test(rawNode)
    return {
      agent: isLocalHex ? LOCAL_CALLER : rawAgent || '调用方',
      node: isLocalHex ? fbNode || '' : cleanNode(rawNode),
    }
  }
  const s = String(callerOrOwner).trim()
  if (/^local:[0-9a-f]{16,}/i.test(s)) {
    return { agent: LOCAL_CALLER, node: fbNode || '' }
  }
  if (s.includes('/')) {
    const [n, a] = s.split('/')
    return { agent: a || n, node: cleanNode(n || fbNode) }
  }
  if (s.includes('@')) {
    const [a, n] = s.split('@')
    return { agent: a || '调用方', node: cleanNode(n || fbNode) }
  }
  return { agent: s || '调用方', node: fbNode || '' }
}

/**
 * 任务来源归一（cleanCaller 之上叠加「操作员直接发起」判定）：
 * 入站 caller / 委派 source 为对象且 agentId 缺省（null/undefined）时，任务由操作员
 * 经该节点直接发起（真实数据 caller:{agentId:null, alias:'cloud'}——若走 cleanCaller
 * 会拿 alias 同时充当 agent 与 node，错显为「cloud@cloud」）：
 * 返回 {node, agent:null, operator:true}，页面写成「节点/mesh」；
 * 来源由服务端标记为助理（local-assistant / node-assistant）时返回 {node, agent:null, assistant:true}；
 * 其余输入沿用 cleanCaller 口径返回 {agent,node}（不带 operator 字段）。
 */
const ASSISTANT_SOURCES = new Set(['local-assistant', 'node-assistant'])

export function taskSource(from, fallbackNode = '') {
  const s = cleanCaller(from, fallbackNode)
  if (typeof from === 'object' && from !== null && from.agentId == null) {
    if (ASSISTANT_SOURCES.has(from.assurance)) return { node: s.node, agent: null, assistant: true }
    return { node: s.node, agent: null, operator: true }
  }
  return s
}

/** 来源的显示名：助理和管理员没有 Agent 名，用固定的名字。 */
export function sourceName(from) {
  if (from?.assistant) return ASSISTANT
  if (from?.operator) return OPERATOR
  return from?.agent ?? ''
}

/**
 * 剥离行级与行内 Markdown 标记（纯函数，供标题生成与单测使用）：
 * - 跳过：代码围栏行（```/~~~ 开头）、分隔线（---/*** /___）、纯表格分隔行（|---|）、清理后为空的行；
 * - 行首：去掉 #{1,6}、>（多层）、列表标记 -/* /+/1./1)、任务框 [ ]/[x]；
 * - 行内：**x** / __x__ / *x* / _x_（成对且 _ 两侧非字母数字，不伤 snake_case）、~~x~~、`x`、![alt](url)→alt、[text](url)→text、HTML 标签去掉、表格行 | a | b | → a b；
 * - 合并连续空白后 trim，截 60 字符。
 */
export function plainTitleLine(line) {
  if (line === null || line === undefined) return ''
  const raw = String(line).trim()
  if (!raw) return ''

  // 1. 跳过代码围栏行（``` 或 ~~~ 开头）
  if (/^(`{3,}|~{3,})/.test(raw)) return ''
  // 2. 跳过分隔线（---, ***, ___）
  if (/^([-*_])(?:\s*\1){2,}\s*$/.test(raw)) return ''
  // 3. 跳过纯表格分隔行（|---| 或 |:---|---:|）
  if (/^\|?[\s\-:|]+\|?$/.test(raw) && /-/.test(raw) && /\|/.test(raw)) return ''

  // 4. 行首标记清理（支持多层引用、标题、列表项与任务框嵌套）
  let s = raw
  let prev
  do {
    prev = s
    s = s.replace(/^\s*>+\s*/, '')
    s = s.replace(/^#{1,6}\s+/, '')
    s = s.replace(/^([-*+]|\d+[.)])\s+/, '')
    s = s.replace(/^\[[ xX]\]\s*/, '')
  } while (s !== prev)

  // 5. 行内清理
  s = s.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
  s = s.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
  s = s.replace(/`([^`]+)`/g, '$1')
  s = s.replace(/~~([^~]+)~~/g, '$1')
  s = s.replace(/\*\*([^*]+)\*\*/g, '$1')
  s = s.replace(/(?<=^|[^a-zA-Z0-9])__([^_]+)__(?=[^a-zA-Z0-9]|$)/g, '$1')
  // 单星号斜体：开头须在行首或空白/括号后、结尾须接空白/标点/行尾，避免误伤 tests/*.mjs、2*3*4
  s = s.replace(/(?<=^|[\s(（])\*([^\s*](?:[^*]*?[^\s*])?)\*(?=$|[\s,.;:!?，。；：！？)）])/g, '$1')
  s = s.replace(/(?<=^|[^a-zA-Z0-9])_([^_]+)_(?=[^a-zA-Z0-9]|$)/g, '$1')
  s = s.replace(/<[^>]+>/g, '')
  s = s.replace(/\|/g, ' ')

  // 6. 合并连续空白后 trim，截 60 字符
  s = s.replace(/\s+/g, ' ').trim()
  if (!s) return ''
  return s.length > 60 ? s.slice(0, 60) : s
}

/** 标题生成规则：首选 prompt 首个有意义行（截 60），次选非通用 message 首个有意义行（截 60），兜底 "<执行方> 的任务" */
export function formatTitle({ prompt, message, toAgent }) {
  const pText = extractText(prompt).trim()
  if (pText) {
    for (const rawLine of pText.split('\n')) {
      const line = plainTitleLine(rawLine)
      if (line) return line
    }
  }
  const mText = extractText(message).trim()
  if (mText && !isGenericStatusPhrase(mText)) {
    for (const rawLine of mText.split('\n')) {
      const line = plainTitleLine(rawLine)
      if (line) return line
    }
  }
  return `${toAgent || '执行方'} 的任务`
}

/** 规范化输入列表结构：接受 [{mesh, items}]、[{nodeId, result:{items}}] 与 {[mesh]: items} */
function normalizeMeshInputs(input) {
  if (!input) return []
  if (Array.isArray(input)) {
    const list = []
    for (const entry of input) {
      if (!entry) continue
      const meshKey = entry.mesh ?? entry.alias ?? entry.nodeId ?? 'local'
      const items = Array.isArray(entry.items) ? entry.items : Array.isArray(entry.result?.items) ? entry.result.items : []
      list.push({ mesh: String(meshKey), alias: entry.alias, nodeId: entry.nodeId, label: entry.alias || entry.nodeId || String(meshKey), items })
    }
    return list
  }
  if (typeof input === 'object') {
    const list = []
    for (const [meshKey, items] of Object.entries(input)) {
      list.push({ mesh: String(meshKey), items: Array.isArray(items) ? items : [] })
    }
    return list
  }
  return []
}

/**
 * 出站委派与入站任务合并为一条会话：
 * 匹配键：委派 target.nodeId 对应 mesh 上 received.id === delegated.taskId
 * 合并后保留两侧引用 {delegated:{mesh,ref}, received:{mesh,id}}；只有一侧时也成立。
 * 委派还没有 taskId 时不合并，各自成条。
 * 子委派：parentTaskId 非空时带 parent 指针（指向父会话 key 或 parentTaskId）。
 */
export function mergeConversations(delegatedByMesh, receivedByMesh) {
  const delMeshes = normalizeMeshInputs(delegatedByMesh)
  const recMeshes = normalizeMeshInputs(receivedByMesh)

  // 1. 建立入站任务索引：按 (meshKey + ':' + received.id) 以及 nodeId / alias 索引
  const recMap = new Map()
  const allRecEntries = []
  for (const rm of recMeshes) {
    for (const r of rm.items) {
      if (!r?.id) continue
      const entry = { mesh: rm.mesh, label: rm.label ?? rm.mesh, item: r, matched: false }
      recMap.set(`${rm.mesh}:${r.id}`, entry)
      if (rm.alias) recMap.set(`${rm.alias}:${r.id}`, entry)
      if (rm.nodeId) recMap.set(`${rm.nodeId}:${r.id}`, entry)
      allRecEntries.push(entry)
    }
  }

  const conversations = []

  // 2. 遍历出站委派：若带 taskId 则匹配目标节点的入站任务
  for (const dm of delMeshes) {
    for (const d of dm.items) {
      if (!d) continue
      const dRef = d.delegationRef ?? d.ref ?? ''
      const dTaskId = d.taskId ?? null
      const targetNode = d.target?.nodeId ?? d.target?.alias ?? ''
      const targetAgent = d.target?.agentId ?? d.target?.agent ?? ''

      let matchedRec = null
      if (dTaskId) {
        // 尝试精确匹配 targetNode 上的 received.id
        if (targetNode && recMap.has(`${targetNode}:${dTaskId}`)) {
          const recEntry = recMap.get(`${targetNode}:${dTaskId}`)
          if (!recEntry.matched) {
            matchedRec = recEntry
            recEntry.matched = true
          }
        }
        // 若 targetNode 与 mesh 名称存在别名差异，在所有 received 中按 taskId 查找
        if (!matchedRec) {
          for (const recEntry of allRecEntries) {
            if (!recEntry.matched && recEntry.item.id === dTaskId) {
              matchedRec = recEntry
              recEntry.matched = true
              break
            }
          }
        }
      }

      if (matchedRec) {
        // ── 两侧合并会话 ──
        const r = matchedRec.item
        const rMesh = matchedRec.mesh
        const rLabel = matchedRec.label
        const state = taskState(r.state ?? r.status ?? d.disposition ?? d.taskState)
        const toAgent = targetAgent || r.agent || ''
        const toNode = cleanNode(targetNode || rLabel || '')
        const from = d.source ? taskSource(d.source, dm.label ?? dm.mesh) : taskSource(r.caller ?? r.owner, rLabel)
        const title = formatTitle({ prompt: d.prompt ?? r.prompt, message: r.message, toAgent })
        const updated =
          r.updated && d.updatedAt ? (Date.parse(r.updated) > Date.parse(d.updatedAt) ? r.updated : d.updatedAt) : (r.updated ?? d.updatedAt ?? null)
        const model = d.model ?? r.model ?? null
        const key = dRef || r.id

        conversations.push({
          key,
          title,
          from,
          to: { agent: toAgent, node: toNode },
          state,
          updated,
          model,
          needsMe: state === 'input-required' || state === 'auth-required',
          delegated: { mesh: dm.mesh, ref: dRef },
          received: { mesh: rMesh, id: r.id },
          taskId: r.id,
          parentTaskId: d.parentTaskId ?? null,
          parent: null,
          raw: { delegated: d, received: r },
        })
      } else {
        // ── 纯出站委派会话（没有对上的入站任务）──
        const state = taskState(d.disposition ?? d.taskState)
        const toAgent = targetAgent || ''
        const toNode = cleanNode(targetNode || '')
        const from = taskSource(d.source, dm.label ?? dm.mesh)
        const title = formatTitle({ prompt: d.prompt, message: d.error, toAgent })
        const updated = d.updatedAt ?? d.updated ?? null
        const model = d.model ?? null
        const conv = d.conversationId ?? d.conversation ?? d.contextId ?? 'c'
        const ts = d.createdAt ?? d.updatedAt ?? d.updated ?? ''
        const key = dRef || (dTaskId ? `task:${dTaskId}` : `d:${dm.mesh}:${conv}:${ts}`)

        conversations.push({
          key,
          title,
          from,
          to: { agent: toAgent, node: toNode },
          state,
          updated,
          model,
          needsMe: state === 'input-required' || state === 'auth-required',
          delegated: { mesh: dm.mesh, ref: dRef },
          received: null,
          taskId: dTaskId,
          parentTaskId: d.parentTaskId ?? null,
          parent: null,
          raw: { delegated: d, received: null },
        })
      }
    }
  }

  // 3. 遍历未匹配的入站任务
  for (const recEntry of allRecEntries) {
    if (recEntry.matched) continue
    const r = recEntry.item
    const rMesh = recEntry.mesh
    const rLabel = recEntry.label
    const state = taskState(r.state ?? r.status)
    const toAgent = r.agent || ''
    const toNode = cleanNode(rLabel || '')
    const from = taskSource(r.caller ?? r.owner, rLabel)
    const title = formatTitle({ prompt: r.prompt, message: r.message, toAgent })
    const updated = r.updated ?? r.updatedAt ?? null
    const model = r.model ?? null
    const key = r.id

    conversations.push({
      key,
      title,
      from,
      to: { agent: toAgent, node: toNode },
      state,
      updated,
      model,
      needsMe: state === 'input-required' || state === 'auth-required',
      delegated: null,
      received: { mesh: rMesh, id: r.id },
      taskId: r.id,
      parentTaskId: null,
      parent: null,
      raw: { delegated: null, received: r },
    })
  }

  // 4. 第二轮关联子委派 parent 指针
  const convByTaskId = new Map()
  for (const c of conversations) {
    if (c.taskId) convByTaskId.set(c.taskId, c)
    if (c.received?.id) convByTaskId.set(c.received.id, c)
  }
  for (const c of conversations) {
    if (c.parentTaskId) {
      const parentConv = convByTaskId.get(c.parentTaskId)
      c.parent = parentConv ? parentConv.key : c.parentTaskId
    }
  }

  // 5. 统一排序：needsMe 置顶，其余按更新时间倒序
  conversations.sort((a, b) => {
    if (a.needsMe !== b.needsMe) return a.needsMe ? -1 : 1
    const ta = a.updated ? Date.parse(a.updated) || 0 : 0
    const tb = b.updated ? Date.parse(b.updated) || 0 : 0
    return tb - ta
  })

  return conversations
}

/** 判定时刻是否属于「今天」（本地自然日） */
export function isToday(timeValue, now = Date.now()) {
  if (!timeValue) return false
  const t = typeof timeValue === 'number' ? timeValue : Date.parse(timeValue)
  if (!Number.isFinite(t)) return false
  const d = new Date(t)
  const cur = new Date(now)
  return d.getFullYear() === cur.getFullYear() && d.getMonth() === cur.getMonth() && d.getDate() === cur.getDate()
}

/** 统计窗口：近 24 小时（侧栏任务徽标、总览任务卡片与失败提醒、任务页 day=24h 筛选共用） */
const RECENT_MS = 24 * 3600_000

/** 判定时刻是否在近 24 小时内 */
export function isRecent(timeValue, now = Date.now()) {
  if (!timeValue) return false
  const t = typeof timeValue === 'number' ? timeValue : Date.parse(timeValue)
  if (!Number.isFinite(t)) return false
  return t >= +now - RECENT_MS
}

/** 会话分组：需要你处理(置顶) / 今天 / 更早 */
export function groupConversations(conversations, { now = Date.now() } = {}) {
  const groups = [
    { key: 'needsMe', label: '需要你处理', items: [] },
    { key: 'today', label: '今天', items: [] },
    { key: 'earlier', label: '更早', items: [] },
  ]

  for (const c of conversations ?? []) {
    if (c.needsMe) {
      groups[0].items.push(c)
    } else if (isToday(c.updated, now)) {
      groups[1].items.push(c)
    } else {
      groups[2].items.push(c)
    }
  }

  // 过滤掉没有条目的分组
  return groups.filter((g) => g.items.length > 0)
}

/**
 * 筛选转后端参数：
 * 将前端筛选状态（分类 / 近 24 小时）转换为 observeTasks 参数。
 */
export function filterToParams(filter = {}, now = Date.now()) {
  const params = {}
  const chip = filter.chip ?? filter.filter
  if (chip === 'completed') {
    params.bucket = 'completed'
  } else if (chip === 'me') {
    params.bucket = 'needsMe'
  } else if (chip === 'working') {
    params.bucket = 'working'
  } else if (chip === 'failed') {
    params.bucket = 'failed'
  }
  if (filter.day === '24h') {
    params.since = +now - RECENT_MS
  }
  return params
}

/**
 * 筛选条件稳定缓存键：剥离按当前时刻计算的 `since` 毫秒戳，只保留 `day=24h` 标记与其余维度，
 * 避免渲染期重复生成新键导致分页 Hook 重复发请求。
 */
export function taskFilterKey(filter = {}, targetNode) {
  const stable = { ...filterToParams({ ...filter, day: '' }) }
  if (filter?.day === '24h') stable.day = '24h'
  if (targetNode) stable.targetNode = targetNode
  return JSON.stringify(stable)
}

/**
 * 计算水位线：
 * 水位线 = 所有【还有下一页】且【未出错】且【已有加载条目】的来源里，已加载最旧一条时间的最大值。
 * 没有更多的来源或出错来源不参与。无任何来源参与时返回 null。
 */
export function computeWatermark(sources) {
  if (!Array.isArray(sources) || sources.length === 0) return null
  const candidates = []
  for (const s of sources) {
    if (!s || s.error) continue
    if (s.hasMore && Array.isArray(s.items) && s.items.length > 0) {
      let minTime = Infinity
      for (const item of s.items) {
        const t = timeMs(item?.updated ?? item?.updatedAt ?? item?.delegationTime ?? item?.createdAt)
        if (t > 0 && t < minTime) minTime = t
      }
      if (minTime !== Infinity) {
        candidates.push(minTime)
      }
    }
  }
  if (candidates.length === 0) return null
  return Math.max(...candidates)
}

/**
 * 应用水位线筛选：
 * 只显示时间 ≥ 水位线的会话；水位线为 null 时全量返回。
 */
export function applyWatermark(conversations, watermark) {
  if (!Array.isArray(conversations)) return []
  if (watermark == null) return conversations
  return conversations.filter((c) => timeMs(c?.updated) >= watermark)
}

/**
 * 提取任务或委派的唯一标识符（纯函数，供来源列表合并使用）
 */
export function getItemId(item, kind) {
  if (!item) return ''
  return kind === 'received' ? (item.id ?? '') : (item.delegationRef ?? item.ref ?? item.id ?? '')
}

const pageFields = ({ total, nextOffset, truncated, sync }) => ({ total, nextOffset, hasMore: nextOffset !== undefined, truncated: truncated ?? null, sync })

/**
 * 两类任务的第一页整理成来源：每个节点的委派和收到的任务各是一个。
 * before 是上一次的来源（按 key）：某个节点这次没取到时沿用它上一次的内容，从没取到过的才标出错误。
 */
export function taskSources(delegated, received, before = new Map()) {
  const rows = (kind, meshes) =>
    (meshes ?? []).map((m) => {
      const mesh = meshValue(m)
      const key = `${mesh}:${kind}`
      if (!m.ok && before.get(key)?.items.length) return before.get(key)
      const { items = [], total = 0, nextOffset, truncated } = (m.ok && m.result) || {}
      const { alias, nodeId, sync } = m
      const error = m.ok ? null : m.error || '观察失败'
      return { key, kind, mesh, alias, nodeId, label: meshLabel(m), items, ...pageFields({ total, nextOffset, truncated, sync }), error }
    })
  return [...rows('delegated', delegated), ...rows('received', received)]
}

/**
 * 从来源已有的内容接着往后取，直到 depth 条或没有下一页；任一页失败时抛错，来源保持原样。
 * fetchPage(source, { offset, limit }) 返回 { items, total, nextOffset?, truncated?, sync? }。
 */
export async function extendSource(fetchPage, source, depth, maxLimit = 200) {
  let next = source
  while (next.items.length < depth && next.hasMore) {
    const offset = next.nextOffset
    const page = await fetchPage(next, { offset, limit: Math.min(depth - next.items.length, maxLimit) })
    next = { ...next, ...pageFields(page), items: mergeAppendItems(next.items, page.items, next.kind) }
    // 位置没有往前走就到此为止
    if (next.nextOffset <= offset) next = { ...next, nextOffset: undefined, hasMore: false }
  }
  return next
}

/** 由来源派生任务页的列表状态：全部会话、水位线以内的会话、是否还有下一页。 */
export function deriveListState(sources) {
  const ofKind = (kind) => sources.filter((s) => s.kind === kind)
  const conversations = mergeConversations(ofKind('delegated'), ofKind('received'))
  return {
    conversations,
    visibleConversations: applyWatermark(conversations, computeWatermark(sources)),
    hasMore: sources.some((s) => s.hasMore && !s.error),
  }
}

const CHIP_STATES = { working: ['working', 'submitted', 'pending'], completed: ['completed'], failed: ['failed', 'rejected'] }

/** 从已经取到的会话里挑出符合筛选的先显示，服务端的结果回来后换上。 */
export function narrowConversations(conversations, { chip, day } = {}, targetNode, now = Date.now()) {
  const states = CHIP_STATES[chip]
  const node = cleanNode(targetNode)
  return conversations.filter((c) => (!states || states.includes(c.state)) && (day !== '24h' || isRecent(c.updated, now)) && (!node || c.to.node === node))
}

/**
 * 刷新与加载下一页的串行闸：同一时刻只有一个在途。
 * - runRefresh：有在途操作或加载下一页在排队时跳过（返回 { skipped: true }），下个节拍再刷。
 * - runLoadMore：刷新在途时排队等它结束后再执行（不丢触发）；已有加载下一页在途/排队则跳过。
 */
export function createRefreshGate() {
  let busy = null
  let current = null
  let queuedLoadMore = false
  const start = async (kind, task) => {
    busy = kind
    current = Promise.resolve().then(task)
    try {
      return { skipped: false, value: await current }
    } finally {
      busy = null
      current = null
    }
  }
  return {
    get busy() {
      return busy
    },
    async runRefresh(task) {
      if (busy || queuedLoadMore) return { skipped: true }
      return start('refresh', task)
    },
    async runLoadMore(task) {
      if (busy === 'loadMore' || queuedLoadMore) return { skipped: true }
      queuedLoadMore = true
      try {
        while (busy) await current?.catch(() => {})
      } finally {
        queuedLoadMore = false
      }
      return start('loadMore', task)
    },
  }
}

/**
 * 滚到底加载下一页追加来源条目：
 * 将下一页的新条目追加在已有条目末尾，过滤重复。
 */
export function mergeAppendItems(existingItems, newItems, kind) {
  const result = [...(existingItems ?? [])]
  const seen = new Set(result.map((it) => getItemId(it, kind)).filter(Boolean))
  for (const item of newItems ?? []) {
    const id = getItemId(item, kind)
    if (id && !seen.has(id)) {
      result.push(item)
      seen.add(id)
    }
  }
  return result
}

/**
 * 按会话标识查找会话（优先精确匹配 key，再依次匹配 delegated.ref / received.id / taskId）
 */
export function findConversationByKey(conversations, sel) {
  if (!sel || !Array.isArray(conversations)) return null
  return (
    conversations.find((c) => c?.key === sel) ||
    conversations.find((c) => c?.delegated?.ref === sel) ||
    conversations.find((c) => c?.received?.id === sel) ||
    conversations.find((c) => c?.taskId === sel) ||
    null
  )
}

/**
 * 右栏打开哪条记录：已有的会话里找到就用它，收到的一侧优先。
 * 没找到时，列表取过之后（settled）改为按编号到各节点找；还没取过返回 null。
 */
export function resolveSessionTarget({ sel, conversations = [], settled = false }) {
  if (!sel) return null
  const conversation = findConversationByKey(conversations, sel)
  const { received, delegated } = conversation ?? {}
  if (received) return { key: sel, kind: 'received', mesh: received.mesh, id: received.id, conversation }
  if (delegated) return { key: sel, kind: 'delegated', mesh: delegated.mesh, id: delegated.ref, conversation }
  return settled ? { key: sel, kind: 'auto', mesh: 'all', id: sel, conversation: null } : null
}

/** 任务详情取最近一轮档位。 */
export function taskEffortLabel(task) {
  const effort = task?.metadata?.mesh?.effort
  return effort?.reported || effort?.requested || '默认'
}
