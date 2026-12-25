// 节点和 Agent 在一行里的写法：图标加简称，两者的图标一样大。
// icon 只放图标，adaptive 在手机上只剩图标，这两种点一下看全名。
import { Popover, PopoverContent, PopoverTrigger } from './ui/popover.jsx'

export default function CompactRef({ label, icon, name, display = 'short' }) {
  const text = display === 'icon' ? null : <span className="ref-short-label">{name}</span>
  if (display === 'short') {
    return (
      <span className="ref-short" role="img" title={label} aria-label={label}>
        {icon}
        {text}
      </span>
    )
  }
  return (
    <Popover>
      <PopoverTrigger asChild>
        {/* biome-ignore lint/a11y/useSemanticElements: 引用可能嵌在可点击的任务按钮内 */}
        <span
          className={display === 'adaptive' ? 'ref-short ref-adaptive cursor-help' : 'inline-flex shrink-0 cursor-help p-1'}
          role="button"
          tabIndex={0}
          title={label}
          aria-label={label}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault()
              e.stopPropagation()
              e.currentTarget.click()
            }
          }}
          onClick={(e) => {
            e.stopPropagation()
          }}
        >
          {icon}
          {text}
        </span>
      </PopoverTrigger>
      <PopoverContent sideOffset={4} className="z-(--z-popover) w-auto max-w-[90vw] break-all rounded-lg bg-popover px-3 py-2 text-ui-body shadow-lg">
        {label}
      </PopoverContent>
    </Popover>
  )
}
