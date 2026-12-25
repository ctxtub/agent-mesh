// 技能页和 MCP 页共用的骨架：左栏条目、右栏头部、版本表和安装情况。
// 选中项和标签写在 hash 里，切换条目产生历史记录，切换标签不产生；上下快捷键移动选中。
import { useCallback, useEffect, useMemo } from 'react'
import { Tabs, TabsContent } from '@/components/ui/tabs'
import AgentRef from '../../components/AgentRef.jsx'
import DataTable from '../../components/DataTable.jsx'
import DetailTabs from '../../components/DetailTabs.jsx'
import Empty from '../../components/Empty.jsx'
import MasterDetail, { MasterCount, MasterItem, MasterTitle } from '../../components/MasterDetail.jsx'
import MeshError from '../../components/MeshError.jsx'
import PageLoading from '../../components/PageLoading.jsx'
import Tag from '../../components/Tag.jsx'
import Version from '../../components/Version.jsx'
import { HASH_QUERY_EVENT } from '../../hooks/useHashQuery.js'
import { useMeshes } from '../../hooks/useMeshes.js'
import { openMobileDetail, useMobileMasterDetail } from '../../hooks/useMobileLayout.js'
import { fmtRelative, fmtTime } from '../../lib/format.js'
import { OPERATOR } from '../../lib/roles.js'
import { agentOwners, groupOwnersByNode, installHosts, parseOrigin, versionRows } from '../../model/library-model.js'
import InstallationCards from './InstallationCards.jsx'
import InstallationTags from './InstallationTags.jsx'

/**
 * noun      条目叫什么，直接拼进中文句子，英文名两边带空格
 * meshes、settled、current、error 是列表的查询，见 lib/mesh-query.js
 * rows      左栏条目，已排好序
 * selection hash 里选中的名称
 * hrefOf    (条目名, 标签) => hash
 * Detail    右栏，收到 row 和 setTab
 */
export default function LibraryPage({ noun, meshes, settled, current, error, rows, selection, tab, hrefOf, tagsOf, Detail, ...detail }) {
  const layout = useMobileMasterDetail(selection)
  const { mobile } = layout
  const name = selection || (!mobile && rows[0]?.name) || ''
  const selected = rows.find((row) => row.name === name)
  const hosts = useMemo(() => installHosts(rows), [rows])
  const select = useCallback(
    (row) => {
      if (mobile) openMobileDetail(hrefOf(row.name, tab))
      else location.hash = hrefOf(row.name, tab)
    },
    [mobile, hrefOf, tab],
  )
  const setTab = (next) => {
    history.replaceState(history.state, '', hrefOf(name, next))
    window.dispatchEvent(new Event(HASH_QUERY_EVENT))
  }
  useEffect(() => {
    const onShortcut = ({ detail: action }) => {
      if (!['previous', 'next'].includes(action) || !rows.length) return
      const current = rows.findIndex((row) => row.name === name)
      const step = action === 'previous' ? -1 : 1
      select(rows[current < 0 ? 0 : Math.max(0, Math.min(rows.length - 1, current + step))])
    }
    window.addEventListener('console-shortcut', onShortcut)
    return () => window.removeEventListener('console-shortcut', onShortcut)
  }, [rows, name, select])

  const waiting = !settled && !rows.length
  const readable = meshes.some((m) => m.ok)
  const list = () => {
    if (waiting) return <PageLoading inline />
    return (
      <>
        {error && !readable ? (
          <div className="p-3">
            <div className="notice error m-0">{error}</div>
          </div>
        ) : null}
        <MeshError meshes={meshes} />
        {readable && !rows.length ? <Empty>暂无{noun}</Empty> : null}
        {rows.map((row) => (
          <LibraryItem key={row._key} row={row} hosts={hosts} tags={tagsOf?.(row)} active={row === selected} onSelect={() => select(row)} />
        ))}
      </>
    )
  }
  return (
    <MasterDetail
      name={noun}
      layout={layout}
      toolbar={<MasterCount pending={waiting}>{readable ? `${rows.length} 个${noun}` : null}</MasterCount>}
      title={name}
      list={list()}
    >
      {selected ? (
        <Detail key={selected.name} row={selected} tab={tab} setTab={setTab} {...detail} />
      ) : !settled || (name && !current) ? (
        <PageLoading inline />
      ) : readable ? (
        <div className="flex flex-1 items-center justify-center">
          <Empty>{name ? `没有找到 ${name}` : `选择左侧${noun}查看详情`}</Empty>
        </div>
      ) : mobile ? (
        list()
      ) : null}
    </MasterDetail>
  )
}

function LibraryItem({ row, hosts, tags, active, onSelect }) {
  return (
    <MasterItem active={active} onSelect={onSelect} className="flex-col gap-1.5">
      <div className="flex min-w-0 items-center gap-2">
        <MasterTitle active={active}>{row.name}</MasterTitle>
        <Version value={row.version ?? row.currentVersion} />
        {tags}
        <span className="ml-auto flex-none text-ui-caption text-muted-foreground tabular-nums" title={fmtTime(row.updatedAt)}>
          {fmtRelative(row.updatedAt)}
        </span>
      </div>
      <div className="truncate text-ui-caption text-muted-foreground" title={row.description}>
        {row.description || '—'}
      </div>
      <InstallationTags row={row} hosts={hosts} />
    </MasterItem>
  )
}

/** 取一个条目的详情；section 是 skills 或 mcps。读到之前给出占位或错误。 */
export function useLibraryDetail(section, row, tick) {
  const { meshes, settled, error } = useMeshes(section, { name: row.name }, row._mesh, tick)
  const found = meshes.find((m) => m.ok)
  if (found) return { detail: found.result }
  if (!settled) return { fallback: <PageLoading inline /> }
  return {
    fallback: (
      <div className="p-4">
        <div className="notice error">{error || meshes[0]?.error || '读取失败'}</div>
      </div>
    ),
  }
}

/** 写入者：Agent 或管理员。 */
function Writer({ origin, size }) {
  const { node, agent } = parseOrigin(origin)
  return node || agent ? <AgentRef size={size} node={node} agent={agent || OPERATOR} /> : '—'
}

/**
 * 详情：头部和标签页。
 * builtin 为真时不是由谁写入的，而是随 Mesh 发布；stats 是写入信息后面的几项数字。
 * tabs 是 { key, label, count, content }，版本和安装情况由这里接在后面，moreTabs 再往后排。
 * 节点副本不算 Agent，与库里不一致时才列出来。
 */
export function LibraryDetail({ detail, version, tags, owners, callers, stats, tab, setTab, tabs, versionColumns = [], moreTabs = [], empty }) {
  const agents = agentOwners(owners)
  const shown = owners.filter(({ nodeCopy, state }) => !nodeCopy || state !== 'ok')
  const all = [
    ...tabs,
    { key: 'versions', label: '版本', count: detail.versions?.length ?? 0, content: <VersionTable detail={detail} columns={versionColumns} /> },
    {
      key: 'dist',
      label: '安装情况',
      count: agents.length,
      content: (
        <div className="min-w-0 p-4">
          <InstallationCards owners={shown} callers={callers} empty={empty} />
        </div>
      ),
    },
    ...moreTabs,
  ]
  const active = all.some(({ key }) => key === tab) ? tab : all[0].key
  return (
    <>
      <div className="flex-none px-6 pt-5 pb-3">
        <div className="flex min-w-0 items-center gap-2">
          <h2 className="m-0 min-w-0 truncate text-ui-heading font-semibold tracking-tight max-md:hidden">{detail.name}</h2>
          <Version value={version} className="text-ui" />
          {tags}
        </div>
        <div className="my-2 text-ui-body leading-relaxed break-words whitespace-pre-wrap">{detail.description || '—'}</div>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-ui-caption text-muted-foreground [&>span]:inline-flex [&>span]:items-center [&>span]:gap-1.5 [&>span]:whitespace-nowrap [&_b]:font-medium [&_b]:text-foreground">
          {detail.builtin ? (
            <span>
              随 Mesh <b>v{version}</b> 发布
            </span>
          ) : (
            <span>
              由 <Writer size="md" origin={detail.origin} /> 于 <b>{fmtTime(detail.updatedAt)}</b> 写入
            </span>
          )}
          {[...stats, `${agents.length} 个 Agent · ${groupOwnersByNode(agents).length} 个节点`].map((text) => (
            <span key={text}>{text}</span>
          ))}
        </div>
      </div>
      <Tabs value={active} onValueChange={setTab} className="min-h-0 flex-1 gap-0">
        <DetailTabs tabs={all} active={active} />
        <div className="min-h-0 flex-1 overflow-auto bg-canvas">
          {all.map(({ key, content }) => (
            <TabsContent key={key} value={key}>
              {content}
            </TabsContent>
          ))}
        </div>
      </Tabs>
    </>
  )
}

function VersionTable({ detail, columns }) {
  return (
    <div className="min-w-0 p-4">
      <DataTable
        rows={versionRows(detail.versions, detail.currentVersion ?? detail.version)}
        rowKey={(row) => row.version}
        emptyText="暂无历史版本"
        columns={[
          {
            key: 'version',
            label: '版本',
            nowrap: true,
            render: (row) => (
              <span className="inline-flex items-center gap-1.5">
                <Version value={row.version} className="text-ui font-semibold text-foreground" />
                {row.current && <Tag>当前</Tag>}
              </span>
            ),
          },
          {
            key: 'updatedAt',
            label: '发布时间',
            nowrap: true,
            render: (row) => <span className="text-muted-foreground tabular-nums">{fmtTime(row.updatedAt)}</span>,
          },
          { key: 'origin', label: '写入者', render: (row) => (detail.builtin ? 'Mesh' : <Writer origin={row.origin} />) },
          ...columns,
        ]}
      />
    </div>
  )
}
