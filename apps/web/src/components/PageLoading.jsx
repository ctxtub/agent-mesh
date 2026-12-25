import { Skeleton } from '@/components/ui/skeleton'
import { useDelayed } from '../hooks/useTimers.js'

// 内容区公共加载：Skeleton 占位块替代纯文字；200ms 后才出现，快请求不闪。
// 整页版：工具条 + 一张列表卡；inline 版（列表栏/抽屉内）：几行条目。
const ROWS = [72, 58, 84, 66, 48, 78]

export default function PageLoading({ inline = false }) {
  const visible = useDelayed()
  return (
    <div className={`page-loading${inline ? ' page-loading-inline' : ''}`} role="status" aria-label="加载中" aria-busy="true">
      <span className="sr-only">加载中…</span>
      {visible &&
        (inline ? (
          <div className="flex w-full flex-col gap-4 p-4" aria-hidden="true">
            {ROWS.slice(0, 4).map((w) => (
              <div key={w} className="flex items-center gap-3">
                <Skeleton className="size-8 shrink-0 rounded-lg" />
                <div className="flex flex-1 flex-col gap-2">
                  <Skeleton className="h-3 rounded" style={{ width: `${w}%` }} />
                  <Skeleton className="h-2.5 w-1/3 rounded" />
                </div>
              </div>
            ))}
          </div>
        ) : (
          <div className="flex w-full flex-col gap-4" aria-hidden="true">
            <div className="flex items-center gap-3">
              <Skeleton className="h-9 w-56 rounded-lg" />
              <Skeleton className="h-9 w-72 rounded-lg" />
            </div>
            <div className="rounded-xl border border-line p-5">
              <Skeleton className="mb-5 h-3 w-24 rounded" />
              <div className="flex flex-col gap-5">
                {ROWS.map((w) => (
                  <div key={w} className="flex items-center gap-4">
                    <Skeleton className="h-3 w-16 rounded" />
                    <Skeleton className="h-3 rounded" style={{ width: `${w * 0.6}%` }} />
                    <Skeleton className="ml-auto h-5 w-14 rounded-full" />
                  </div>
                ))}
              </div>
            </div>
          </div>
        ))}
    </div>
  )
}
