// 会话消息：右侧气泡、左侧正文、处理中提示和提示卡。Mesh 任务和助理对话共用。
import { cn } from '@/lib/utils'
import FoldText from '../FoldText.jsx'
import MarkdownView from '../MarkdownView.jsx'
import Status from '../Status.jsx'
import Attachments from './Attachments.jsx'

const BUBBLE = 'max-w-[85%] rounded-2xl rounded-br-md px-4 py-2 text-ui-body leading-relaxed break-words'

/** 会话里各行之间的间距：同组紧挨，新的一问拉开。 */
export const rowGap = ({ kind, tight }, index) => (index === 0 ? '' : tight ? 'mt-1.5' : kind === 'user' || kind === 'day' ? 'mt-6' : 'mt-3')

// document 用于任务说明这类长文：中性底色，按 Markdown 显示，过长时折叠。
export function UserMessage({ text, files = [], document = false, dim = false, meta }) {
  return (
    <div className="flex min-w-0 flex-col items-end gap-1">
      {text ? (
        document ? (
          <div className={cn(BUBBLE, 'bg-muted text-foreground ring-1 ring-hairline ring-inset max-md:max-w-full')}>
            <FoldText text={text} markdown />
          </div>
        ) : (
          <div className={cn(BUBBLE, 'bg-primary whitespace-pre-wrap text-primary-foreground', dim && 'opacity-70')}>{text}</div>
        )
      ) : null}
      <Attachments files={files} end />
      {meta ? <div className="flex items-center gap-1.5 px-1 text-ui-caption text-subtle tabular-nums">{meta}</div> : null}
    </div>
  )
}

export function Reply({ text, live = false, truncated = false }) {
  return (
    <div className="min-w-0 px-1 break-words text-foreground" data-session-live={live || undefined}>
      <MarkdownView text={text} />
      {live ? <TypingDots className="mt-2" /> : null}
      {truncated ? <Status domain="task" value="uncertain" label="已截断" /> : null}
    </div>
  )
}

export function Working({ children }) {
  return (
    <div role="status" className="session-enter flex items-center gap-2 px-1 text-ui text-muted-foreground">
      <TypingDots />
      <span>{children}</span>
    </div>
  )
}

function TypingDots({ className }) {
  return (
    <span aria-hidden="true" className={cn('session-dots flex h-4 items-center gap-1', className)}>
      <i />
      <i />
      <i />
    </span>
  )
}

// 提示卡（提问 / 审批 / 失败 / 取消）：软底 + 同色极细内描边
const NOTICE_TONE = {
  warn: 'bg-warn-bg ring-warn-ring',
  bad: 'bg-bad-bg ring-bad-ring',
  na: 'bg-panel-soft text-muted-foreground ring-row-line',
  approve: 'bg-card shadow-card ring-warn-ring',
}
const HEAD_TONE = { warn: 'text-warn', bad: 'text-bad', na: 'text-muted-foreground' }

export function Notice({ tone, icon: Icon, iconClass, title, children }) {
  return (
    <div className={cn('w-full rounded-xl px-4 py-3 ring-1 ring-inset', NOTICE_TONE[tone])}>
      <div className={cn('mb-1.5 flex items-center gap-1.5 text-ui font-semibold text-foreground last:mb-0', HEAD_TONE[tone])}>
        {Icon ? <Icon aria-hidden="true" className={cn('size-4 flex-none', iconClass)} /> : null}
        <span className="min-w-0">{title}</span>
      </div>
      {children}
    </div>
  )
}
