/** channel 段：模型目录与额度的同步间隔和缓存时长。 */

import { type ConfigSection, type Loose, objectSection, onlyKeys } from '@agent-mesh/infra/config'
import { integer } from '@agent-mesh/kernel/errors'

const DAY_MS = 86400000

function parseChannel(input: unknown): Loose {
  const raw = objectSection(input, 'channel') as Record<string, number | undefined>
  onlyKeys(raw, new Set(['remoteSyncIntervalMs', 'syncIntervalMs', 'quotaCacheTtlMs', 'quotaFailureCacheTtlMs', 'modelMeta']), 'channel')
  const modelMeta = raw.modelMeta === undefined ? {} : objectSection(raw.modelMeta, 'channel.modelMeta')
  onlyKeys(modelMeta, new Set(['url', 'timeoutMs']), 'channel.modelMeta')
  return {
    remoteSyncIntervalMs: integer(raw.remoteSyncIntervalMs, 300000, 1000, DAY_MS),
    syncIntervalMs: integer(raw.syncIntervalMs, 900000, 1000, DAY_MS),
    quotaCacheTtlMs: integer(raw.quotaCacheTtlMs, 900000, 1000, DAY_MS),
    quotaFailureCacheTtlMs: integer(raw.quotaFailureCacheTtlMs, 60000, 1000, DAY_MS),
    modelMeta,
  }
}

export const channelSection: ConfigSection = { key: 'channel', parse: parseChannel }
