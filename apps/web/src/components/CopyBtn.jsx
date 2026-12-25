import { Check, Copy } from 'lucide-react'
import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'

function copyText(text, done) {
  if (navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(text).then(done, () => {})
    return
  }
  const ta = document.createElement('textarea')
  ta.value = text
  ta.style.position = 'fixed'
  ta.style.opacity = '0'
  document.body.appendChild(ta)
  ta.select()
  try {
    document.execCommand('copy')
    done()
  } catch {
  } finally {
    ta.remove()
  }
}

/** 复制：跟在内容右边时只有图标，和那一行字一样高；单独算一个操作时用 label 写明复制什么。 */
export default function CopyBtn({ text, label }) {
  const [copied, setCopied] = useState(false)
  const name = copied ? '已复制' : (label ?? '复制')
  const Icon = copied ? Check : Copy
  const copy = () => {
    if (!text) return
    copyText(String(text), () => {
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    })
  }
  return (
    <Button
      type="button"
      variant="ghost"
      size={label ? 'xs' : 'icon-xs'}
      className={cn(
        'copy-btn rounded-sm font-normal text-muted-foreground hover:text-foreground',
        label ? 'px-0 hover:bg-transparent has-[>svg]:px-0 dark:hover:bg-transparent' : '-mr-1',
      )}
      onClick={copy}
      title={label ? undefined : name}
      aria-label={name}
    >
      <Icon aria-hidden="true" className={cn('size-icon-sm', copied && 'text-ok')} />
      {label ? name : null}
    </Button>
  )
}
