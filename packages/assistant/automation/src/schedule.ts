import { uid } from '@agent-mesh/kernel/crypto'
import type { Job } from './jobs.ts'

/** 到点交给助理的定时任务。 */
export type Schedule = Pick<Job, 'id' | 'title' | 'rrule' | 'enabled' | 'timeoutMs' | 'misfireGraceMs'> & {
  kind: 'assistant'
  mutating: false
  run: { text: string }
}

export const newSchedule = (title: string, rrule: string, text: string): Schedule => ({
  id: `assistant-${uid().slice(0, 8)}`,
  title,
  rrule,
  enabled: true,
  kind: 'assistant',
  mutating: false,
  run: { text },
  timeoutMs: 900000,
  misfireGraceMs: 1800000,
})
