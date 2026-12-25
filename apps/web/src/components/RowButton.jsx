// 整行或整块可点的按钮：不带按钮外观，内容自由排布，悬停和键盘焦点的样子统一。
import { cn } from '@/lib/utils'

export default function RowButton({ className, ...rest }) {
  return (
    <button
      type="button"
      className={cn(
        'w-full min-w-0 text-left transition-colors duration-150 outline-none hover:bg-fill focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-inset',
        className,
      )}
      {...rest}
    />
  )
}
