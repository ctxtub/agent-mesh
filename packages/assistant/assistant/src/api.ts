import type { AssistantFacade } from './facade.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** 助理：控制台和文字渠道里和用户对话、派活、跟进的前台。 */
    meshAssistant: AssistantFacade
  }
}

export type { AssistantFacade } from './facade.ts'
