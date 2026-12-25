import { type Job, newSchedule, parseRrule, type Schedule } from '@agent-mesh/automation'
import { Type } from '@sinclair/typebox'
import { zonedParts } from './clock.ts'
import { toolTable } from './tool-table.ts'

export interface ScheduleJobs {
  list(): (Job | Schedule)[]
  add(job: Schedule, note: string): Promise<unknown>
  disable(id: string): Promise<unknown>
}
export function scheduleTools(user: boolean, now: () => number, jobs?: ScheduleJobs) {
  const { tools, add } = toolTable()
  const list = () => jobs?.list().filter((j) => j.kind === 'assistant') ?? []
  add('schedule_list', '查看助理的定时任务。', {}, list)
  if (!user) return tools
  const text = (maxLength: number) => Type.String({ minLength: 1, maxLength, pattern: '\\S' })
  add(
    'schedule_create',
    '新建定时任务：到点会给你一轮，正文就是 text。rrule 写 RRULE:…，缺省从当前北京时间开始。',
    { title: text(120), rrule: text(2000), text: text(2000) },
    async ({ title, rrule, text }) => {
      if (!jobs) return { error: '定时任务未开启' }
      rrule = rrule.trim()
      if (!rrule.startsWith('DTSTART')) {
        const { y, m, d, h, mi, s } = zonedParts(now(), 'Asia/Shanghai')
        const digits = (...parts: number[]) => parts.map((x) => String(x).padStart(2, '0')).join('')
        rrule = `DTSTART;TZID=Asia/Shanghai:${y}${digits(m, d)}T${digits(h, mi, s)}\n${rrule.startsWith('RRULE:') ? '' : 'RRULE:'}${rrule}`
      }
      parseRrule(rrule)
      const job = newSchedule(title, rrule, text)
      await jobs.add(job, title)
      return { id: job.id }
    },
  )
  add('schedule_stop', '停用助理创建的定时任务。', { id: text(64) }, async ({ id }) => {
    if (!jobs || !id.startsWith('assistant-') || !list().some((j) => j.id === id)) return { error: '只能停用助理创建的定时任务' }
    await jobs.disable(id)
    return { id, enabled: false }
  })
  return tools
}
