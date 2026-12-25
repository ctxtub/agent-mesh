// 会话附件：图片直接看、点开放大，文件打开或下载，语音点开听。过期的只留一条说明，加载失败的点一下重试。
import { FileText, ImageOff, LoaderCircle, MicOff, Pause, Play, RotateCw } from 'lucide-react'
import { useLayoutEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogClose, DialogContent, DialogTitle } from '@/components/ui/dialog'
import { cn } from '@/lib/utils'
import { fmtBytes, fmtTimer } from '../../lib/format.js'
import { CloseIcon } from '../icons/Navigation.jsx'
import RowButton from '../RowButton.jsx'

const CHIP = 'flex h-9 max-w-full min-w-0 items-center gap-1.5 rounded-lg border border-line bg-inset px-2 text-ui-caption max-md:h-11'
const RETRY = '加载失败，点一下重试'
// 浏览器能直接看的开新页面，其余下载
const READABLE = /\.(pdf|txt)$/i

const withRetry = (url, attempt) => (attempt ? `${url}&retry=${attempt}` : url)

function Expired({ icon: Icon, label, note }) {
  return (
    <span className={cn(CHIP, 'text-subtle')}>
      <Icon className="size-icon-sm shrink-0" aria-hidden="true" />
      <span className="truncate">{label}</span>
      {note ? <span className="shrink-0">{note}</span> : null}
    </span>
  )
}

function Picture({ file, small }) {
  const [state, setState] = useState('loading')
  const [attempt, setAttempt] = useState(0)
  const [open, setOpen] = useState(false)
  const [zoomed, setZoomed] = useState(false)
  const frame = useRef(null)
  useLayoutEffect(() => {
    const el = frame.current
    if (!el || !zoomed) return
    el.scrollTo((el.scrollWidth - el.clientWidth) / 2, (el.scrollHeight - el.clientHeight) / 2)
  }, [zoomed])
  if (file.expired) return <Expired icon={ImageOff} label="图片已过期" />
  const failed = state === 'failed'
  const url = withRetry(file.url, attempt)
  const press = () => {
    if (!failed) return setOpen(true)
    setState('loading')
    setAttempt(attempt + 1)
  }
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next)
        setZoomed(false)
      }}
    >
      {/* 尺寸固定，图片加载出来时对话不会跳 */}
      <RowButton
        aria-label={failed ? `${file.name}${RETRY}` : `放大 ${file.name}`}
        onClick={press}
        className={cn('relative grid place-items-center overflow-hidden rounded-xl border border-line bg-inset', small ? 'size-28' : 'size-44')}
      >
        {failed ? (
          <span className="flex flex-col items-center gap-1.5 px-2 text-center text-ui-caption whitespace-normal text-muted-foreground">
            <RotateCw className="size-icon-md" aria-hidden="true" />
            {RETRY}
          </span>
        ) : (
          <>
            {state === 'loading' ? (
              <LoaderCircle className="absolute size-icon-md animate-spin text-subtle motion-reduce:animate-none" aria-hidden="true" />
            ) : null}
            <img
              key={url}
              src={url}
              alt={file.name}
              loading="lazy"
              decoding="async"
              onLoad={() => setState('ready')}
              onError={() => setState('failed')}
              className="relative size-full object-cover"
            />
          </>
        )}
      </RowButton>
      <DialogContent
        showCloseButton={false}
        aria-describedby={undefined}
        className="flex h-dvh max-w-none items-center justify-center rounded-none border-0 bg-transparent p-0 shadow-none sm:max-w-none"
        onClick={(event) => event.target === event.currentTarget && setOpen(false)}
      >
        <DialogTitle className="sr-only">{file.name}</DialogTitle>
        {/* 点一下放大，可以拖着看，再点一下缩回来 */}
        <div ref={frame} className={zoomed ? 'size-full overflow-auto overscroll-contain' : 'contents'}>
          <RowButton
            aria-label={zoomed ? '缩小' : '放大'}
            onClick={() => setZoomed(!zoomed)}
            className={cn('block', zoomed ? 'w-[250%] cursor-zoom-out' : 'w-auto max-w-full cursor-zoom-in')}
          >
            <img src={url} alt={file.name} className={zoomed ? 'h-auto w-full' : 'max-h-dvh max-w-full object-contain'} />
          </RowButton>
        </div>
        <DialogClose asChild>
          <Button
            type="button"
            variant="outline"
            size="icon-sm"
            aria-label="关闭"
            className="nav-control absolute top-[calc(var(--safe-top)+var(--space-3))] right-3 rounded-full bg-popover shadow-lift dark:bg-popover"
          >
            <CloseIcon />
          </Button>
        </DialogClose>
      </DialogContent>
    </Dialog>
  )
}

// 同时只放一段
let playing = null

function Voice({ file }) {
  const audio = useRef(null)
  const [state, setState] = useState('idle')
  const [at, setAt] = useState(0)
  const [attempt, setAttempt] = useState(0)
  if (file.expired) return <Expired icon={MicOff} label="录音已过期" />
  const failed = state === 'failed'
  const active = state === 'playing' || state === 'loading'
  const toggle = () => {
    const el = audio.current
    if (active) return el.pause()
    if (failed) {
      setAttempt(attempt + 1)
      el.src = withRetry(file.url, attempt + 1)
    }
    setState('loading')
    el.play().catch((error) => {
      // 还没开始就点了暂停不算失败
      if (error.name !== 'AbortError') setState('failed')
    })
  }
  const Icon = failed ? RotateCw : state === 'loading' ? LoaderCircle : active ? Pause : Play
  const label = failed ? RETRY : active ? '暂停' : '播放语音'
  const total = file.seconds ? file.seconds * 1000 : 0
  return (
    <RowButton aria-label={label} onClick={toggle} className={cn(CHIP, 'w-auto min-w-20 text-foreground')}>
      <Icon className={cn('size-icon-md', state === 'loading' && 'animate-spin motion-reduce:animate-none', active && 'text-brand')} aria-hidden="true" />
      <span className={cn('tabular-nums', failed && 'text-muted-foreground')}>{failed ? RETRY : at || !total ? fmtTimer(at) : fmtTimer(total)}</span>
      {/* biome-ignore lint/a11y/useMediaCaption: 转写文字就在上面的气泡里 */}
      <audio
        ref={audio}
        src={file.url}
        preload="none"
        onPlaying={() => {
          if (playing && playing !== audio.current) playing.pause()
          playing = audio.current
          setState('playing')
        }}
        onPause={() => setState('idle')}
        onTimeUpdate={(event) => setAt(event.currentTarget.currentTime * 1000)}
        onEnded={(event) => {
          event.currentTarget.currentTime = 0
          setAt(0)
          setState('idle')
        }}
        onError={() => setState('failed')}
      />
    </RowButton>
  )
}

function Doc({ file }) {
  if (file.expired)
    return <Expired icon={FileText} label={file.name} note={[file.size === undefined ? '' : fmtBytes(file.size), '已过期'].filter(Boolean).join(' · ')} />
  const body = (
    <>
      <FileText className="size-icon-sm shrink-0 text-muted-foreground" aria-hidden="true" />
      <span className="truncate" title={file.name}>
        {file.name}
      </span>
      {file.size === undefined ? null : <span className="shrink-0 text-muted-foreground">{fmtBytes(file.size)}</span>}
    </>
  )
  if (!file.url) return <span className={cn(CHIP, 'text-foreground')}>{body}</span>
  return (
    <a
      href={file.url}
      {...(READABLE.test(file.name) ? { target: '_blank', rel: 'noopener' } : { download: file.name })}
      className={cn(CHIP, 'text-foreground no-underline hover:bg-hover')}
    >
      {body}
    </a>
  )
}

// 分开排：语音挨着它的转写文字，图片排成一片，文件一行一个
const GROUPS = [
  { kind: 'audio', label: '语音', Kind: Voice },
  { kind: 'image', label: '图片', Kind: Picture },
  { kind: 'file', label: '文件', Kind: Doc },
]

/** files 每项是 {id, kind, name, size, seconds, expired, url}；还没有 url 的文件只显示名字。 */
export default function Attachments({ files, end = false }) {
  if (!files.length) return null
  return (
    <div className={cn('flex max-w-[85%] min-w-0 flex-col gap-1.5', end ? 'items-end' : 'items-start')} data-attachments>
      {GROUPS.map(({ kind, label, Kind }) => {
        const group = files.filter((file) => file.kind === kind)
        if (!group.length) return null
        const layout = kind === 'image' ? cn('flex-wrap', end && 'justify-end') : cn('flex-col', end ? 'items-end' : 'items-start')
        return (
          <ul key={kind} aria-label={label} className={cn('m-0 flex max-w-full min-w-0 list-none gap-1.5 p-0', layout)}>
            {group.map((file) => (
              <li key={file.id} className="flex max-w-full min-w-0">
                <Kind file={file} small={group.length > 1} />
              </li>
            ))}
          </ul>
        )
      })}
    </div>
  )
}
