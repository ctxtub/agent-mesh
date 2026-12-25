/** SSE 正文按事件切分，取每个事件的 data 行拼接后按 JSON 解析；非 JSON 的事件忽略。 */
export function sseMessages(text: string): unknown[] {
  const messages: unknown[] = []
  for (const block of text.split(/\r?\n\r?\n/)) {
    const data = block
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).replace(/^ /, ''))
      .join('\n')
    if (!data) continue
    try {
      const value = JSON.parse(data)
      if (Array.isArray(value)) messages.push(...value)
      else messages.push(value)
    } catch {}
  }
  return messages
}
