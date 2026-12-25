// 对话输入框上方的任务条：「● N 件等你决定 ● M 件进行中 ›」。
// 等你决定橙点、进行中绿点，文字同色，无分隔符，整条点击进入任务页。
import { ChevronRight } from 'lucide-react'

export default function AssistantTaskStrip({ deciding = 0, running = 0, onOpen }) {
  if (deciding <= 0 && running <= 0) return null
  return (
    <a
      href="#/assistant/tasks"
      onClickCapture={onOpen}
      data-assistant-task-strip="true"
      className="flex min-h-9 items-center gap-3 rounded-xl border border-line bg-inset px-4 py-1.5 text-ui font-medium text-foreground no-underline transition-colors duration-150 hover:bg-accent hover:no-underline"
    >
      <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1 tabular-nums">
        {deciding > 0 ? (
          <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
            <i aria-hidden="true" className="size-2 shrink-0 rounded-full bg-warn-dot" />
            <span>{deciding} 件等你决定</span>
          </span>
        ) : null}
        {running > 0 ? (
          <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
            <i aria-hidden="true" className="size-2 shrink-0 rounded-full bg-ok-dot" />
            <span>{running} 件进行中</span>
          </span>
        ) : null}
      </span>
      <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-subtle" />
    </a>
  )
}
