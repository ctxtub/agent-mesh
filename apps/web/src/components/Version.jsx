import { cn } from '@/lib/utils'

/** 版本号统一写成 v7.2.0；没有版本时不占位。 */
export default function Version({ value, className }) {
  if (!value) return null
  return <span className={cn('flex-none text-ui-caption text-muted-foreground tabular-nums', className)}>v{value}</span>
}
