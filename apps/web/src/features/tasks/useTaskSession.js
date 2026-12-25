// 任务会话的数据：定位任务记录、订阅过程、刷新任务详情，整理成页面直接用的字段。
import { useEffect, useMemo, useState } from 'react'
import { api, cachedApi, meshValue } from '../../lib/api.js'
import { fmtDuration } from '../../lib/format.js'
import { begin } from '../../lib/loading-bus.js'
import { taskState } from '../../lib/status.js'
import { cleanNode, formatTitle, taskEffortLabel, taskSource } from '../../model/conversation-model.js'
import { failureJudgementOf, judgementText } from '../../model/dispatch-model.js'
import { modelIdName } from '../../model/model-catalog.js'
import { assembleProcess, buildConversation } from '../../model/transcript-model.js'
import { preloadTranscript } from './transcripts.js'
import useTranscript from './useTranscript.js'

const REFRESH_MS = 3000
const LIVE_STATES = ['working', 'pending', 'submitted', 'input-required', 'auth-required']

const recordArgs = (kind, id) => (kind === 'received' ? { taskId: id } : { ref: id })

/** 按编号取一条记录：received 是执行节点上的任务，delegated 是发起节点上的委派。没有时为 null。 */
async function lookup(kind, id, mesh) {
  const args = recordArgs(kind, id)
  const found = (await api('task', args, mesh).catch(() => [])).find((m) => m.ok)
  return found ? { kind, id, args, mesh: meshValue(found), meshes: [found] } : null
}

/** 不知道在哪个节点的编号：各节点都查。执行节点的记录最全，只找到委派时再到执行节点取。 */
async function locate(id) {
  const prefixed = /^(delegation|task):/.test(id)
  const [task, delegation] = await Promise.all([
    prefixed ? null : lookup('received', id, 'all'),
    lookup('delegated', prefixed ? id : `delegation:${id}`, 'all'),
  ])
  if (task || !delegation) return task
  const { task: remote, taskId = remote?.id, target } = delegation.meshes[0].result
  const node = target?.nodeId ?? target?.alias
  return (taskId && node && (await lookup('received', taskId, node))) || delegation
}

/** 右栏要展示的任务记录。看过的先显示上次的，再取新的；kind 为 auto 时按编号到各节点找。 */
export function useTaskRecord({ mesh, kind, id }) {
  const args = recordArgs(kind, id)
  const [state, setState] = useState(() => {
    const meshes = kind === 'auto' ? null : cachedApi('task', args, mesh)
    return { resolved: meshes ? { kind, id, args, mesh, meshes } : null, error: '' }
  })

  // biome-ignore lint/correctness/useExhaustiveDependencies: args 由 kind 和 id 得出；每条记录一个组件实例，state 只看打开时
  useEffect(() => {
    let alive = true
    const end = state.resolved ? () => {} : begin()
    if (kind === 'received') preloadTranscript(mesh, id)
    const find = async () => (kind === 'auto' ? ((await locate(id)) ?? { meshes: [] }) : { kind, id, args, mesh, meshes: await api('task', args, mesh) })
    // 没有变化、或这次没取到时，留着正在显示的
    const settle = (found) => (s) =>
      s.resolved && (found.meshes === s.resolved.meshes || !found.meshes.some((m) => m.ok)) ? s : { resolved: found, error: '' }
    find()
      .then(
        (found) => alive && setState(settle(found)),
        (error) => alive && setState((s) => ({ ...s, error: error?.message ?? String(error) })),
      )
      .finally(end)
    return () => {
      alive = false
      end()
    }
  }, [mesh, kind, id])
  return state
}

export function useTaskSession({ resolved, taskMesh, conversation, allConversations }) {
  const [refreshed, setRefreshed] = useState(null)
  const r = refreshed?.resolved === resolved ? refreshed.result : taskMesh.result
  const task = r.task
  const fullId = task?.id ?? r.taskId ?? (resolved.kind === 'received' ? resolved.id : (resolved.args.ref ?? resolved.id))

  const taskObj = useMemo(() => {
    return (
      task || {
        status: { state: r.disposition },
        prompt: r.prompt,
        metadata: r.metadata,
      }
    )
  }, [task, r])

  const rawState = taskObj.status?.state || r.disposition || r.state
  // 失败判定（执行节点写在任务 metadata；Jev 不通时没有）
  const judgement = judgementText(failureJudgementOf(taskObj, r.task, r))
  const reported = rawState ? taskState(rawState) : ''
  const isLive = LIVE_STATES.includes(reported)

  // 转录 SSE 订阅目标
  const stream =
    resolved.kind === 'received'
      ? { mesh: taskMesh.local ? 'local' : (taskMesh.nodeId ?? resolved.mesh), taskId: r.id }
      : r.task?.id || r.taskId
        ? (() => {
            const node = r.target?.nodeId ?? r.target?.alias
            return {
              mesh: node || (taskMesh.local ? 'local' : (taskMesh.nodeId ?? resolved.mesh)),
              taskId: r.task?.id ?? r.taskId,
            }
          })()
        : null

  const tx = useTranscript({ mesh: stream?.mesh, taskId: stream?.taskId, live: isLive })

  // 过程和任务详情都要刷新：轮次结束事件可能先于详情到达，完整回复以详情为准。
  const turnEnded = tx.events.at(-1)?.event?.display?.cat === 'turn-end'
  useEffect(() => {
    if (!isLive) return
    let active = true
    let timer
    const refresh = async () => {
      try {
        const meshes = await api('task', resolved.args, resolved.mesh)
        const result = meshes?.find((item) => item.ok)?.result
        if (active && result) setRefreshed({ resolved, result })
      } catch {
        // 断连期间保留上一次的任务详情
      }
      if (active) timer = setTimeout(refresh, REFRESH_MS)
    }
    if (turnEnded) void refresh()
    else timer = setTimeout(refresh, REFRESH_MS)
    return () => {
      active = false
      clearTimeout(timer)
    }
  }, [isLive, resolved, turnEnded])

  // 归一化模型装配
  const proc = useMemo(() => assembleProcess(tx.events), [tx.events])

  const conv = useMemo(() => {
    return buildConversation({
      task: taskObj,
      process: proc,
    })
  }, [taskObj, proc])

  // 发起方与执行方规范化
  const to = useMemo(() => {
    if (conversation?.to?.agent) return conversation.to
    if (resolved.kind === 'delegated') {
      const agent = r.target?.agentId ?? r.target?.agent ?? 'agent'
      const node = cleanNode(r.target?.nodeId ?? r.target?.alias ?? '')
      return { agent, node }
    }
    return {
      agent: r.agent ?? 'agent',
      node: cleanNode(taskMesh.nodeId ?? 'local'),
    }
  }, [conversation, resolved.kind, r, taskMesh])

  const from = useMemo(() => {
    if (conversation?.from) return conversation.from
    if (resolved.kind === 'delegated') {
      return taskSource(r.source, taskMesh.nodeId)
    }
    if (task?.metadata?.mesh?.source) {
      return taskSource(task.metadata.mesh.source, r.owner)
    }
    return taskSource(r.caller ?? r.owner, taskMesh.nodeId)
  }, [conversation, resolved.kind, r, task, taskMesh])

  const title = useMemo(() => {
    if (conversation?.title) return conversation.title
    const promptText = task?.history?.find((h) => h.role === 'ROLE_USER')?.parts?.[0]?.text || task?.prompt || r.prompt
    return formatTitle({ prompt: promptText, message: r.message || r.error, toAgent: to.agent })
  }, [conversation, task, r, to.agent])

  const state = taskObj.metadata?.executionObservation === 'uncertain' ? 'uncertain' : reported
  const model = modelIdName(conversation?.model || task?.metadata?.mesh?.selectedModel?.id || proc.model || task?.metadata?.model || '—')
  const modelWithEffort = model === '—' ? model : `${model} · ${taskEffortLabel(task)}`

  // 耗时计算
  const durationMs = useMemo(() => {
    const ts = tx.events.map((e) => e?.event?.ts).filter(Number.isFinite)
    if (ts.length >= 2) return Math.max(...ts) - Math.min(...ts)
    return null
  }, [tx.events])
  const dur = fmtDuration(durationMs)

  // 子委派匹配
  const childDelegations = useMemo(() => {
    const currentId = r.id || task?.id
    if (!currentId || !allConversations) return []
    return allConversations.filter((c) => c.parentTaskId === currentId)
  }, [r.id, task?.id, allConversations])

  // 从哪条任务里派出来的；上级不在已加载的列表里时，标题留空，仍可按编号打开
  const parentKey = conversation?.parent
  const parent = parentKey ? { key: parentKey, title: allConversations?.find((c) => c.key === parentKey)?.title } : null

  return {
    id: r.id || task?.id,
    fullId,
    updated: r.updated,
    startedAt: task?.metadata?.mesh?.source?.receivedAt ?? r.createdAt,
    endedAt: isLive ? null : (r.updated ?? task?.status?.timestamp ?? r.updatedAt),
    schedulerDecision: resolved.kind === 'delegated' ? r.schedulerDecision : null,
    title,
    from,
    to,
    state,
    model: model && model !== '—' ? modelWithEffort : '',
    duration: dur,
    judgement,
    messages: conv.messages,
    parent,
    childDelegations,
    transcript: {
      eventCount: tx.events.length,
      loaded: tx.loaded,
      failed: tx.status === 'failed',
      truncated: Boolean(tx.truncated || proc.truncated),
      ready: !stream || tx.loaded || tx.status === 'failed',
    },
  }
}
