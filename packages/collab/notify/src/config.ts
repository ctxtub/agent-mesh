/** 收件箱的保留期，和是否接受宿主发来的通知。外投渠道的凭据由渠道包自己声明。 */
import { type ConfigSection, objectSection, onlyKeys } from '@agent-mesh/infra/config'
import { integer } from '@agent-mesh/kernel/errors'

declare module '@agent-mesh/infra/config' {
  interface AutomationConfig {
    notices: { retentionDays: number }
    /** 写了这一段，宿主才能给用户发通知。 */
    notify?: Record<string, never>
  }
}

const notices: ConfigSection = {
  key: 'automation.notices',
  always: true,
  parse(input, { label }) {
    const raw = input === undefined ? {} : objectSection(input, label)
    onlyKeys(raw, new Set(['retentionDays']), label)
    return { retentionDays: integer(raw.retentionDays as number | undefined, 30, 1, 3650) }
  },
}

const notify: ConfigSection = {
  key: 'automation.notify',
  parse(input, { label }) {
    onlyKeys(objectSection(input, label), new Set(), label)
    return {}
  },
}

export const notifySections: readonly ConfigSection[] = [notices, notify]
