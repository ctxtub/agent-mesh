import { Moon, PanelRightOpen, Sun, SunMoon } from 'lucide-react'
import { useEffect } from 'react'
import { Button } from '@/components/ui/button'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'
import ModelName from '../components/ModelName.jsx'
import NodeRef from '../components/NodeRef.jsx'
import Pending from '../components/Pending.jsx'
import { meshValue } from '../lib/api.js'
import { isBehind } from '../model/version-skew.js'
import { nodeFreshness } from './freshness.js'

const THEMES = [
  ['auto', '跟随系统', SunMoon],
  ['light', '浅色', Sun],
  ['dark', '深色', Moon],
]

// 悬停说明：shadcn Tooltip 包一层触发元素
const Tip = ({ text, children }) => (
  <Tooltip>
    <TooltipTrigger asChild>{children}</TooltipTrigger>
    <TooltipContent>{text}</TooltipContent>
  </Tooltip>
)
// 标题旁边：助理页写它用的模型（brain 有值），其他页选看哪个节点
export default function Header({
  onOpenPanel,
  brain,
  mobile,
  menu,
  mesh,
  onMeshChange,
  theme,
  onThemeChange,
  meshList,
  quotaMeshes,
  title,
  voiceBar = null,
  action = null,
}) {
  const { list, ready, failures, nodeFailures, resumedAt } = meshList
  useEffect(() => {
    if (ready && mesh !== 'all' && !list.some((m) => meshValue(m) === mesh)) onMeshChange('all')
  }, [ready, list, mesh, onMeshChange])
  const index = Math.max(
    0,
    THEMES.findIndex(([pref]) => pref === theme),
  )
  const [, mode, ThemeIcon] = THEMES[index]
  return (
    <div id="topbar">
      {menu}
      <span className="page-title">{title}</span>
      {brain?.label ? (
        <span className="topbar-pill">
          <span className="size-1.5 shrink-0 rounded-full bg-ok-dot" />
          <ModelName model={brain.label} />
        </span>
      ) : brain ? (
        brain.waiting && <Pending className="h-7 w-32 rounded-full" />
      ) : (
        <>
          {mobile && (
            <Select value={mesh} onValueChange={onMeshChange}>
              <SelectTrigger className="topbar-pill mobile-scope" aria-label="视图范围">
                <SelectValue />
              </SelectTrigger>
              <SelectContent position="popper" align="start">
                <SelectItem value="all">全部</SelectItem>
                {list.map((m) => (
                  <SelectItem key={meshValue(m)} value={meshValue(m)}>
                    <NodeRef node={m} variant="plain" />
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
          <ToggleGroup
            type="single"
            size="sm"
            spacing={1}
            value={mesh}
            onValueChange={(v) => v && onMeshChange(v)}
            aria-label="视图范围"
            className="scope ml-4 h-9 shrink-0 rounded-lg bg-muted p-1 ring-1 ring-hairline ring-inset"
          >
            <ToggleGroupItem
              value="all"
              className="h-7 rounded-md px-3 text-ui font-medium text-muted-foreground transition-[color,background-color,box-shadow] duration-150 hover:bg-transparent hover:text-foreground aria-checked:bg-panel-raised aria-checked:text-foreground aria-checked:shadow-control"
            >
              全部
            </ToggleGroupItem>
            {list.map((m) => {
              const value = meshValue(m)
              const health = nodeFreshness({
                info: m,
                channels: quotaMeshes?.find((q) => meshValue(q) === value),
                failures: Math.max(failures, nodeFailures[m.nodeId ?? m.alias] ?? 0),
                resumedAt,
              })
              const reason = health.reason || (isBehind(m, list) ? '版本落后' : '')
              return (
                <Tip key={value} text={reason || '节点信息正常'}>
                  <ToggleGroupItem
                    value={value}
                    className="gap-1.5 h-7 rounded-md px-3 text-ui font-medium text-muted-foreground transition-[color,background-color,box-shadow] duration-150 hover:bg-transparent hover:text-foreground aria-checked:bg-panel-raised aria-checked:text-foreground aria-checked:shadow-control"
                  >
                    <NodeRef node={m} variant="plain" />
                    {reason ? (
                      <i
                        className={cn('size-1.5 shrink-0 rounded-full bg-current', health.tone === 'bad' ? 'text-bad' : 'text-warn')}
                        role="img"
                        aria-label={reason}
                      />
                    ) : null}
                  </ToggleGroupItem>
                </Tip>
              )
            })}
          </ToggleGroup>
        </>
      )}
      <div className="topbar-actions ml-auto flex shrink-0 items-center gap-1 md:gap-2">
        {action ? (
          <Button asChild variant="outline" size="sm" className="shrink-0">
            <a href={action.href}>{action.label}</a>
          </Button>
        ) : null}
        {voiceBar}
        {onThemeChange && (
          <Tip text={`主题：${mode}；点击切换到${THEMES[(index + 1) % 3][1]}`}>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="theme-button shrink-0 rounded-lg text-muted-foreground hover:text-foreground"
              aria-label={`主题：${mode}`}
              onClick={() => onThemeChange(THEMES[(index + 1) % 3][0])}
            >
              <ThemeIcon className="size-icon-md max-md:size-icon-lg" />
            </Button>
          </Tip>
        )}
        {onOpenPanel && (
          <Tip text="打开助理面板">
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="打开助理面板"
              onClick={onOpenPanel}
              className="nav-control rounded-lg text-muted-foreground hover:text-foreground"
            >
              <PanelRightOpen className="size-icon-lg" strokeWidth={2} aria-hidden="true" />
            </Button>
          </Tip>
        )}
      </div>
    </div>
  )
}
