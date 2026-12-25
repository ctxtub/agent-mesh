import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { taskList } from './task-list.js'

/** 一次多显示的行数。 */
const ROWS = 40
const NOT_READY = { conversations: [], visibleConversations: [], sources: [], settled: false, current: false, hasMore: false, loadingMore: false, error: '' }
const NO_LIST = { subscribe: () => () => {}, getState: () => NOT_READY }

/**
 * 任务页的列表。rows 是要显示的行，滚到底用 loadMore 再加一批。
 * targetNode：选中单个节点时只看在它上面执行的任务（见 scope.taskTargetNode），null 表示节点列表还没到，先不查。
 */
export function useTaskPagination({ mesh, filter, tick, targetNode }) {
  const list = targetNode === null ? NO_LIST : taskList({ mesh, filter, targetNode })
  const state = useSyncExternalStore(list.subscribe, list.getState)
  // biome-ignore lint/correctness/useExhaustiveDependencies: tick 触发刷新
  useEffect(() => void list.refresh?.(), [list, tick])

  const [shown, setShown] = useState({ list, rows: ROWS })
  const limit = shown.list === list ? shown.rows : ROWS
  const { visibleConversations } = state
  const rows = useMemo(() => visibleConversations.slice(0, limit), [visibleConversations, limit])
  const loadMore = useCallback(() => {
    setShown({ list, rows: limit + ROWS })
    if (visibleConversations.length < limit + ROWS) void list.loadMore?.()
  }, [list, limit, visibleConversations.length])

  return { ...state, rows, hasMore: state.hasMore || visibleConversations.length > limit, loadMore }
}
