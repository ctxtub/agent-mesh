import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'
import { REFRESH_MS } from '../hooks/useMeshes.js'
import { livePill, liveTip } from './freshness.js'

// 数据同步状态：「实时 / 离线」两态，还没问到（null）时只占位置不显示。
// 刷新节拍与上次更新时间在说明里，悬停或点击都能打开（触屏没有悬停）
export default function LiveStatus({ up, refreshedAt }) {
  const [open, setOpen] = useState(false)
  return (
    <Tooltip open={open} onOpenChange={setOpen}>
      <TooltipTrigger asChild>
        <Button
          type="button"
          variant="link"
          className={cn('live-status cursor-default gap-1.5 p-0 select-none hover:no-underline', up ? 'text-ok' : 'text-bad', up === null && 'invisible')}
          // 不随获得焦点弹出：手机抽屉打开时焦点会落到这里；键盘用户按回车即可打开
          onFocus={(e) => e.preventDefault()}
          onClick={(e) => {
            e.preventDefault()
            setOpen((o) => !o)
          }}
        >
          <i className={cn('size-1.5 shrink-0 rounded-full', up ? 'bg-ok-dot ring-3 ring-ok-ring' : 'bg-bad-dot')} />
          {livePill(up)}
        </Button>
      </TooltipTrigger>
      <TooltipContent>{liveTip({ up, intervalMs: REFRESH_MS, refreshedAt })}</TooltipContent>
    </Tooltip>
  )
}
