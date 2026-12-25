// Agent 页：按节点分组的 Agent 卡片网格 + 覆盖式详情抽屉。
// 深链 #/agents?agent=<node>/<agent>&tab=<tab>（带 view=models 时保留 view 且不开抽屉）：
// 开抽屉 push（浏览器后退可关）、切标签 replaceState、关闭按来源 back/replace；
// 直接打开带参地址自动开抽屉并把选中卡片 scrollIntoView（页面横向不动）。
// 数据：页面级 info/channels/models/skills/mcps 各一次，三节点渐进合并，共用 30 秒节拍；
// 抽屉任务列表仅在该标签激活时请求。

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { cn } from '@/lib/utils'
import { EmptyCard } from '../../components/DetailKit.jsx'
import MeshError from '../../components/MeshError.jsx'
import NodeRef from '../../components/NodeRef.jsx'
import PageLoading from '../../components/PageLoading.jsx'
import Status from '../../components/Status.jsx'
import Version from '../../components/Version.jsx'
import { HASH_QUERY_EVENT, useHashQuery } from '../../hooks/useHashQuery.js'
import { useAutoRefresh, useMeshes } from '../../hooks/useMeshes.js'
import { meshValue } from '../../lib/api.js'
import { agentsRouteHash, drawerTabs, readAgentsRoute } from '../../model/agents-route.js'
import { agentInstalls, installedCount, libraryRows } from '../../model/library-model.js'
import { mcpRows } from '../../model/mcp-model.js'
import { agentModelCount, agentQuotaForModel, hasCallerModelCatalog, mergeModelCatalog, modelCatalogStatus } from '../../model/model-catalog.js'
import { mergeAgentRows, nodeAuthorizations, nodeTrouble, quotaView, sectionState } from '../../model/overview-model.js'
import { isBehind } from '../../model/version-skew.js'
import AgentCard from './AgentCard.jsx'
import AgentDrawer from './AgentDrawer.jsx'
import ModelsView from './ModelsView.jsx'

// 节点分组：节点行（色签 + 版本 + 断线 + 环境授权）+ 卡片网格；
// 哪个节点有问题就写在哪个节点上，不影响其它节点
function NodeGroup({ n, rows, behind, modelCountOf, skillsByAgent, mcpsByAgent, selKey, now, onOpen }) {
  const m = n.info ?? n.chan ?? n.models
  const info = n.info
  const trouble = nodeTrouble(n)
  const authorizations = info?.ok ? nodeAuthorizations(info.result, now) : []
  // 还没回来的不写数字，没读到的是 null，不把 0 当真值
  const countOf = (state, count) => ({ ready: count, failed: () => null, pending: () => undefined })[state]()
  return (
    <section className="mb-8">
      <div className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-1 px-0.5">
        <h2 className="m-0 flex items-center gap-2 text-ui-body font-semibold tracking-normal">
          <NodeRef node={m} size="md" />
        </h2>
        {info?.ok && info.result?.version && <Version value={info.result.version} />}
        {behind && <Status domain="node" value="version-behind" size="md" />}
        {trouble && <Status tone="bad" {...trouble} size="md" />}
        {authorizations.map((auth) => (
          <span
            key={auth.id}
            className={cn(
              'text-ui-caption tabular-nums',
              { bad: 'font-medium text-bad', warn: 'font-medium text-warn', ok: 'text-muted-foreground' }[auth.level],
            )}
            title={auth.title}
          >
            {auth.text}
          </span>
        ))}
      </div>
      {!info?.ok ? (
        <div className="notice error">{info?.error || '观察失败'}</div>
      ) : rows.length === 0 ? (
        <EmptyCard>暂无 Agent</EmptyCard>
      ) : (
        <div className="grid grid-cols-[repeat(auto-fill,minmax(300px,1fr))] gap-4">
          {rows.map((r) => {
            const k = `${r.node}/${r.agent}`
            return (
              <AgentCard
                key={k}
                row={r}
                selected={selKey === k}
                modelCount={countOf(n.states.models, () => modelCountOf(r))}
                callerModels={hasCallerModelCatalog(n.models, r.agent)}
                skillCount={countOf(n.states.skills, () => installedCount(skillsByAgent.get(k) ?? []))}
                mcpCount={countOf(n.states.mcps, () => installedCount(mcpsByAgent.get(k) ?? []))}
                quotaState={n.states.quota}
                now={now}
                onOpen={() => onOpen(r)}
              />
            )
          })}
        </div>
      )}
    </section>
  )
}

export default function Agents({ mesh }) {
  const [tick, setTick] = useState(0)
  useAutoRefresh(() => setTick((t) => t + 1))
  const info = useMeshes('info', {}, mesh, tick)
  const chan = useMeshes('channels', {}, mesh, tick)
  const modelsRes = useMeshes('models', {}, mesh, tick)
  const skillsRes = useMeshes('skills', {}, mesh, tick)
  const mcpsRes = useMeshes('mcps', {}, mesh, tick)
  const [params, updateQuery] = useHashQuery()
  const route = readAgentsRoute(`#/agents?${params}`)
  // 本页会话内 push 出的抽屉条目：关闭时 history.back() 撤销；深链进入的条目 replaceState 去参
  const pushed = useRef(false)

  const infoByVal = new Map(info.meshes.map((m) => [meshValue(m), m]))
  const chanByVal = new Map(chan.meshes.map((m) => [meshValue(m), m]))
  const modelsByVal = new Map(modelsRes.meshes.map((m) => [meshValue(m), m]))
  const skillsByVal = new Map(skillsRes.meshes.map((m) => [meshValue(m), m]))
  const mcpsByVal = new Map(mcpsRes.meshes.map((m) => [meshValue(m), m]))
  // 节点分组顺序沿用 info 段顺序，channels/models-only 节点补尾
  const meshKeys = [...new Set([...info.meshes, ...chan.meshes, ...modelsRes.meshes].map(meshValue))]
  const nodes = meshKeys.map((value) => ({
    value,
    info: infoByVal.get(value),
    chan: chanByVal.get(value) ?? (chan.error ? { ok: false, error: chan.error } : undefined),
    models: modelsByVal.get(value),
    states: {
      quota: sectionState(chan, chanByVal.get(value)),
      models: sectionState(modelsRes, modelsByVal.get(value)),
      skills: sectionState(skillsRes, skillsByVal.get(value)),
      mcps: sectionState(mcpsRes, mcpsByVal.get(value)),
    },
  }))

  // 行合并：info 观察成功的节点才有行（caller 推断依赖 info.agents，info 失败不推断）
  const rowsByNode = new Map()
  const allRows = []
  for (const n of nodes) {
    const rows = n.info?.ok ? mergeAgentRows(n.info, n.info.result, n.chan?.ok ? n.chan.result?.quotas : null) : []
    rowsByNode.set(n.value, rows)
    allRows.push(...rows)
  }

  // 跨节点模型目录：按 modelKey 合并三节点条目，卡片计数、抽屉模型标签、
  // 按模型视图共用一份；quotaOf 供「可用 Agent」胶囊按剩余额度排序（无该 agent 行记 null）
  const catalog = useMemo(() => mergeModelCatalog(modelsRes.meshes), [modelsRes.meshes])
  const rowByKey = new Map(allRows.map((r) => [`${r.node}/${r.agent}`, r]))
  const quotaOf = (key, quotaScope) => agentQuotaForModel(rowByKey.get(key)?.quota ?? null, quotaScope)
  const modelCountOf = (r) => agentModelCount(catalog, `${r.node}/${r.agent}`)
  const skillsByAgent = useMemo(() => agentInstalls(libraryRows(skillsRes.meshes)), [skillsRes.meshes])
  const mcpsByAgent = useMemo(() => agentInstalls(mcpRows(mcpsRes.meshes, 'all')), [mcpsRes.meshes])

  // 深链选中：view=models 或 agent 不存在（含 info 未到）不开抽屉不报错；
  // 渐进合并下节点后到，数据到达即自动打开
  const selected = route.view !== 'models' && route.agent ? (allRows.find((r) => `${r.node}/${r.agent}` === route.agent) ?? null) : null
  const selKey = selected ? route.agent : ''

  const writeRoute = useCallback(
    (patch, { push = false } = {}) => {
      const h = agentsRouteHash(location.hash, { view: route.view, agent: route.agent, tab: route.tab, ...patch })
      if (push) location.hash = h
      else {
        history.replaceState(null, '', h)
        window.dispatchEvent(new Event(HASH_QUERY_EVENT))
      }
    },
    [route.view, route.agent, route.tab],
  )
  const open = useCallback(
    (row) => {
      const key = `${row.node}/${row.agent}`
      pushed.current = true
      writeRoute({ agent: key, tab: route.agent === key ? route.tab : 'overview' }, { push: true })
    },
    [writeRoute, route.agent, route.tab],
  )
  const close = useCallback(() => {
    if (pushed.current) {
      pushed.current = false
      history.back()
    } else writeRoute({ agent: '', tab: '' })
  }, [writeRoute])
  useEffect(() => {
    if (!route.agent) pushed.current = false
  }, [route.agent])
  // 深链进入：选中卡片滚进视口（只纵向，页面横向不动；选中描边由 sel 类保持）
  useEffect(() => {
    if (!selKey) return
    document.querySelector(`[data-agent="${CSS.escape(selKey)}"]`)?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [selKey])

  const setView = (v) => {
    const p = new URLSearchParams(params)
    if (v === 'models') p.set('view', 'models')
    else p.delete('view')
    updateQuery(p)
  }

  const now = new Date()
  const selAgentKey = selected ? `${selected.node}/${selected.agent}` : ''
  const callerModels = selected && hasCallerModelCatalog(modelsByVal.get(meshValue(selected.mesh)), selected.agent)
  const states = selected ? nodes.find(({ value }) => value === meshValue(selected.mesh)).states : {}
  const hasQuota = states.quota !== 'ready' || quotaView(selected, now).kind !== 'na'
  const tabs = drawerTabs({ caller: selected?.caller, callerModels, hasQuota })
  const selModels = selected
    ? catalog
        .filter((m) => Object.hasOwn(m.via, selAgentKey))
        .map((m) => ({
          ...m,
          _agentModels: m.via[selAgentKey].models,
        }))
    : []

  return (
    <>
      {(!info.settled && !info.meshes.length) || (!chan.settled && !chan.meshes.length) ? (
        <PageLoading />
      ) : info.error && !info.meshes.length ? (
        <div className="notice error">{info.error}</div>
      ) : (
        <>
          <div className="toolbar">
            <Tabs value={route.view} onValueChange={setView}>
              <TabsList aria-label="视图切换">
                {[
                  ['agents', '按 Agent'],
                  ['models', '按模型'],
                ].map(([v, l]) => (
                  <TabsTrigger key={v} value={v} className="flex-none px-4 text-ui">
                    {l}
                  </TabsTrigger>
                ))}
              </TabsList>
            </Tabs>
            {route.view === 'models' && modelsRes.settled ? <span className="text-ui text-muted-foreground tabular-nums">{catalog.length} 个模型</span> : null}
          </div>
          {route.view === 'models' ? (
            <>
              <MeshError meshes={modelsRes.meshes} />
              {!modelsRes.settled && !catalog.length ? <PageLoading /> : <ModelsView catalog={catalog} quotaOf={quotaOf} />}
            </>
          ) : (
            nodes.map((n) => (
              <NodeGroup
                key={n.value}
                n={n}
                rows={rowsByNode.get(n.value) ?? []}
                behind={isBehind(n.info, info.meshes)}
                modelCountOf={modelCountOf}
                skillsByAgent={skillsByAgent}
                mcpsByAgent={mcpsByAgent}
                selKey={selKey}
                now={now}
                onOpen={open}
              />
            ))
          )}
        </>
      )}
      <AgentDrawer
        row={selected}
        tabs={tabs}
        tab={tabs.includes(route.tab) ? route.tab : 'overview'}
        now={now}
        tick={tick}
        models={selModels}
        modelStatus={selected ? modelCatalogStatus(modelsByVal.get(meshValue(selected.mesh)), selected.agent, now) : []}
        callerModels={callerModels}
        skills={skillsByAgent.get(selAgentKey) ?? []}
        mcps={mcpsByAgent.get(selAgentKey) ?? []}
        hasQuota={hasQuota}
        states={states}
        tabHash={(t) => agentsRouteHash(location.hash, { agent: route.agent, tab: t })}
        onTab={(k) => writeRoute({ tab: k })}
        onClose={close}
      />
    </>
  )
}
