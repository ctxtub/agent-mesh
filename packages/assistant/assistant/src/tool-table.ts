import { ensure } from '@agent-mesh/kernel/errors'
import { type Static, type TObject, type TProperties, Type } from '@sinclair/typebox'
import { Value } from '@sinclair/typebox/value'

interface ChatTool {
  type: 'function'
  function: { name: string; description: string; parameters: Record<string, unknown> }
}
export interface ToolContext {
  operationKey: string
  toolCallId?: string
  signal?: AbortSignal
}
export interface Tool {
  schema: ChatTool
  run(args: string, context?: ToolContext): Promise<unknown>
}

export type ToolMap = Map<string, Tool>

export function toolTable() {
  const tools: ToolMap = new Map()
  function add<P extends TProperties>(name: string, description: string, properties: P, run: (args: Static<TObject<P>>, context?: ToolContext) => unknown) {
    const parameters = Type.Object(properties, { additionalProperties: false })
    tools.set(name, {
      schema: { type: 'function', function: { name, description, parameters: JSON.parse(JSON.stringify(parameters)) as Record<string, unknown> } },
      async run(raw, context) {
        const args = JSON.parse(raw)
        ensure(Value.Check(parameters, args), '工具参数无效')
        return run(args, context)
      },
    })
  }
  return { tools, add }
}
