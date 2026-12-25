import { cn } from '@/lib/utils'
import Code from './Code.jsx'

/** 模型名（可带推理档位），一律等宽；tag 用于和状态、耗时并排的场景。 */
export default function ModelName({ model, effort, tag = false, className }) {
  const text = [model || '默认', effort].filter(Boolean).join(' · ')
  if (tag) return <Code className={className}>{text}</Code>
  return (
    <code className={cn('inline-block max-w-full min-w-0 truncate align-middle font-mono', className)} title={text}>
      {text}
    </code>
  )
}
