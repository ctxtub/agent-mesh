/** 通知在聊天里的样子：标题、正文和来源只在这里拼，由渠道按自己的格式排。助理说的话和定时任务的正常结果只有正文，不经过这里。 */
import type { NoticeMessage } from '@agent-mesh/host'
import type { Notice } from './notices.ts'

/** 系统通知在收件箱里的来源。 */
export const SYSTEM_SOURCE = 'Agent Mesh'
const FALLBACK_CHARS = 4000
const FALLBACK_NOTE = '助理暂时没能处理，这是系统直接发的原文'

const plain = (line: string) =>
  line
    .replace(/^#{1,6}\s+/, '')
    .replace(/[*_`]/g, '')
    .trim()

/** 正文第一行就是标题，或以「标题：」开头时，去掉重复的部分。 */
function body(title: string, text: string): string {
  if (text.startsWith(`${title}：`)) return text.slice(title.length + 1)
  const [first, ...rest] = text.replace(/^\s*\n/, '').split('\n')
  return plain(first) === plain(title) ? rest.join('\n').replace(/^\s*\n/, '') : text
}

/** 来源给用户看的名字。节点名和宿主名由调用方提供，认不出的来源原样返回。 */
export function sourceName(source: string, names: { node(name: string): string; host(agent: string, node: string): string }): string {
  const [, node, agent] = /^agent:([^/]+)\/(.+)$/.exec(source) ?? []
  if (!node) return source
  const [place, host] = [names.node(node), names.host(agent, node)]
  // 中英文之间留一个空格。
  return `${place}${/\w$/.test(place) ? ' ' : ''}上的${/^\w/.test(host) ? ' ' : ''}${host}`
}

export const groupMessage = ({ title, text, format, files }: Pick<Notice, 'title' | 'text' | 'format' | 'files'>, from: string): NoticeMessage => ({
  title,
  text: body(title, text),
  format,
  from,
  ...(files ? { files } : {}),
})

/** 兜底发进个人对话的原文；太长的截断，全文在收件箱。 */
export function fallbackMessage(notice: Notice, from: string): NoticeMessage {
  const chars = [...body(notice.title, notice.text)]
  return {
    title: notice.title,
    text: chars.length > FALLBACK_CHARS ? `${chars.slice(0, FALLBACK_CHARS).join('')}…\n（原文较长，全文见控制台收件箱）` : chars.join(''),
    format: notice.format,
    from: `${from} · ${FALLBACK_NOTE}`,
  }
}
