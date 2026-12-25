/** automation 段的总开关与定时任务参数。从节点不能开启。 */
import { type ConfigSection, objectSection, onlyKeys } from '@agent-mesh/infra/config'
import { ensure, integer } from '@agent-mesh/kernel/errors'

declare module '@agent-mesh/infra/config' {
  interface AutomationConfig {
    tickMs: number
    runs: { retentionDays: number }
  }
}

export const automationSection: ConfigSection = {
  key: 'automation',
  parse(input, { config: { topology }, children }) {
    const raw = objectSection(input, 'automation')
    onlyKeys(raw, new Set(['enabled', 'tickMs', 'runs']), 'automation')
    ensure(raw.enabled === undefined || typeof raw.enabled === 'boolean', 'automation.enabled must be a boolean')
    const enabled = raw.enabled === true
    ensure(!enabled || topology.role !== 'secondary', 'automation.enabled is only allowed on the primary or a standalone node')
    const runs = raw.runs === undefined ? {} : objectSection(raw.runs, 'automation.runs')
    onlyKeys(runs, new Set(['retentionDays']), 'automation.runs')
    return {
      ...children,
      enabled,
      tickMs: integer(raw.tickMs as number | undefined, 15000, 1000, 300000),
      runs: { retentionDays: integer(runs.retentionDays as number | undefined, 90, 1, 3650) },
    }
  },
}
