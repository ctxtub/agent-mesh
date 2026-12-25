// MCP 页：工具 / 连接 / 版本 / 安装情况，认证转发的还有调用记录。页面骨架见 LibraryPage。
import { ChevronRight, KeyRound } from 'lucide-react'
import { useMemo, useState } from 'react'
import { cn } from '@/lib/utils'
import DataTable from '../../components/DataTable.jsx'
import { BlockRow, Cell, CopyValue, EmptyCard, PropRow, Section } from '../../components/DetailKit.jsx'
import RowButton from '../../components/RowButton.jsx'
import Status from '../../components/Status.jsx'
import Tag from '../../components/Tag.jsx'
import { useHashQuery } from '../../hooks/useHashQuery.js'
import { fmtRelative, fmtTime } from '../../lib/format.js'
import { installationOwners } from '../../model/library-model.js'
import { mcpsRoute } from '../../model/library-route.js'
import { hasMissingEnv, mcpRows, paramsOf, shellLine, splitEnvRefs } from '../../model/mcp-model.js'
import LibraryPage, { LibraryDetail, useLibraryDetail } from './LibraryPage.jsx'
import McpCalls from './McpCalls.jsx'
import McpLogin from './McpLogin.jsx'
import { hasCalls } from './mcp-calls-model.js'

// 认证转发：令牌只在主节点，这里只显示状态。
const AUTH_LABEL = { env: '请求头（.env）', oauth: 'OAuth' }
const AUTH_HINT = '在「连接」页登录'
const CHANGE_LABEL = { address: '地址', oauth: 'OAuth 设置', 'scope-tags': '范围标签' }
const changedText = (list) => `登录后改了${list.map((c) => CHANGE_LABEL[c] ?? c).join('、')}`
const ACCEPT_HINT = '令牌照常使用；确认无误后在主节点运行 agent-mesh mcp-lib login <名称> --accept'

const TagsRow = ({ items }) => (
  <Cell className="flex flex-wrap gap-1.5">
    {items.map((item) => (
      <Tag key={item}>{item}</Tag>
    ))}
  </Cell>
)

// ───────── 工具 ─────────
const PARAM_COLUMNS = [
  {
    key: 'name',
    label: '参数',
    nowrap: true,
    render: (param) => (
      <>
        <span className="mono text-ui-caption !text-foreground">{param.name}</span>
        {param.required && <span className="ml-1.5 text-ui-caption text-bad">必填</span>}
      </>
    ),
  },
  { key: 'type', label: '类型', nowrap: true, render: (param) => <span className="mono text-ui-caption text-muted-foreground">{param.type}</span> },
  {
    key: 'description',
    label: '说明',
    render: (param) => <span className="text-ui-caption whitespace-normal text-muted-foreground">{param.description || '—'}</span>,
  },
]

function ToolRow({ tool, open, onToggle }) {
  const params = paramsOf(tool)
  return (
    <div className={cn(open && 'bg-inset')}>
      <RowButton className="flex items-start gap-3 px-4 py-3" onClick={onToggle}>
        <ChevronRight className={cn('mt-0.5 size-4 flex-none text-subtle transition-transform duration-150', open && 'rotate-90')} />
        <span className="min-w-0 flex-1">
          <span className="mono block truncate text-ui font-semibold !text-foreground">{tool.name}</span>
          <span className={cn('mt-0.5 block text-ui-caption text-muted-foreground', open ? 'whitespace-pre-line' : 'truncate')}>{tool.description || '—'}</span>
        </span>
        <span className="mt-0.5 flex-none text-ui-caption text-muted-foreground tabular-nums">{params.length ? `${params.length} 个参数` : '无参数'}</span>
      </RowButton>
      {open && params.length > 0 && (
        <div className="px-4 pb-4 pl-11">
          <div className="overflow-hidden rounded-lg bg-card ring-1 ring-line ring-inset">
            <DataTable
              embedded
              columns={params.some((param) => param.description) ? PARAM_COLUMNS : PARAM_COLUMNS.slice(0, 2)}
              rows={params}
              rowKey={(param) => param.name}
            />
          </div>
        </div>
      )}
    </div>
  )
}

function ToolsTab({ detail }) {
  const { tools = [], blockedTools: blocked = [] } = detail
  const [open, setOpen] = useState(() => new Set())
  const toggle = (name) =>
    setOpen((s) => {
      const n = new Set(s)
      n.has(name) ? n.delete(name) : n.add(name)
      return n
    })
  return (
    <>
      {detail.toolsError && <div className="notice error mx-4 mt-4 mb-0">获取工具清单失败：{detail.toolsError}</div>}
      {tools.length > 0 ? (
        <Section title={blocked.length ? '可用的工具' : undefined} count={tools.length}>
          {tools.map((t) => (
            <ToolRow key={t.name} tool={t} open={open.has(t.name)} onToggle={() => toggle(t.name)} />
          ))}
        </Section>
      ) : detail.toolsError ? null : (
        <EmptyCard>没有工具</EmptyCard>
      )}
      {blocked.length > 0 && (
        <Section title="屏蔽的工具" count={blocked.length}>
          <TagsRow items={blocked} />
        </Section>
      )}
    </>
  )
}

// ───────── 连接 ─────────
function EnvValue({ value, secretKeys }) {
  const parts = splitEnvRefs(value)
  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <span className="mono text-ui-caption break-all !text-foreground">
        {parts.map((part) =>
          part.key ? (
            <span key={part.offset} className="inline-flex items-center gap-1 rounded bg-brand-soft px-1 text-accent-ink">
              <KeyRound className="size-3" />
              {part.key}
            </span>
          ) : (
            part.text
          ),
        )}
      </span>
      {hasMissingEnv(parts, secretKeys) && <span className="text-ui-caption text-bad">.env 中缺少</span>}
    </span>
  )
}

function ConnTab({ detail }) {
  const env = Object.entries(detail.env ?? {})
  const launch = detail.launch ?? {}
  const http = detail.transport === 'http'
  const command = http ? '' : shellLine(detail.command, detail.args)
  const checkedAt = detail.builtin ? null : detail.toolsCheckedAt
  return (
    <div className="max-w-[880px]">
      <Section title="定义">
        <PropRow label="传输方式" value={<Tag>{detail.transport}</Tag>} />
        {http ? (
          <BlockRow label="地址">
            <CopyValue text={detail.url} />
          </BlockRow>
        ) : (
          <BlockRow label="启动命令">
            <CopyValue text={command}>{detail.builtin ? null : <EnvValue value={command} secretKeys={detail.secretKeys ?? []} />}</CopyValue>
          </BlockRow>
        )}
        <PropRow label="工具清单" value={checkedAt ? <span title={fmtTime(checkedAt)}>{fmtRelative(checkedAt)}获取</span> : null} />
      </Section>
      {AUTH_LABEL[detail.auth] ? (
        <Section title="认证">
          <PropRow label="方式" value={AUTH_LABEL[detail.auth]} />
          <PropRow label="凭据" value="只在主节点，由主节点转发" />
          <PropRow label="登录状态" value={detail.authStatus ? <Status domain="mcpAuth" value={detail.authStatus} title="" /> : null} />
          <PropRow label="登录后的改动" value={detail.authChanged?.length ? <span title={ACCEPT_HINT}>{changedText(detail.authChanged)}</span> : null} />
          {detail.auth === 'oauth' ? (
            <div className="px-4 py-3">
              <McpLogin name={detail.name} status={detail.authStatus} />
            </div>
          ) : null}
        </Section>
      ) : null}
      {env.length > 0 ? (
        <Section title="环境变量" count={env.length}>
          {env.map(([key, value]) => (
            <BlockRow key={key} label={<code className="font-mono text-ui-caption">{key}</code>}>
              <EnvValue value={value} secretKeys={detail.secretKeys} />
            </BlockRow>
          ))}
        </Section>
      ) : null}
      {detail.hasSecret && detail.secretKeys?.length ? (
        <Section title="密钥" count={detail.secretKeys.length}>
          <TagsRow items={detail.secretKeys} />
        </Section>
      ) : null}
      <Section title="写入宿主的启动项">
        <BlockRow label={launch.url ? '地址' : '启动命令'}>
          <CopyValue text={launch.url ?? shellLine(launch.command, launch.args)} />
        </BlockRow>
      </Section>
    </div>
  )
}

function McpDetail({ row, tab, setTab, tick }) {
  const { detail, fallback } = useLibraryDetail('mcps', row, tick)
  if (!detail) return fallback
  const tools = detail.tools ?? []
  return (
    <LibraryDetail
      detail={detail}
      version={detail.version}
      tags={
        <>
          <Tag>{detail.transport}</Tag>
          {detail.builtin && <Tag>内置</Tag>}
        </>
      }
      owners={installationOwners(row)}
      stats={[`${tools.length} 个工具`]}
      tab={tab}
      setTab={setTab}
      tabs={[
        { key: 'tools', label: '工具', count: tools.length, content: <ToolsTab detail={detail} /> },
        { key: 'conn', label: '连接', content: <ConnTab detail={detail} /> },
      ]}
      moreTabs={hasCalls(detail) ? [{ key: 'calls', label: '调用', content: <McpCalls detail={detail} mesh={row._mesh} tick={tick} /> }] : []}
      empty="还没有 Agent 接入这个 MCP"
    />
  )
}

const statusTags = (row) => (
  <>
    {row.builtin && <Tag>内置</Tag>}
    {row.authStatus && row.authStatus !== 'connected' && <Status domain="mcpAuth" value={row.authStatus} title={AUTH_HINT} />}
    {row.authChanged?.length > 0 && <Status tone="warn" label="定义已改动" title={ACCEPT_HINT} />}
  </>
)

export default function Mcps({ mesh, list, tick }) {
  const [params] = useHashQuery()
  const { name, tab } = mcpsRoute.read(params)
  const rows = useMemo(() => mcpRows(list.meshes, mesh), [list.meshes, mesh])
  return (
    <LibraryPage noun=" MCP " {...list} rows={rows} selection={name} tab={tab} hrefOf={mcpsRoute.href} tagsOf={statusTags} Detail={McpDetail} tick={tick} />
  )
}
