import { CloseIcon } from '@/components/icons/Navigation.jsx'
import MasterDetail, { MasterItem, MasterTitle } from '../../components/MasterDetail.jsx'
import { openMobileDetail, useMobileMasterDetail } from '../../hooks/useMobileLayout.js'
import { statusOf } from '../../lib/status.js'
import { readTaskFilter, taskFilterQuery } from './task-filter.js'
// 任务页：主从两栏——左栏会话列表（Avatar + 标题 + 相对时间 + 路由与状态点），
// 顶部分类 chips（全部/进行中/已完成/已失败），按「需要你处理（置顶）/ 今天 / 更早」分组，节点范围由顶栏切换控制。
// 右栏使用 TaskSession 组件，key 固定为选中的会话 key，首屏完成后只决定一次来源，不随数据更新重新挂载。
// #/tasks/<id> 以会话 key 寻址，深链不在已加载范围时自动走 auto 探测。

import { ArrowRight, LoaderCircle } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { cn } from '@/lib/utils'
import AgentRef from '../../components/AgentRef.jsx'
import Avatar from '../../components/Avatar.jsx'
import Empty from '../../components/Empty.jsx'
import MeshError from '../../components/MeshError.jsx'
import PageLoading from '../../components/PageLoading.jsx'
import Status from '../../components/Status.jsx'
import TaskSource from '../../components/TaskSource.jsx'
import { HASH_QUERY_EVENT } from '../../hooks/useHashQuery.js'
import { useAutoRefresh, useMeshes } from '../../hooks/useMeshes.js'
import { offlineBoxes, refShortName } from '../../lib/api.js'
import { fmtRelative, fmtTime } from '../../lib/format.js'
import { findConversationByKey, groupConversations, resolveSessionTarget, sourceName } from '../../model/conversation-model.js'
import { taskTargetNode } from '../../model/scope.js'
import TaskSession from './TaskSession.jsx'
import { useTaskPagination } from './useTaskPagination.js'

// 状态点五态映射：完成绿 / 已失败·已拒绝红 / 等待答复·审批·结果未知黄 / 进行中·提交·待定蓝脉冲 / 取消·其余灰
const DOT_BY_BUCKET = { done: 'bg-ok-dot', failed: 'bg-bad-dot', attention: 'bg-warn-dot', running: 'bg-run-dot animate-pulse', muted: 'bg-na-dot' }
const bucketOf = (s) => {
  if (s === 'completed') return 'done'
  if (['failed', 'rejected'].includes(s)) return 'failed'
  if (['input-required', 'auth-required', 'uncertain'].includes(s)) return 'attention'
  if (['working', 'submitted', 'pending'].includes(s)) return 'running'
  return 'muted'
}

// 已完成和已取消的只看圆点，其余状态再写出文字
function StatusPill({ state }) {
  if (['done', 'muted'].includes(bucketOf(state))) return null
  return (
    <span className="flex flex-none whitespace-nowrap">
      <Status domain="task" value={state} />
    </span>
  )
}

// 筛选 chips 配置
const CHIP_OPTIONS = [
  ['all', '全部'],
  ['working', '进行中'],
  ['completed', '已完成'],
  ['failed', '已失败'],
]

// 跨导航保留分类筛选（day 仅认 '24h'：Agent 页「近 24 小时失败」深链带来的限定）
let persistedTaskFilter = { chip: 'all', day: '' }
const readFilter = () => readTaskFilter(location.hash)
const filterQuery = (filter) => taskFilterQuery(location.hash, filter)
// 地址里写了要看哪个任务
const addressed = () => /^#\/tasks\/[^?]/.test(location.hash)

export default function Tasks({ mesh, selectedId }) {
  const [tick, setTick] = useState(0)
  useAutoRefresh(() => setTick((t) => t + 1))

  const [filter, setFilterState] = useState(() => (location.hash.includes('?') ? readFilter() : { ...persistedTaskFilter }))
  const setFilter = useCallback((patch) => {
    setFilterState((prev) => {
      const next = { ...prev, ...patch }
      persistedTaskFilter = next
      history.replaceState(history.state, '', `${location.hash.split('?')[0]}${filterQuery(next)}`)
      window.dispatchEvent(new Event(HASH_QUERY_EVENT))
      return next
    })
  }, [])

  useEffect(() => {
    const sync = () => {
      const next = readFilter()
      persistedTaskFilter = next
      setFilterState(next)
    }
    window.addEventListener('hashchange', sync)
    return () => window.removeEventListener('hashchange', sync)
  }, [])

  // 全量分页与筛选 Hook：选中单个节点时只看在它上面执行的任务
  const info = useMeshes('info', {}, 'all', tick)
  const targetNode = taskTargetNode(info.meshes, mesh)
  const paging = useTaskPagination({ mesh, filter, tick, targetNode })
  const { rows, conversations, sources, settled, current, loadingMore, hasMore, loadMore, error } = paging

  // 会话分组展示（需要你处理 / 今天 / 更早）
  const grouped = useMemo(() => groupConversations(rows), [rows])

  // 选中会话解析
  const sel = selectedId ? decodeURIComponent(selectedId) : ''
  const layout = useMobileMasterDetail(sel)
  const { mobile, pane } = layout
  const selectedConv = useMemo(() => findConversationByKey(conversations, sel), [conversations, sel])

  const select = useCallback(
    (conv) => {
      const hash = `#/tasks/${encodeURIComponent(conv.key)}${filterQuery(filter)}`
      if (mobile) openMobileDetail(hash)
      else location.hash = hash
    },
    [filter, mobile],
  )

  // 快捷键上下移动会话
  useEffect(() => {
    const onShortcut = (e) => {
      const ordered = grouped.flatMap((g) => g.items)
      if (!['previous', 'next'].includes(e.detail) || !ordered.length) return
      const at = ordered.findIndex((c) => c.key === selectedConv?.key)
      const index = at < 0 ? 0 : Math.max(0, Math.min(ordered.length - 1, at + (e.detail === 'previous' ? -1 : 1)))
      select(ordered[index])
    }
    window.addEventListener('console-shortcut', onShortcut)
    return () => window.removeEventListener('console-shortcut', onShortcut)
  }, [grouped, selectedConv, select])

  // 默认落到最近一条任务；显示的是上次存下的内容时，等新的到了再选
  const [autoPicked, setAutoPicked] = useState(false)
  // 切换顶栏节点：清掉当前选中，等新节点的列表加载完后重新落到第一项（不尝试保留原会话）
  const lastMesh = useRef(mesh)
  // biome-ignore lint/correctness/useExhaustiveDependencies: 只在节点切换时触发，filter 取当下值
  useEffect(() => {
    if (lastMesh.current === mesh) return
    lastMesh.current = mesh
    setAutoPicked(false)
    location.replace(`#/tasks${filterQuery(filter)}`)
  }, [mesh])
  const picking = !mobile && !autoPicked && !(current && !rows.length)
  useEffect(() => {
    if (sel || addressed() || !picking || !current) return
    setAutoPicked(true)
    select(rows[0])
  }, [sel, picking, current, rows, select])

  // 右栏打开哪条记录：只决定一次，之后列表更新也不重选
  const sessionTargetsRef = useRef(new Map())
  const sessionTarget = useMemo(() => {
    const cacheKey = `${mesh}:${sel}`
    const target = sessionTargetsRef.current.get(cacheKey) ?? resolveSessionTarget({ sel, conversations, settled })
    if (target) sessionTargetsRef.current.set(cacheKey, target)
    return target
  }, [sel, settled, conversations, mesh])

  // 列表底部哨兵监听（滚动加载下一页）；加出来的行不够一屏时哨兵还在视野里，行数变了要重新观察
  const sentinelRef = useRef(null)
  // biome-ignore lint/correctness/useExhaustiveDependencies: 行数变化时重新观察
  useEffect(() => {
    if (pane === 'detail' || !sentinelRef.current || !hasMore || loadingMore) return
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting) {
          loadMore()
        }
      },
      { rootMargin: '100px' },
    )
    observer.observe(sentinelRef.current)
    return () => observer.disconnect()
  }, [hasMore, loadingMore, loadMore, pane, rows.length])

  return (
    <MasterDetail
      name="任务"
      layout={layout}
      toolbar={
        <Tabs value={filter.chip || 'all'} onValueChange={(v) => setFilter({ chip: v })} className="min-w-0 flex-1">
          <TabsList aria-label="会话分类筛选" className="group-data-[orientation=horizontal]/tabs:h-8">
            {CHIP_OPTIONS.map(([v, l]) => (
              <TabsTrigger key={v} value={v} className="flex-none px-3 text-ui">
                {l}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
      }
      notice={
        filter.day === '24h' && (
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex h-7 flex-none items-center gap-0.5 rounded-full whitespace-nowrap bg-muted pr-0.5 pl-2 text-ui-caption font-medium text-muted-foreground ring-1 ring-hairline ring-inset">
              近 24 小时
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                className="nav-control rounded-full text-muted-foreground hover:bg-fill-strong hover:text-foreground"
                aria-label="取消近 24 小时筛选"
                onClick={() => setFilter({ day: '' })}
              >
                <CloseIcon />
              </Button>
            </span>
          </div>
        )
      }
      title={selectedConv?.title || sessionTarget?.conversation?.title || '任务详情'}
      list={
        !settled && rows.length === 0 ? (
          <PageLoading inline />
        ) : error && rows.length === 0 ? (
          <div className="p-3 [&>.notice]:m-0">
            <div className="notice error">{error}</div>
          </div>
        ) : (
          <>
            {sources.some((s) => s.error) || offlineBoxes(sources).length > 0 ? (
              <div className="px-2 pt-2 [&>.notice]:my-0 [&>.notice+.notice]:mt-2">
                <MeshError meshes={sources.map((s) => ({ ...s, ok: !s.error }))} />
              </div>
            ) : null}
            {rows.length === 0 ? (
              <Empty>暂无匹配会话</Empty>
            ) : (
              <>
                {grouped.map((group) => (
                  <div key={group.key} className="flex flex-col pb-1">
                    <div className="px-3 pt-3 pb-1.5 text-2xs font-medium text-subtle">{group.label}</div>
                    {group.items.map((c) => {
                      const isSelected = selectedConv
                        ? selectedConv.key === c.key
                        : sel && (c.key === sel || c.delegated?.ref === sel || c.received?.id === sel)
                      const dotClass = DOT_BY_BUCKET[bucketOf(c.state)] || 'bg-na-dot'

                      return (
                        <MasterItem
                          key={c.key}
                          data-key={c.key}
                          active={Boolean(isSelected)}
                          onSelect={() => select(c)}
                          className="items-center gap-3"
                          aria-label={`${c.title} (${statusOf('task', c.state).label})`}
                        >
                          <Avatar agent={c.to.agent} node={c.to.node} />
                          <div className="flex min-w-0 flex-1 flex-col justify-center gap-1">
                            <div className="flex items-center justify-between gap-2 leading-[18px]">
                              <MasterTitle active={isSelected} className="flex-1">
                                {c.title}
                              </MasterTitle>
                              <span className="flex-none text-ui-caption whitespace-nowrap text-subtle tabular-nums" title={fmtTime(c.updated)}>
                                {fmtRelative(c.updated)}
                              </span>
                            </div>
                            <div className="flex min-h-6 flex-nowrap items-center gap-1.5 max-[480px]:flex-wrap text-ui-caption leading-none whitespace-nowrap text-muted-foreground">
                              <span className={cn('size-1.5 flex-none rounded-full', dotClass)} title={statusOf('task', c.state).label} />
                              <span
                                className="flex min-w-0 flex-[1_1_auto] flex-nowrap items-center gap-1 leading-none max-[480px]:flex-wrap"
                                title={`${refShortName(c.from.node, sourceName(c.from))} 派给 ${refShortName(c.to.node, c.to.agent)}`}
                              >
                                <TaskSource from={c.from} />
                                <ArrowRight aria-hidden="true" className="size-3 flex-none text-subtle" />
                                <AgentRef display="adaptive" node={c.to.node} agent={c.to.agent} />
                              </span>
                              <StatusPill state={c.state} />
                            </div>
                          </div>
                        </MasterItem>
                      )
                    })}
                  </div>
                ))}
                <div className="flex flex-col items-center gap-1.5 px-3 pt-2 pb-4 text-ui-caption text-subtle tabular-nums">
                  {hasMore && <div ref={sentinelRef} className="h-px w-full" />}
                  {loadingMore || !settled ? (
                    <div className="inline-flex items-center gap-1.5 text-muted-foreground">
                      <LoaderCircle aria-hidden="true" className="size-icon-sm animate-spin" />
                      加载中…
                    </div>
                  ) : (
                    <div>{hasMore ? `已加载 ${rows.length} 条` : `已全部加载（${rows.length} 条）`}</div>
                  )}
                </div>
              </>
            )}
          </>
        )
      }
    >
      {sel && sessionTarget ? (
        <TaskSession
          key={sel}
          mesh={sessionTarget.mesh}
          kind={sessionTarget.kind}
          id={sessionTarget.id}
          conversation={selectedConv ?? sessionTarget.conversation}
          allConversations={conversations}
        />
      ) : sel || addressed() || picking ? (
        <PageLoading inline />
      ) : (
        <div className="flex min-w-0 flex-1 flex-col items-center justify-center overflow-hidden">
          <Empty>选择左侧会话查看详情</Empty>
        </div>
      )}
    </MasterDetail>
  )
}
