/** 合成事件的展示：只覆盖测试用到的几种，形状与真实宿主适配给出的一致。 */
export function displayOf({ type, data = {} }) {
  switch (type) {
    case 'assistant/message': {
      const text = data.text ?? data.content?.map((part) => part.text).join('\n')
      return text ? { cat: 'assistant', text, parts: [{ kind: 'text', text }] } : undefined
    }
    case 'tool/call': {
      const name = data.name ?? data.tool ?? ''
      const input = data.input ?? data.parameters ?? null
      return { cat: 'tool-call', name, title: name, kind: 'command', arg: input?.command ?? null, rawInput: input }
    }
    case 'tool/result':
      return {
        cat: 'tool-result',
        status: data.status === 'failed' ? 'failed' : 'done',
        output: data.output ?? null,
        exitCode: null,
        changes: null,
        isError: data.status === 'failed',
      }
    case 'user/message':
      return { cat: 'user', text: data.content?.map((part) => part.text).join('\n') ?? '' }
    case 'turn/start':
      return { cat: 'turn-start', model: data.model?.id ?? data.model ?? null }
    case 'turn/end':
      return { cat: 'turn-end', reason: data.reason }
    case 'error':
      return { cat: 'error', code: data.code ?? null, message: data.message ?? '' }
  }
}
