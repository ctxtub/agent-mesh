// 技能页：说明 / 文件 / 版本 / 安装情况。页面骨架见 LibraryPage。
import { ChevronDown, ChevronRight } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { cn } from '@/lib/utils'
import CopyBtn from '../../components/CopyBtn.jsx'
import { PropRow, Rows } from '../../components/DetailKit.jsx'
import MarkdownView from '../../components/MarkdownView.jsx'
import PageLoading from '../../components/PageLoading.jsx'
import RowButton from '../../components/RowButton.jsx'
import { SURFACE } from '../../components/surface.js'
import { useHashQuery } from '../../hooks/useHashQuery.js'
import { useAutoRefresh, useMeshes } from '../../hooks/useMeshes.js'
import { api } from '../../lib/api.js'
import { fmtBytes } from '../../lib/format.js'
import { installationOwners, libraryRows, sortLibraryRows } from '../../model/library-model.js'
import { skillsRoute } from '../../model/library-route.js'
import { mergeAgentRows } from '../../model/overview-model.js'
import { scopeKeys, skillInScope } from '../../model/scope.js'
import { groupFiles, isPreviewable, isSensitiveFile, splitFrontmatter } from '../../model/skill-model.js'
import LibraryPage, { LibraryDetail, useLibraryDetail } from './LibraryPage.jsx'

function DocTab({ text }) {
  const fm = useMemo(() => splitFrontmatter(text), [text])
  const bodyRef = useRef(null)
  const [heads, setHeads] = useState([])
  // biome-ignore lint/correctness/useExhaustiveDependencies: 正文变化后重新收集一、二级标题
  useEffect(() => {
    const seen = new Map()
    setHeads(
      [...(bodyRef.current?.querySelectorAll('h1,h2') ?? [])].map((el) => {
        const text = el.textContent
        const n = (seen.get(text) ?? 0) + 1
        seen.set(text, n)
        return { text, id: `${text}#${n}` }
      }),
    )
  }, [fm.body])
  const jump = (i) => bodyRef.current?.querySelectorAll('h1,h2')[i]?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  return (
    <div className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-6 p-4 min-[1280px]:grid-cols-[minmax(0,1fr)_200px]">
      <div className="flex max-w-[880px] min-w-0 flex-col gap-4">
        {fm.shown.length > 0 && (
          <Rows>
            {fm.shown.map((s) => (
              <PropRow key={s.label} {...s} />
            ))}
          </Rows>
        )}
        <Rows>
          <div ref={bodyRef} className="px-5 py-4">
            <MarkdownView text={fm.body} />
          </div>
        </Rows>
      </div>
      {heads.length > 1 && (
        <nav className="sticky top-0 hidden flex-col gap-0.5 self-start border-l border-line pl-3 text-ui-caption min-[1280px]:flex" aria-label="目录">
          <div className="mb-1 text-muted-foreground">目录</div>
          {heads.map((h, i) => (
            <RowButton
              key={h.id}
              className="truncate rounded-md py-1 text-ui-caption text-muted-foreground hover:bg-transparent hover:text-foreground"
              onClick={() => jump(i)}
              title={h.text}
            >
              {h.text}
            </RowButton>
          ))}
        </nav>
      )}
    </div>
  )
}

function FilesTab({ detail, mesh, name, version }) {
  const files = detail.files ?? []
  const { groups, hidden } = useMemo(() => groupFiles(files), [files])
  const [sel, setSel] = useState('SKILL.md')
  const [closed, setClosed] = useState(() => new Set())
  const [view, setView] = useState({ state: 'idle' })
  const file = files.find((f) => f.path === sel)
  const filePath = file?.path
  const sensitive = Boolean(file) && isSensitiveFile(file.path)
  const textual = Boolean(file) && !sensitive && isPreviewable(file.mediaType)
  useEffect(() => {
    if (!filePath || !textual) {
      setView({ state: 'idle' })
      return
    }
    let alive = true
    setView({ state: 'loading' })
    api('skills', { name, version, file: filePath }, mesh)
      .then((ms) => {
        if (!alive) return
        const m = (ms ?? []).find((x) => x.ok)
        const err = ms?.[0]?.error || '读取失败'
        if (!m) setView(/Not a text file/.test(err) ? { state: 'binary' } : { state: 'error', text: err })
        else setView({ state: 'ok', text: m.result?.text ?? '' })
      })
      .catch((e) => alive && setView({ state: 'error', text: e?.message ?? String(e) }))
    return () => {
      alive = false
    }
  }, [filePath, textual, name, version, mesh])
  const toggle = (dir) =>
    setClosed((s) => {
      const n = new Set(s)
      n.has(dir) ? n.delete(dir) : n.add(dir)
      return n
    })
  const note = 'm-0 p-4 text-ui text-muted-foreground'
  return (
    <div className="grid min-w-0 grid-cols-[minmax(0,300px)_minmax(0,1fr)] items-start gap-3 p-4 max-[1100px]:grid-cols-[minmax(0,1fr)]">
      <div className={cn(SURFACE, 'p-1.5 text-ui-caption')}>
        {groups.map((g) => (
          <div key={g.dir || '.'}>
            {g.dir && (
              <RowButton
                className="flex items-center justify-between gap-2 rounded-md px-2 py-1.5 text-ui-caption text-muted-foreground"
                onClick={() => toggle(g.dir)}
              >
                <span className="inline-flex items-center gap-1">
                  {closed.has(g.dir) ? <ChevronRight className="size-icon-sm" /> : <ChevronDown className="size-icon-sm" />}
                  {g.dir}/
                </span>
                <small>{g.files.length}</small>
              </RowButton>
            )}
            {!closed.has(g.dir) &&
              g.files.map((f) => (
                <RowButton
                  key={f.path}
                  className={cn(
                    'flex items-center justify-between gap-2 rounded-md py-1.5 pr-2 text-ui-caption',
                    f.path === sel && 'bg-brand-soft text-accent-ink hover:bg-brand-soft',
                  )}
                  style={{ paddingLeft: g.dir ? 26 : 8 }}
                  onClick={() => setSel(f.path)}
                  title={f.path}
                >
                  <span className="mono min-w-0 truncate !text-inherit">{f.name}</span>
                  <small className="flex-none text-muted-foreground">{fmtBytes(f.bytes)}</small>
                </RowButton>
              ))}
          </div>
        ))}
        {hidden > 0 && <div className="px-2 pt-2 pb-1 text-muted-foreground">已隐藏 {hidden} 个缓存文件（__pycache__）</div>}
        {files.length === 0 && <div className="px-2 py-1.5 text-muted-foreground">无文件</div>}
      </div>
      <div className={cn(SURFACE, 'min-h-[200px] min-w-0 overflow-hidden')}>
        {file ? (
          <>
            <div className="flex items-center gap-2 px-4 py-2 text-ui-caption">
              <span className="mono min-w-0 truncate">{file.path}</span>
              <span className="ml-auto flex-none text-muted-foreground">
                {fmtBytes(file.bytes)} · {file.mediaType ?? '未知类型'}
              </span>
              {view.state === 'ok' && <CopyBtn text={view.text} />}
            </div>
            {sensitive && <p className={note}>该文件可能含密钥，控制台不提供预览</p>}
            {((!textual && !sensitive) || view.state === 'binary') && <p className={note}>非文本文件，不提供预览。</p>}
            {view.state === 'loading' && <PageLoading inline />}
            {view.state === 'error' && <div className="notice error m-3">{view.text}</div>}
            {view.state === 'ok' && <pre className="m-0 border-0 bg-code px-4 py-3 font-mono text-ui-caption break-words whitespace-pre-wrap">{view.text}</pre>}
          </>
        ) : (
          <p className={note}>选择左侧文件查看内容</p>
        )}
      </div>
    </div>
  )
}

const VERSION_COLUMNS = [
  { key: 'files', label: '文件' },
  { key: 'bytes', label: '大小', nowrap: true, render: (row) => fmtBytes(row.bytes) },
]

function SkillDetail({ row, tab, setTab, callers, tick }) {
  const { detail: loaded, fallback } = useLibraryDetail('skills', row, tick)
  if (!loaded) return fallback
  const detail = { ...row, ...loaded }
  const version = detail.version ?? detail.currentVersion
  const files = detail.files ?? []
  return (
    <LibraryDetail
      detail={detail}
      version={version}
      owners={installationOwners(row, loaded.distributions)}
      callers={callers}
      stats={[`${files.length} 个文件 · ${fmtBytes(files.reduce((sum, file) => sum + (file.bytes ?? 0), 0))}`]}
      tab={tab}
      setTab={setTab}
      tabs={[
        { key: 'doc', label: '说明', content: <DocTab text={detail.skillMd} /> },
        { key: 'files', label: '文件', count: files.length, content: <FilesTab detail={detail} mesh={row._mesh} name={row.name} version={version} /> },
      ]}
      versionColumns={VERSION_COLUMNS}
      empty="还没有 Agent 装这个技能"
    />
  )
}

export default function Skills({ mesh }) {
  const [tick, setTick] = useState(0)
  useAutoRefresh(() => setTick((t) => t + 1))
  // 技能库与安装记录是全网格数据：始终读全部节点，顶栏节点只作筛选（见 scope.js）
  const list = useMeshes('skills', {}, 'all', tick)
  const info = useMeshes('info', {}, 'all', tick)
  const [params] = useHashQuery()
  const { name, tab } = skillsRoute.read(params)
  const rows = useMemo(() => {
    const keys = scopeKeys(list.meshes, mesh)
    return sortLibraryRows(libraryRows(list.meshes).filter((row) => skillInScope(keys, row)))
  }, [list.meshes, mesh])
  const callers = useMemo(() => {
    const agents = info.meshes.flatMap((m) => (m?.ok ? mergeAgentRows(m, m.result, null) : []))
    return new Set(agents.filter((agent) => agent.caller).map((agent) => `${agent.node}/${agent.agent}`))
  }, [info.meshes])
  return (
    <LibraryPage noun="技能" {...list} rows={rows} selection={name} tab={tab} hrefOf={skillsRoute.href} Detail={SkillDetail} callers={callers} tick={tick} />
  )
}
