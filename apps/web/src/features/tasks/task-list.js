// 任务列表的数据：一组筛选对应一个列表，离开页面后留着，回来先显示上次的内容，再在后台更新。
// 每个节点的委派和收到的任务各是一个来源，各自翻页；合并与水位线见 model/conversation-model.js。
import { api, cachedApi, isCurrent, meshValue } from '../../lib/api.js'
import {
  createRefreshGate,
  deriveListState,
  extendSource,
  filterToParams,
  narrowConversations,
  taskFilterKey,
  taskSources,
} from '../../model/conversation-model.js'
import { RECENT_TASKS, taskQuery } from '../../model/scope.js'

const PAGE_SIZE = 50
const LISTS_MAX = 12
const KINDS = ['delegated', 'received']

/**
 * 一组筛选的列表。state：
 *   conversations、visibleConversations、hasMore  由来源派生
 *   settled  已经有服务端给过的结果；为假时显示的是从别的列表里先挑出来的
 *   current  不必再等新的：这次打开页面之后取过了，或者没取到
 *   error    第一次就没取到
 */
export function createTaskList({ mesh, targetNode, filter = {} }, { preview = () => [], request = api, cached = cachedApi } = {}) {
  const params = () => filterToParams(filter)
  // 不筛选时与外壳的角标共用同一份结果
  const limit = Object.keys(params()).length ? PAGE_SIZE : RECENT_TASKS
  const query = (kind, page) => taskQuery(kind, { mesh, targetNode, limit, ...params(), ...page })
  const gate = createRefreshGate()
  const listeners = new Set()
  let pages = KINDS.map((kind) => cached(...query(kind)))
  let state

  const update = (patch) => {
    state = { ...state, ...patch, ...(patch.sources ? deriveListState(patch.sources) : {}) }
    for (const listener of listeners) listener()
  }
  const start = { settled: false, current: false, loadingMore: false, error: '' }
  if (pages.every(Boolean)) update({ ...start, sources: taskSources(...pages), settled: true, current: KINDS.every((kind) => isCurrent(...query(kind))) })
  else {
    const rows = preview()
    update({ ...start, sources: [] })
    update({ conversations: rows, visibleConversations: rows })
  }

  const fetchPage = async (source, page) => {
    const [section, args] = query(source.kind, page)
    const meshes = await request(section, args, source.mesh)
    const m = meshes.find((node) => meshValue(node) === source.mesh) ?? meshes[0]
    if (!m?.ok) throw new Error(m?.error || '没有取到')
    return { ...m.result, sync: m.sync }
  }

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    /** 从头取到已经加载的深度，整体换上：离开筛选范围的任务随之消失，深处的状态也更新。没取到的来源保留原样。 */
    refresh: () =>
      gate
        .runRefresh(async () => {
          const fetched = await Promise.all(KINDS.map((kind) => request(...query(kind))))
          const same = fetched.every((meshes, i) => meshes === pages[i]) && !state.sources.some((s) => s.error)
          pages = fetched
          // 任务有变化都会排到最前，第一页没变，后面的也没变
          if (same && state.settled) return update({ current: true })
          const before = new Map(state.sources.map((s) => [s.key, s]))
          const sources = await Promise.all(
            taskSources(...fetched, before).map((s) => extendSource(fetchPage, s, before.get(s.key)?.items.length ?? 0).catch(() => before.get(s.key))),
          )
          update({ sources, settled: true, current: true, error: '' })
        })
        .catch((e) => {
          update(state.sources.length ? { current: true } : { settled: true, current: true, error: e?.message ?? String(e) })
        }),
    /** 还有下一页的来源各取一页；没取到的标出错误，下次刷新时重试。 */
    async loadMore() {
      if (state.loadingMore || !state.hasMore) return
      update({ loadingMore: true })
      await gate.runLoadMore(async () => {
        const sources = await Promise.all(
          state.sources.map((s) =>
            s.error ? s : extendSource(fetchPage, s, s.items.length + PAGE_SIZE).catch((e) => ({ ...s, error: e?.message ?? String(e) })),
          ),
        )
        update({ sources, loadingMore: false })
      })
    },
  }
}

const lists = new Map()

/** 同一组筛选用同一个列表。没看过的，先从同一范围、再从全部节点已有的任务里挑出符合的显示。 */
export function taskList(query) {
  const { mesh, targetNode, filter } = query
  const key = `${mesh}:${taskFilterKey(filter, targetNode)}`
  const list =
    lists.get(key) ??
    createTaskList(query, {
      preview: () => {
        const scoped = plainRows({ mesh, targetNode })
        return narrowConversations(scoped.length ? scoped : plainRows({ mesh: 'all' }), filter, targetNode)
      },
    })
  lists.delete(key)
  lists.set(key, list)
  if (lists.size > LISTS_MAX) lists.delete(lists.keys().next().value)
  return list
}

const plainRows = ({ mesh, targetNode }) =>
  (lists.get(`${mesh}:${taskFilterKey({}, targetNode)}`) ?? createTaskList({ mesh, targetNode })).getState().visibleConversations
