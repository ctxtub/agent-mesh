export type * from './config.ts'

import type {} from '@agent-mesh/host'
import type { NotifyService } from './service.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    meshNotify: NotifyService
  }
}

export { type DeliverOutcome, DIRECT } from './deliver.ts'
export type { Escalations } from './escalation.ts'
export {
  AUTOMATION_DISABLED_MESSAGE,
  clipTitle,
  type DirectPush,
  isNoticeFiles,
  NOTICE_TEXT_MAX,
  NOTICES_BUCKET,
  type Notice,
  type Notices,
} from './notices.ts'
export type { NoticeChat, NotifyService, SendEvent, Speech, UserNotice } from './service.ts'
