/** 审批契约 mesh.approval/1 与决策形状 mesh.approval-decision/1。等待、超时和授权由任务包的 Approvals 负责。 */

import { ensure, object } from '@agent-mesh/kernel/errors'
import { type Static, Type } from '@sinclair/typebox'
import { Value } from '@sinclair/typebox/value'

const APPROVAL_SCHEMA = 'mesh.approval/1'
const APPROVAL_DECISION_SCHEMA = 'mesh.approval-decision/1'
const REQUEST_BYTES_MAX = 16384

const AnyObject = Type.Object({})
const Choices = Type.Array(Type.Union([Type.Literal('approve'), Type.Literal('decline')]), { minItems: 2, maxItems: 2 })

/** mesh.approval/1 请求形状；resource/risk/grant/host 内的未登记键原样保留。 */
const ApprovalRequestSchema = Type.Object({
  schemaVersion: Type.Literal(APPROVAL_SCHEMA),
  kind: Type.String({ minLength: 1, maxLength: 128 }),
  message: Type.String({ minLength: 1, maxLength: 2048 }),
  resource: Type.Object({ type: Type.String({ minLength: 1, maxLength: 128 }), id: Type.String({ minLength: 1, maxLength: 1024 }) }),
  risk: AnyObject,
  grant: Type.Object({ scope: Type.String({ minLength: 1, maxLength: 128 }) }),
  choices: Choices,
  host: AnyObject,
})
export type ApprovalRequest = Static<typeof ApprovalRequestSchema>
export type ApprovalDecision = { schemaVersion: typeof APPROVAL_DECISION_SCHEMA; approvalId: string; status: string; decision: string }

/**
 * 校验并归一化一条插件翻译来的审批请求；只保留契约字段，超限即拒绝。
 * 副作用：无（返回 structuredClone 副本，不改原值）。
 * 失败方式：形状违规 throw MeshError(-32602)；序列化后超过 16 KiB 抛
 *          'Approval request too large'。
 */
export function approvalRequest(value: unknown): ApprovalRequest {
  ensure(object(value) && value.schemaVersion === APPROVAL_SCHEMA, 'Invalid approval contract')
  const v = value as Record<string, unknown>
  ensure(Value.Check(ApprovalRequestSchema.properties.kind, v.kind), 'kind: invalid string')
  ensure(Value.Check(ApprovalRequestSchema.properties.message, v.message), 'message: invalid string')
  for (const key of ['resource', 'risk', 'grant', 'host'] as const) ensure(Value.Check(AnyObject, v[key]), `Invalid approval ${key}`)
  const resource = v.resource as Record<string, unknown>
  const grant = v.grant as Record<string, unknown>
  ensure(Value.Check(ApprovalRequestSchema.properties.resource.properties.type, resource.type), 'resource.type: invalid string')
  ensure(Value.Check(ApprovalRequestSchema.properties.resource.properties.id, resource.id), 'resource.id: invalid string')
  ensure(Value.Check(ApprovalRequestSchema.properties.grant.properties.scope, grant.scope), 'grant.scope: invalid string')
  const choices = v.choices as unknown[]
  ensure(Value.Check(Choices, choices) && choices.includes('approve') && choices.includes('decline'), 'Unsupported approval choices')
  const request = Object.fromEntries(['schemaVersion', 'kind', 'message', 'resource', 'risk', 'grant', 'choices', 'host'].map((k) => [k, v[k]]))
  ensure(Buffer.byteLength(JSON.stringify(request)) <= REQUEST_BYTES_MAX, 'Approval request too large')
  return structuredClone(request) as ApprovalRequest
}

/**
 * 构造审批决策结果（mesh.approval-decision/1）。
 * 副作用：无。失败方式：不抛错。
 */
export const approvalDecision = (record: { id: string }, status: string, decision = 'decline'): ApprovalDecision => ({
  schemaVersion: APPROVAL_DECISION_SCHEMA,
  approvalId: record.id,
  status,
  decision,
})
