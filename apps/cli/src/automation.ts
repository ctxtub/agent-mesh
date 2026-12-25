/** 定时任务与通知：job、notify、notice。 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { ensure, integer, MeshError } from '@agent-mesh/kernel/errors'
import { defined, type Flags, integerFlag, readAll } from './args.ts'
import type { CliCall, CliGroup, CliRequest } from './request.ts'
import { NOTIFY_TIMEOUT_MS } from './session.ts'
import { textOf } from './tasks.ts'

/** 读命令开放，写命令要求 operator 凭据。 */
export const job: CliGroup = ({ action, ref, flags: f }) => {
  const method = `job.${action}`
  const admin = () => ensure(f['admin-file'] !== undefined, `job ${action} requires --admin-file`)
  const id = () => ensure(ref !== undefined, `job ${action} requires an ID`)
  switch (action) {
    case 'list':
    case 'history':
      if (ref) break
      return { method }
    case 'show':
      id()
      return { method, args: { id: ref } }
    case 'runs':
      return { method, args: defined({ id: ref, limit: integerFlag(f.limit, 1, 100), before: f.before }) }
    case 'set': {
      if (ref) break
      admin()
      ensure(f.file !== undefined, 'job set requires --file')
      const data = JSON.parse(readFileSync(f.file, 'utf8'))
      return { method, args: { jobs: Array.isArray(data) ? data : data?.jobs, ...defined({ note: f.note }) } }
    }
    case 'enable':
    case 'disable':
      admin()
      id()
      return { method, args: { id: ref } }
    case 'rollback':
      admin()
      ensure(ref !== undefined, 'job rollback requires a VERSION')
      return { method, args: { version: integer(Number(ref), 0, 1, Number.MAX_SAFE_INTEGER) } }
    case 'run':
      admin()
      id()
      ensure(!f['confirm-unsent'] || f.slot !== undefined, '--confirm-unsent requires --slot')
      return {
        method,
        args: {
          ...defined({ id: ref, slot: f.slot }),
          ...(f['confirm-unsent'] ? { confirmUnsent: true } : {}),
          ...(f['no-deliver'] ? { deliver: false } : {}),
        },
      }
  }
  throw new MeshError(-32602, 'Unknown job command')
}

/** notify 与 notice 共用的内容选项。命令行多半转发脚本输出，不加 --markdown 就原样显示。 */
const content = (f: Flags): Flags => defined({ urgency: f.urgency, format: f.markdown ? 'markdown' : 'plain' })

export const notify: CliGroup = ({ action, ref, flags: f }) => {
  ensure(action === 'send' && ref === undefined, 'Expected notify send')
  ensure(f.title !== undefined, 'notify send requires --title')
  ensure((f.text !== undefined) !== (f.input !== undefined), 'Provide exactly one of --text or --input FILE')
  return {
    method: 'notify.send',
    timeoutMs: NOTIFY_TIMEOUT_MS,
    args: { title: f.title, text: textOf(f), ...content(f), ...defined({ dedupeKey: f['dedupe-key'] }) },
  }
}

export const notice: CliGroup = (call) => {
  const { action, ref, flags: f } = call
  if (action === 'list' && !ref)
    return {
      method: 'notice.list',
      args: defined({ status: f.status, source: f.source, since: f.since, limit: integerFlag(f.limit, 1, 100), before: f.before }),
    }
  if (action === 'read' || action === 'ack') {
    ensure(ref !== undefined, `notice ${action} requires an ID`)
    if (action === 'ack') ensure(f['admin-file'] !== undefined, 'notice ack requires --admin-file')
    return { method: `notice.${action}`, args: { id: ref } }
  }
  ensure(action === 'post' && !ref, 'Unknown notice command')
  return postNotice(call)
}

async function postNotice({ flags: f, io: { stdin } }: CliCall): Promise<CliRequest> {
  for (const key of ['admin-file', 'source', 'title']) ensure(f[key] !== undefined, `notice post requires --${key}`)
  ensure(!(f.text !== undefined && f['text-file'] !== undefined), 'Provide at most one of --text or --text-file')
  const { channel = 'inbox' } = f
  let text = f.text
  if (text === undefined && f['text-file'] !== undefined && f['text-file'] !== '-') text = readFileSync(f['text-file'], 'utf8')
  if (text === undefined) {
    ensure(f['text-file'] === '-' || !stdin.isTTY, 'notice post requires --text, --text-file FILE, or piped stdin')
    text = (await readAll(stdin, 400_000, 'notice text exceeds maximum size')).toString('utf8')
  }
  return {
    method: 'notice.post',
    ...(channel === 'inbox' ? {} : { timeoutMs: NOTIFY_TIMEOUT_MS }),
    args: {
      source: f.source,
      title: f.title,
      text,
      ...content(f),
      ...defined({ deliveryId: f['delivery-id'], files: f.file && [resolve(f.file)] }),
      channels: channel === 'all' ? channel : [channel],
    },
  }
}
