import { cn } from '@/lib/utils'

/** 行内代码块：等宽小字、浅底圆角；放不下时截断，完整内容在悬停提示里。 */
export default function Code({ children, title, className }) {
  return (
    <code
      className={cn(
        'inline-block max-w-full min-w-0 truncate rounded-md bg-muted px-1.5 py-0.5 align-middle font-mono text-ui-caption text-muted-foreground ring-1 ring-hairline ring-inset',
        className,
      )}
      title={title ?? (typeof children === 'string' ? children : undefined)}
    >
      {children}
    </code>
  )
}
