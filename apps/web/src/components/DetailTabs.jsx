// 详情的标签栏：下划线样式，标签可带数量；窄屏只显示名称，放不下时横向滚动。外面套 ui/tabs 的 Tabs，active 是它的 value。
import { useLayoutEffect, useRef } from 'react'
import { TabsList, TabsTrigger } from '@/components/ui/tabs'
import { cn } from '@/lib/utils'

export default function DetailTabs({ tabs, active, className }) {
  const bar = useRef(null)
  // 选中的标签被挡住时滚到中间，例如手机上从链接直接打开最后一个标签
  // biome-ignore lint/correctness/useExhaustiveDependencies: 换了标签、标签变多时重新量
  useLayoutEffect(() => {
    const tab = bar.current?.querySelector('[data-state="active"]')
    if (!tab) return
    const [box, at] = [bar.current, tab].map((element) => element.getBoundingClientRect())
    if (at.left < box.left || at.right > box.right) bar.current.scrollLeft += (at.left + at.right - box.left - box.right) / 2
  }, [active, tabs.length])
  return (
    <TabsList ref={bar} variant="line" aria-label="详情标签" className={cn('w-full flex-none justify-start p-0 px-3', className)}>
      {tabs.map(({ key, label, count }) => (
        <TabsTrigger key={key} value={key} className="flex-none rounded-none px-3 text-ui-body data-[state=active]:font-semibold max-md:px-2">
          {label}
          {count != null && (
            <small className="rounded-full bg-muted px-1.5 text-ui-caption font-normal text-muted-foreground tabular-nums max-md:hidden">{count}</small>
          )}
        </TabsTrigger>
      ))}
    </TabsList>
  )
}
