// provenance: synthetic（OpenAI chat.completions 流式协议的最小实现，供大脑测试）
import { createServer } from 'node:http'

/** script(request, index) 返回 { text }、{ tool, args }、{ tools: [[名称, 参数]] }、{ length: true }、{ status } 或 { hang: true }。 */
export async function fakeLlm(script) {
  const requests = []
  const server = createServer((req, res) => {
    let body = ''
    req
      .on('data', (chunk) => (body += chunk))
      .on('end', async () => {
        const request = JSON.parse(body)
        requests.push({ ...request, authorization: req.headers.authorization })
        const step = await script(request, requests.length)
        if (step.status) {
          res.writeHead(step.status, { 'content-type': 'application/json' })
          return res.end(JSON.stringify({ error: { message: step.message ?? 'failed' } }))
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        const send = (choice, usage) =>
          res.write(
            `data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 1, model: request.model, choices: choice ? [choice] : [], ...(usage ? { usage } : {}) })}\n\n`,
          )
        if (step.hang) return send({ index: 0, delta: { role: 'assistant', content: step.text ?? '想' } })
        const calls = step.tools ?? (step.tool ? [[step.tool, step.args]] : [])
        if (calls.length) {
          send({
            index: 0,
            delta: {
              role: 'assistant',
              ...(step.text ? { content: step.text } : {}),
              tool_calls: calls.map(([name, args = {}], index) => ({
                index,
                id: `c${requests.length}${index ? `-${index}` : ''}`,
                type: 'function',
                function: { name, arguments: JSON.stringify(args) },
              })),
            },
          })
          send({ index: 0, delta: {}, finish_reason: 'tool_calls' })
        } else {
          for (const part of step.parts ?? [step.text ?? '']) send({ index: 0, delta: { role: 'assistant', content: part } })
          send({ index: 0, delta: {}, finish_reason: step.length ? 'length' : 'stop' })
        }
        send(null, { prompt_tokens: step.usage ?? 100, completion_tokens: 10, total_tokens: (step.usage ?? 100) + 10 })
        res.end('data: [DONE]\n\n')
      })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    requests,
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    close: () =>
      new Promise((resolve) => {
        server.close(resolve)
        server.closeAllConnections()
      }),
  }
}
export const lastText = (request) => {
  const { content } = request.messages.at(-1)
  return typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('')
}
