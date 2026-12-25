// 助理输入区：附件、文本、语音通话、发送放在同一个圆角容器里，聚焦态作用于整个容器。
// 有在途轮次且没写新内容时，发送位换成停止；写了内容仍可发送，排在后面处理。
import { ArrowUp, FileText, LoaderCircle, Paperclip, Phone, RotateCw, Square, X } from 'lucide-react'
import { useRef } from 'react'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { cn } from '@/lib/utils'
import { fmtBytes } from '../../lib/format.js'
import { canSend } from './assistant-chat-model.js'

const ROUND = 'assistant-composer-btn size-9 shrink-0 rounded-full'

function AttachmentChip({ item, onRemove, onRetry }) {
  const failed = item.status === 'failed'
  const loading = item.status === 'waiting' || item.status === 'uploading'
  return (
    <li
      className={cn(
        'relative flex h-12 w-44 max-w-full shrink-0 items-center gap-2 overflow-hidden rounded-lg border bg-inset pr-1 pl-1.5',
        failed ? 'border-bad-ring' : 'border-line',
      )}
    >
      {item.preview ? (
        <img src={item.preview} alt="" className="size-9 shrink-0 rounded-md object-cover" />
      ) : (
        <span className="grid size-9 shrink-0 place-items-center rounded-md bg-muted text-muted-foreground" aria-hidden="true">
          <FileText className="size-4" />
        </span>
      )}
      <span className="flex min-w-0 flex-1 flex-col leading-tight">
        <span className="truncate text-ui-caption text-foreground" title={item.name}>
          {item.name}
        </span>
        <span className={cn('text-2xs tabular-nums', failed ? 'text-bad' : 'text-muted-foreground')}>
          {failed ? '上传失败' : loading ? `${Math.floor(item.progress * 100)}%` : fmtBytes(item.size)}
        </span>
      </span>
      {failed ? (
        <Button type="button" variant="ghost" size="icon-xs" aria-label={`重新上传 ${item.name}`} onClick={onRetry} className="nav-control size-7">
          <RotateCw aria-hidden="true" />
        </Button>
      ) : null}
      <Button type="button" variant="ghost" size="icon-xs" aria-label={`移除 ${item.name}`} onClick={onRemove} className="nav-control size-7">
        <X aria-hidden="true" />
      </Button>
      {loading ? (
        <span aria-hidden="true" className="absolute inset-x-0 bottom-0 h-0.5 bg-line">
          <span className="block h-full bg-brand transition-[width] duration-150" style={{ width: `${item.progress * 100}%` }} />
        </span>
      ) : null}
    </li>
  )
}

export default function AssistantComposer({ draft, onDraftChange, attachments, sending, stoppable, stopping, onSubmit, onStop, voice }) {
  const fileRef = useRef(null)
  const { items } = attachments
  const empty = !draft.trim() && items.length === 0
  const ready = canSend(draft, items)
  const showStop = Boolean(stoppable) && empty

  const submit = () => {
    if (!sending && ready) onSubmit()
  }
  const onPaste = (event) => {
    const files = [...(event.clipboardData?.files ?? [])]
    if (files.length === 0) return
    event.preventDefault()
    attachments.add(files)
  }
  const onKeyDown = (event) => {
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return
    event.preventDefault()
    submit()
  }

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault()
        submit()
      }}
      className="flex flex-col rounded-3xl border border-input bg-panel shadow-xs transition-[border-color,box-shadow] duration-150 focus-within:border-ring focus-within:ring-[3px] focus-within:ring-ring/40 dark:bg-inset"
    >
      {items.length > 0 ? (
        <ul aria-label="附件" className="m-0 flex list-none flex-wrap gap-2 px-3 pt-3 pb-0">
          {items.map((item) => (
            <AttachmentChip key={item.key} item={item} onRemove={() => attachments.remove(item.key)} onRetry={() => attachments.retry(item.key)} />
          ))}
        </ul>
      ) : null}
      <div className="flex items-end gap-1 p-1.5">
        <input
          ref={fileRef}
          type="file"
          multiple
          hidden
          onChange={(event) => {
            attachments.add(event.target.files ?? [])
            event.target.value = ''
          }}
        />
        <Button
          type="button"
          size="icon"
          variant="ghost"
          aria-label="添加附件"
          title="添加附件"
          onClick={() => fileRef.current?.click()}
          className={cn(ROUND, 'text-muted-foreground')}
        >
          <Paperclip className="size-4.5" aria-hidden="true" />
        </Button>
        <Textarea
          rows={1}
          value={draft}
          placeholder="和助理说点什么"
          aria-label="发送给助理"
          onChange={(event) => onDraftChange(event.target.value)}
          onKeyDown={onKeyDown}
          onPaste={onPaste}
          className="field-sizing-content max-h-36 min-h-9 min-w-0 flex-1 resize-none self-center rounded-md border-0 bg-transparent px-1 py-2 text-ui-body leading-5 shadow-none focus-visible:ring-0 max-md:text-ui-title dark:bg-transparent"
        />
        {voice.visible ? (
          <Button
            type="button"
            size="icon"
            variant="ghost"
            aria-label={voice.active ? '展开通话条' : '语音通话'}
            title={voice.active ? '展开通话条' : '语音通话'}
            onClick={voice.onOpen}
            className={cn(ROUND, 'text-muted-foreground')}
          >
            <Phone className={cn('size-4.5', voice.active && 'text-ok')} aria-hidden="true" />
          </Button>
        ) : null}
        {showStop ? (
          <Button type="button" size="icon" aria-label="停止" title="停止" disabled={stopping} onClick={onStop} className={ROUND}>
            <Square className="size-icon-sm fill-current" aria-hidden="true" />
          </Button>
        ) : (
          <Button type="submit" size="icon" disabled={sending || !ready} aria-label="发送" title="发送" className={ROUND}>
            {sending ? (
              <LoaderCircle className="size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" />
            ) : (
              <ArrowUp className="size-4.5" aria-hidden="true" />
            )}
          </Button>
        )}
      </div>
    </form>
  )
}
