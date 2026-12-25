import type { ChannelConfigSpec } from '@agent-mesh/contracts/assistant-channel'
import { MeshError, object } from '@agent-mesh/kernel/errors'
import { isSecretRef } from '../secrets.ts'
import type { ConfigSection } from './sections.ts'

/** 渠道声明共用的字段读取：拒绝未知键；停用时必填字段可省略；密钥只接受引用。 */
export function channelFields(raw: Record<string, unknown>, enabled: boolean, label: string, fields: string[]) {
  for (const key of Object.keys(raw)) if (key !== 'enabled' && !fields.includes(key)) throw new MeshError(-32602, `${label}.${key} is not supported`)
  return (name: string, secret = false) => {
    const value = raw[name]
    if (!enabled && value === undefined) return ''
    if (typeof value !== 'string' || !value.trim() || (secret && !isSecretRef(value))) throw new MeshError(-32602, `Invalid ${label}.${name}`)
    return value
  }
}

/** 文字渠道的配置段，键是 automation.assistant.channels.<渠道标识>。 */
export const channelSection = ({ id, secretField, parse }: ChannelConfigSpec): ConfigSection => ({
  key: `automation.assistant.channels.${id}`,
  parse(input, { label }) {
    if (!object(input)) throw new MeshError(-32602, `Invalid ${label}`)
    const { enabled = false } = input
    if (typeof enabled !== 'boolean') throw new MeshError(-32602, `Invalid ${label}.enabled`)
    return parse(input, enabled, label)
  },
  secrets: (raw) => (raw.enabled ? [{ field: secretField, value: raw[secretField] }] : []),
})
