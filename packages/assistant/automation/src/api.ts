import type {} from '@agent-mesh/host'
import type { AutomationService } from './scheduler.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** 定时任务：定义、调度与运行记录。 */
    meshAutomation: AutomationService
  }
}

export type { Job } from './jobs.ts'
export { parseRrule } from './rrule.ts'
export type { AssistantTurnInput } from './runner.ts'
export { newSchedule, type Schedule } from './schedule.ts'
export type { AutomationService } from './scheduler.ts'
