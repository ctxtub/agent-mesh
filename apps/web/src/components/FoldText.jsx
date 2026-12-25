import { useState } from 'react'
import { Button } from '@/components/ui/button'
import MarkdownView from './MarkdownView.jsx'

// 长文按行折叠；展开后随外层正文滚动，不另起滚动条。
export default function FoldText({ text, className = '', markdown = false, lines: limit = 12 }) {
  const [expanded, setExpanded] = useState(false)
  const lines = String(text ?? '').split('\n')
  const long = lines.length > limit
  const shown = long && !expanded ? lines.slice(0, limit).join('\n') : lines.join('\n')
  return (
    <div className="min-w-0">
      <div className={className}>{markdown ? <MarkdownView text={shown} /> : shown}</div>
      {long && (
        <Button
          type="button"
          variant="link"
          size="xs"
          className="mt-1 h-6 px-0 text-ui font-medium has-[>svg]:px-0"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
        >
          {expanded ? '收起' : `展开全文（共 ${lines.length} 行）`}
        </Button>
      )}
    </div>
  )
}
