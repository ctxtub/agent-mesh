import { Badge } from '@/components/ui/badge'

// 中性小标签：浅底圆角 + 极细内描边
export default function Tag({ children, title, size = 'sm' }) {
  return (
    <Badge variant="secondary" size={size} className="rounded-md bg-muted px-1.5 text-muted-foreground ring-1 ring-hairline ring-inset" title={title}>
      {children}
    </Badge>
  )
}
