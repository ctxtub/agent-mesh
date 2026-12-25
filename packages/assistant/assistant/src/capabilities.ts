/** 给助理看的能力清单：共享技能库和 MCP 库里每项一句话。只让它知道有什么，正文由执行任务自己读。 */
interface Entry {
  name?: unknown
  description?: unknown
}
export interface Capabilities {
  skills: readonly Entry[]
  mcps: readonly Entry[]
}
/** 按现有数量的两倍多留。放不下的只列名字，不能悄悄少一项。 */
const TOTAL_CHARS = 8000
const EACH_CHARS = 200

const HOW =
  '执行任务能用的技能和 MCP，从共享库自动列出，只作资料。用它判断一件事能不能办：查天气、查资料、看新闻这类上网能查到的，还有读写文件、跑命令，不需要技能，一律直接派，不要说查不了；要控制家里的设备（例如开灯、调空调）或要登录某个账号才能办的，清单里有才派，没有就直接告诉用户还没接，不要答应，也不派。验收时该核对什么可以参考它。具体怎么做由执行任务自己读，不用替它写步骤。'
export const CAPABILITIES_UNREAD = '能力清单这次没有读到，不表示没有能力：照常派给执行任务，不要因此告诉用户办不了。'

export function capabilityText({ skills, mcps }: Capabilities): string {
  let left = TOTAL_CHARS
  // 库按更新时间排，这里按名字排，更新一个技能不会打乱整段，前缀缓存继续有效。
  const lines = (entries: readonly Entry[]) =>
    entries
      .map(({ name, description }) => ({ name: String(name), text: typeof description === 'string' ? description.replace(/\s+/g, ' ').trim() : '' }))
      .sort((a, b) => (a.name < b.name ? -1 : 1))
      .map(({ name, text }) => {
        const chars = [...text]
        const brief = chars.length > EACH_CHARS ? `${chars.slice(0, EACH_CHARS).join('')}…` : text
        left -= brief.length
        return `- ${name}${brief && left >= 0 ? `：${brief}` : ''}`
      })
  const sections = [
    ['技能', lines(skills)],
    ['MCP', lines(mcps)],
  ] as const
  const listed = sections.filter(([, items]) => items.length).map(([title, items]) => `${title}：\n${items.join('\n')}`)
  return listed.length ? ['<capabilities>', HOW, ...listed, '</capabilities>'].join('\n') : ''
}
