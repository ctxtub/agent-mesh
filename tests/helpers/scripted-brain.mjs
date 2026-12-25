export function fakeBrainConfig(extra = {}) {
  return {
    model: {
      provider: 'gateway',
      api: 'google-generative-ai',
      baseUrl: 'https://example.invalid/v1beta',
      id: 'gemini-helium',
      apiKey: 'env:TEST_TOKEN',
      ...(extra.model ?? {}),
    },
    ...(extra.thinking !== undefined ? { thinking: extra.thinking } : {}),
    ...(extra.turnTimeoutMs !== undefined ? { turnTimeoutMs: extra.turnTimeoutMs } : {}),
  }
}

export function createScriptedBrain(complete, options = {}) {
  let turnsCompleted = 0
  let statusValue = options.status ?? { engine: 'dsh', state: 'ready', version: '0.3.0-rc.4', model: 'gemini-helium' }
  let historySpec = options.hasHistory
  let aborted = false

  const brain = {
    compactCount: 0,
    abortCount: 0,
    concludeCount: 0,
    setStatus(next) {
      statusValue = next
    },
    setHasHistory(next) {
      historySpec = next
    },
    status() {
      return { ...statusValue }
    },
    hasHistory() {
      if (typeof historySpec === 'function') return Boolean(historySpec())
      if (typeof historySpec === 'boolean') return historySpec
      return turnsCompleted > 0
    },
    async abort() {
      brain.abortCount++
      aborted = true
      await options.onAbort?.()
    },
    async compact() {
      brain.compactCount++
      await options.onCompact?.()
    },
    async turn({ system, input, tools, signal }) {
      aborted = false
      let concluded = false
      const byName = new Map(tools.map((t) => [t.name, t]))
      const schemas = tools.map((t) => ({
        type: 'function',
        function: { name: t.name, description: t.description, parameters: t.parameters },
      }))
      const messages = [
        { role: 'system', content: system },
        { role: 'user', content: input },
      ]
      for (;;) {
        if (aborted) return ''
        signal?.throwIfAborted?.()
        const { content, toolCalls } = await complete(messages, schemas)
        if (aborted) return ''
        signal?.throwIfAborted?.()
        const list = toolCalls ?? []
        if (!list.length) {
          turnsCompleted++
          return content ?? ''
        }
        messages.push({ role: 'assistant', content: content || null, tool_calls: list })
        for (const call of list) {
          if (aborted) return ''
          signal?.throwIfAborted?.()
          const tool = byName.get(call.function.name)
          const args = typeof call.function.arguments === 'string' ? call.function.arguments : JSON.stringify(call.function.arguments ?? {})
          const context = {
            toolCallId: call.id,
            signal: signal ?? new AbortController().signal,
            conclude() {
              brain.concludeCount++
              concluded = true
            },
          }
          const output = tool ? await tool.run(args, context) : { error: '工具未开启' }
          if (aborted) return ''
          messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(output) })
        }
        if (concluded) return content ?? ''
      }
    },
  }

  return brain
}
