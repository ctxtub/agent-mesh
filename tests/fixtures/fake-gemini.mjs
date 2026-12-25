// provenance: synthetic（Gemini streamGenerateContent 的最小实现，供大脑测试）
import { createServer } from 'node:http'

/** script(request, index) 返回 { text, finish }、{ tool, args } 或 { block }；finish 是 finishReason，block 是 promptFeedback.blockReason。 */
export async function fakeGemini(script) {
  const requests = []
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const request = JSON.parse(Buffer.concat(chunks))
    requests.push(request)
    const { text, finish = 'STOP', tool, args, block } = await script(request, requests.length)
    const parts = [...(text ? [{ text }] : []), ...(tool ? [{ functionCall: { name: tool, args } }] : [])]
    const usageMetadata = { promptTokenCount: 100, candidatesTokenCount: 10, totalTokenCount: 110 }
    const body = block ? { promptFeedback: { blockReason: block } } : { candidates: [{ content: { role: 'model', parts }, finishReason: finish }] }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(`data: ${JSON.stringify({ ...body, usageMetadata })}\n\n`)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    requests,
    baseUrl: `http://127.0.0.1:${server.address().port}/v1beta`,
    close: () =>
      new Promise((resolve) => {
        server.close(resolve)
        server.closeAllConnections()
      }),
  }
}
