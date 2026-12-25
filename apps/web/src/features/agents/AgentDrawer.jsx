// Agent 详情抽屉：头部（身份、状态、快照时间、标签栏）与各标签内容。
import { Tabs } from '@/components/ui/tabs'
import { cn } from '@/lib/utils'
import AgentRef from '../../components/AgentRef.jsx'
import DataTable from '../../components/DataTable.jsx'
import { Cell, Chip, Section } from '../../components/DetailKit.jsx'
import DetailTabs from '../../components/DetailTabs.jsx'
import Drawer from '../../components/Drawer.jsx'
import InstallState from '../../components/InstallState.jsx'
import PageLoading from '../../components/PageLoading.jsx'
import Tag from '../../components/Tag.jsx'
import { fmtRelative, fmtTokens } from '../../lib/format.js'
import { installedCount } from '../../model/library-model.js'
import { mcpsRoute, skillsRoute } from '../../model/library-route.js'
import { modelIdName } from '../../model/model-catalog.js'
import AgentQuota from './AgentQuota.jsx'
import AgentSettings from './AgentSettings.jsx'
import AgentStatus from './AgentStatus.jsx'
import AgentTasks, { RecentAgentTasks } from './AgentTasks.jsx'
import { CALLER_LABEL, CALLER_TITLE } from './labels.js'
import { PriceCell } from './ModelsView.jsx'
import QuotaView from './QuotaView.jsx'

// 模型标签：目录行已按 modelKey 合并，via 含本 Agent 的行；
// ID 列只列本 Agent 的宿主模型 id
const MODEL_TAB_COLS = [
  {
    key: '_name',
    label: '模型',
    width: '30%',
    ellip: true,
    render: (m) => <span title={m.key}>{m.name}</span>,
  },
  {
    key: 'models',
    label: '本 Agent 的模型 ID 和推理档位',
    width: '34%',
    render: (m) => (
      <div className="flex flex-col gap-2">
        {m._agentModels.map((model) => (
          <div key={model.id} className="flex flex-wrap items-center gap-1.5">
            <code className="mono break-all">{modelIdName(model.id)}</code>
            {model.default && <Tag>默认模型</Tag>}
            {model.efforts.map(({ id }) => (
              <Tag key={id}>{id === model.defaultEffort ? `${id}（默认）` : id}</Tag>
            ))}
          </div>
        ))}
      </div>
    ),
  },
  { key: '_ctx', label: '上下文', width: '12%', render: (m) => <span className="mono">{fmtTokens(m.contextWindow)}</span> },
  { key: '_price', label: '价格（输入/输出）', width: '24%', render: (m) => <PriceCell pricing={m.pricing} priceSource={m.priceSource} /> },
]

const CALLER_MODEL_COLS = MODEL_TAB_COLS.slice(0, 2)

// 技能和 MCP 标签：名称进入对应的库页面，版本是这个 Agent 装着的那一版
const installColumns = (route) => [
  {
    key: 'name',
    label: '名称',
    width: '30%',
    ellip: true,
    render: (item) => (
      <a className="cell-link" href={route.href(item.name)}>
        {item.name}
      </a>
    ),
  },
  { key: 'version', label: '版本', width: '26%', nowrap: true, render: (item) => <InstallState {...item} /> },
  { key: 'description', label: '说明', width: '44%', ellip: true, render: (item) => <span title={item.description}>{item.description || '—'}</span> },
]
const SKILL_COLS = installColumns(skillsRoute)
const MCP_COLS = installColumns(mcpsRoute)

// 概况里只列前几个，其余进标签页看
const OVERVIEW_TAGS = 10

function InstallSummary({ noun, items, route, href }) {
  if (!items.length) return null
  return (
    <Section title={noun} count={installedCount(items)} href={href}>
      <Cell className="flex flex-wrap gap-1.5">
        {items.slice(0, OVERVIEW_TAGS).map(({ name, description }) => (
          <a key={name} className="no-underline hover:no-underline" href={route.href(name)}>
            <Tag title={description || undefined}>{name}</Tag>
          </a>
        ))}
      </Cell>
    </Section>
  )
}

function InstallTab({ columns, items }) {
  return (
    <Section>
      <DataTable columns={columns} rows={items} rowKey={(item) => item.name} emptyText="还没有安装" embedded fixed />
    </Section>
  )
}

const Stat = ({ value, label, tone }) => (
  <span className="flex flex-col gap-1.5">
    <b className={cn('text-ui-stat leading-none font-semibold tracking-tight tabular-nums', tone)}>{value}</b>
    <i className="text-ui-caption text-muted-foreground not-italic">{label}</i>
  </span>
)

// 概况标签：额度摘要 + 近一天任务统计（调用方换成角色）+ 最近任务 + 可用模型 + 技能 + MCP
function OverviewTab({ row, now, tabs, models, skills, mcps, tick, tabHash, hasQuota, quotaState }) {
  const t24 = row.infoAgent?.tasks24h
  const hrefOf = (key) => (tabs.includes(key) ? tabHash(key) : undefined)
  const right = hasQuota && 'md:pl-1.5'
  return (
    <>
      <div className={cn('grid grid-cols-1', hasQuota && 'md:grid-cols-2')}>
        {hasQuota && (
          <Section title="额度" href={hrefOf('quota')} className="md:pr-1.5">
            <Cell>
              <QuotaView row={row} now={now} state={quotaState} />
            </Cell>
          </Section>
        )}
        {row.caller ? (
          <Section title="角色" className={right}>
            <Cell className="text-ui-body">只发起任务</Cell>
          </Section>
        ) : (
          <Section title="近一天任务" className={right}>
            <Cell className="grid grid-cols-4 gap-2">
              <Stat value={t24?.total ?? 0} label="总数" />
              <Stat value={t24?.completed ?? 0} label="已完成" tone="text-ok" />
              <Stat value={t24?.failed ?? 0} label="已失败" tone="text-bad" />
              <Stat value={t24?.canceled ?? 0} label="已取消" />
            </Cell>
          </Section>
        )}
      </div>
      {tabs.includes('tasks') && (
        <Section title="最近任务" href={hrefOf('tasks')} bare>
          <RecentAgentTasks row={row} tick={tick} />
        </Section>
      )}
      {models.length > 0 && tabs.includes('models') && (
        <Section title="模型" count={models.length} href={hrefOf('models')}>
          <Cell className="flex flex-wrap gap-1.5">
            {models.slice(0, OVERVIEW_TAGS).map((m) => (
              <Tag key={m.key} title={m.key}>
                {m.name}
              </Tag>
            ))}
          </Cell>
        </Section>
      )}
      <InstallSummary noun="技能" items={skills} route={skillsRoute} href={tabHash('skills')} />
      <InstallSummary noun="MCP" items={mcps} route={mcpsRoute} href={tabHash('mcps')} />
    </>
  )
}

const TAB_LABELS = { overview: '概况', quota: '额度', models: '模型', tasks: '任务', skills: '技能', mcps: 'MCP', settings: '设定' }

/** 标签页的内容：还没回来时占位，没读到时说一句。 */
function Loaded({ state, name, children }) {
  if (state === 'pending') return <PageLoading inline />
  if (state === 'failed') return <div className="notice error">{name}读取失败</div>
  return children
}

/** tabs：这个 Agent 有哪些标签，见 model/agents-route.js。states：额度、模型、技能和 MCP 各到了没有，见 sectionState。 */
export default function AgentDrawer({ row, tabs, tab, now, tick, models, modelStatus, skills, mcps, hasQuota, states, tabHash, onTab, onClose }) {
  const agentKey = row ? `${row.node}/${row.agent}` : ''
  const counts = {
    tasks: row?.infoAgent?.tasks24h?.total ?? 0,
    models: states.models === 'ready' ? models.length : null,
    skills: states.skills === 'ready' ? installedCount(skills) : null,
    mcps: states.mcps === 'ready' ? installedCount(mcps) : null,
  }
  return (
    <Drawer
      wide
      open={Boolean(row)}
      onClose={onClose}
      label={row ? `${row.agent}@${row.node} 详情` : undefined}
      head={
        row ? (
          <div className="flex min-w-0 flex-1 flex-col gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <AgentRef node={row.node} agent={row.agent} size="md" />
              {row.caller ? (
                <Tag size="md" title={CALLER_TITLE}>
                  {CALLER_LABEL}
                </Tag>
              ) : (
                <AgentStatus agent={row.infoAgent} now={now} size="md" touchDetails />
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2 text-ui-caption text-muted-foreground">
              {[
                (row.infoAgent?.checkedAt ?? row.infoAgent?.lastSeenAt) ? `最近检查 ${fmtRelative(row.infoAgent.checkedAt ?? row.infoAgent.lastSeenAt)}` : null,
                hasQuota && row.quota?.updatedAt ? `额度快照 ${fmtRelative(row.quota.updatedAt)}` : null,
              ]
                .filter(Boolean)
                .map((t) => (
                  <Chip key={t}>{t}</Chip>
                ))}
            </div>
            <Tabs value={tab} onValueChange={onTab}>
              <DetailTabs tabs={tabs.map((key) => ({ key, label: TAB_LABELS[key], count: counts[key] }))} active={tab} className="-ml-3 px-0 max-md:-ml-2" />
            </Tabs>
          </div>
        ) : undefined
      }
    >
      {row && tab === 'overview' && (
        <OverviewTab
          row={row}
          now={now}
          tabs={tabs}
          models={models}
          skills={skills}
          mcps={mcps}
          tick={tick}
          tabHash={tabHash}
          hasQuota={hasQuota}
          quotaState={states.quota}
        />
      )}
      {row && tab === 'quota' && (
        <Loaded state={states.quota} name="额度">
          <AgentQuota row={row} now={now} />
        </Loaded>
      )}
      {row && tab === 'models' && (
        <Loaded state={states.models} name="模型">
          <Section title={modelStatus.length ? '模型目录' : undefined} action={modelStatus.join(' · ')}>
            <DataTable columns={row.caller ? CALLER_MODEL_COLS : MODEL_TAB_COLS} rows={models} rowKey={(m) => m.key} emptyText="暂无模型" embedded fixed />
          </Section>
        </Loaded>
      )}
      {row && tab === 'tasks' && <AgentTasks key={agentKey} row={row} tick={tick} />}
      {row && tab === 'skills' && (
        <Loaded state={states.skills} name="技能">
          <InstallTab columns={SKILL_COLS} items={skills} />
        </Loaded>
      )}
      {row && tab === 'mcps' && (
        <Loaded state={states.mcps} name="MCP ">
          <InstallTab columns={MCP_COLS} items={mcps} />
        </Loaded>
      )}
      {row && tab === 'settings' && <AgentSettings key={agentKey} row={row} tick={tick} />}
    </Drawer>
  )
}
