// 助理面板的编辑件：开关行、下拉行、时间列表和整页表单，与 DetailKit 的属性行同一布局。
// 开关和下拉改了就保存；要输入文字的放进单独的编辑页，点保存才生效。
import { Plus, X } from 'lucide-react'
import { useContext, useEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { cn } from '@/lib/utils'
import { PropRow, Section } from '../../components/DetailKit.jsx'
import { DetailPage, PanelContext, PanelError } from './AssistantKit.jsx'

// 一次写操作：进行中禁用控件，失败把原因留在页面上。run 返回是否成功。
export function useSaving() {
  const [state, setState] = useState({ saving: false, error: '' })
  const busy = useRef(false)
  const run = async (work) => {
    if (busy.current) return false
    busy.current = true
    setState({ saving: true, error: '' })
    let error = ''
    try {
      await work()
    } catch (err) {
      error = err?.message || '没有保存成功，请重试'
    }
    busy.current = false
    setState({ saving: false, error })
    return !error
  }
  return { ...state, run }
}

export function SwitchRow({ id, label, value, tone, ...props }) {
  return (
    <PropRow label={label} htmlFor={id} value={value} tone={tone}>
      {/* 触屏上开关的触控区由 .assistant-switch-hit 撑到 44×44 */}
      <span className="assistant-switch-hit">
        <Switch id={id} {...props} />
      </span>
    </PropRow>
  )
}

// options：[值, 名称][]。当前值不在选项里时补在最前面。
export function SelectRow({ id, label, value, options, disabled, onChange }) {
  const current = String(value ?? '')
  const list = options.map(([key, name]) => [String(key), name])
  if (current && !list.some(([key]) => key === current)) list.unshift([current, current])
  return (
    <PropRow label={label} htmlFor={id}>
      <Select value={current} onValueChange={(next) => next && next !== current && onChange(next)} disabled={disabled}>
        <SelectTrigger id={id} size="sm" className="assistant-filter -mr-2 min-w-0 shrink border-0 bg-transparent px-2 shadow-none dark:bg-transparent">
          <SelectValue />
        </SelectTrigger>
        <SelectContent position="popper" align="end" className="z-(--z-popover) max-h-72">
          {list.map(([key, name]) => (
            <SelectItem key={key} value={key}>
              {name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </PropRow>
  )
}

// 放输入框的卡片
export function Fields({ children }) {
  return (
    <Section>
      <div className="flex flex-col gap-4 px-4 py-4">{children}</div>
    </Section>
  )
}

// 名称在上、输入框在下，用于标题和正文
export function Field({ label, htmlFor, children }) {
  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={htmlFor} className="text-ui-caption font-semibold text-muted-foreground">
        {label}
      </label>
      {children}
    </div>
  )
}

const DATE_INPUT = 'w-auto shrink-0 tabular-nums'

export function DateRow({ id, label, value, empty, onChange }) {
  return (
    <PropRow label={label} htmlFor={id} value={value ? '' : empty}>
      <Input id={id} type="datetime-local" value={value} onChange={(e) => onChange(e.target.value)} className={DATE_INPUT} />
      <IconButton label={`清空${label}`} icon={X} onClick={() => onChange('')} hidden={!value} />
    </PropRow>
  )
}

export function TimeRow({ id, label, value, onChange, onRemove }) {
  return (
    <PropRow label={label} htmlFor={id}>
      <Input id={id} type="time" required value={value} onChange={(e) => onChange(e.target.value)} className={DATE_INPUT} />
      {onRemove ? <IconButton label={`删除${label}`} icon={X} onClick={onRemove} /> : null}
    </PropRow>
  )
}

// hidden：按钮不出现但位置留着，上下几行的输入框才对得齐
function IconButton({ label, icon: Icon, onClick, hidden = false }) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-sm"
      aria-label={label}
      onClick={onClick}
      className={cn('-mr-1.5 shrink-0 text-muted-foreground', hidden && 'invisible')}
    >
      <Icon aria-hidden="true" />
    </Button>
  )
}

const MAX_TIMES = 12

export function TimesField({ times, onChange }) {
  // 编辑中时间可能重复，位置就是它的身份
  const rows = times.map((time, index) => ({ id: `time-${index}`, time }))
  return (
    <>
      {rows.map(({ id, time }, index) => (
        <TimeRow
          key={id}
          id={id}
          label={times.length > 1 ? `时间 ${index + 1}` : '时间'}
          value={time}
          onChange={(next) => onChange(times.map((t, i) => (i === index ? next : t)))}
          onRemove={times.length > 1 ? () => onChange(times.filter((_, i) => i !== index)) : undefined}
        />
      ))}
      {times.length < MAX_TIMES ? (
        <div className="px-2 py-1">
          <Button type="button" variant="ghost" size="sm" onClick={() => onChange([...times, times.at(-1) ?? '09:00'])} className="text-muted-foreground">
            <Plus aria-hidden="true" />
            添加时间
          </Button>
        </div>
      ) : null}
    </>
  )
}

// 编辑页：底部保存与取消。改过还没保存时，返回前先确认。
export function FormPage({ title, dirty, saving, error, onSubmit, children }) {
  const { back, guard } = useContext(PanelContext)
  useEffect(() => {
    guard.current = () => !dirty || window.confirm('改动还没有保存，确定离开？')
    return () => {
      guard.current = null
    }
  }, [guard, dirty])
  return (
    <form
      className="flex h-full min-h-0 flex-col"
      onSubmit={(event) => {
        event.preventDefault()
        void onSubmit()
      }}
    >
      <DetailPage
        title={title}
        footer={
          <>
            <Button type="submit" size="sm" disabled={saving || !dirty}>
              {saving ? '正在保存…' : '保存'}
            </Button>
            <Button type="button" variant="outline" size="sm" disabled={saving} onClick={back}>
              取消
            </Button>
          </>
        }
      >
        <PanelError>{error}</PanelError>
        {children}
      </DetailPage>
    </form>
  )
}
