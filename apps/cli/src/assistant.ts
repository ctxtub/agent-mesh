/** assistant：试跑、日志，以及人设和规则。 */
import { sleep } from '@agent-mesh/kernel/crypto'
import { ensure } from '@agent-mesh/kernel/errors'
import { defined } from './args.ts'
import type { CliGroup } from './request.ts'
import { textOf } from './tasks.ts'

const TRY_TIMEOUT_MS = 70000
export const assistant: CliGroup = ({ action, ref, extra, flags: f, io }) => {
  ensure(f['admin-file'] !== undefined, 'assistant requires --admin-file')
  if (action === 'logs') {
    ensure(!ref, 'Use assistant logs [--level error|warn|info] [--page N]')
    return { method: 'assistant.view', args: { panel: 'logs', ...defined({ level: f.level, page: f.page === undefined ? undefined : Number(f.page) }) } }
  }
  if (action === 'try') {
    ensure(!ref && f.text, 'Use assistant try --text S')
    // 打印该轮回复。超时也保留轮次编号，不重复发送。
    return async ({ command }) => {
      const result = await command('assistant.turn', { text: f.text })
      const deadline = Date.now() + TRY_TIMEOUT_MS
      while (Date.now() < deadline) {
        const { conversation } = await command('assistant.view')
        const turn = conversation.turns.find((item: { id: string }) => item.id === result.turnId)
        if (turn) result.reply = turn.reply
        if (turn || !conversation.busy) break
        await sleep(500)
      }
      io.out(JSON.stringify(result, null, f.json ? 0 : 2))
      return 0
    }
  }
  ensure(
    ['persona', 'rules'].includes(action as string) && ['show', 'set', 'reset'].includes(ref as string) && !extra,
    'Use assistant persona|rules show|set|reset',
  )
  const name = action as string
  if (ref === 'show')
    return async ({ command }) => {
      io.write(String((await command('assistant.view', { panel: 'settings' }))[name]))
      return 0
    }
  ensure(ref !== 'set' || f.input !== undefined, 'set requires --input FILE')
  // 与网页走同一条命令，改动都进修改记录。
  return { method: 'assistant.settings', args: { changes: { [name]: ref === 'set' ? textOf(f) : null } } }
}
