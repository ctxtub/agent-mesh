import { Skeleton } from '@/components/ui/skeleton'
import { cn } from '@/lib/utils'
import { useDelayed } from '../hooks/useTimers.js'

/** 一个还没取到的值：占住位置，200 毫秒后才显出灰块，快请求不闪。大小由 className 定。 */
export default function Pending({ className }) {
  const visible = useDelayed()
  return <Skeleton aria-hidden="true" className={cn(!visible && 'invisible', className)} />
}
