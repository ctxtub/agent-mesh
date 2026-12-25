// provenance: synthetic MCP server using newline-delimited MCP JSON-RPC.
import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const [mode, arg, readinessPath] = process.argv.slice(2)
if (mode === 'timeout') {
  // The parent reaps the descendant on SIGTERM, then stays up until SIGKILL.
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], { stdio: 'ignore' })
  process.on('SIGTERM', () => {})
  child.once('spawn', () => writeFileSync(readinessPath, JSON.stringify({ pid: process.pid, child: child.pid })))
}
console.log('synthetic startup log')
const lines = createInterface({ input: process.stdin })
for await (const line of lines) {
  const request = JSON.parse(line)
  if (mode === 'timeout') continue
  const reply = (fields) => console.log(JSON.stringify({ jsonrpc: '2.0', id: request.id, ...fields }))
  if (request.method === 'initialize') {
    if (request.params.protocolVersion !== '2025-06-18' || request.params.clientInfo.name !== 'agent-mesh') process.exit(2)
    reply({ result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'synthetic', version: '1.0.0' } } })
  }
  if (request.method === 'tools/list') {
    if (mode === 'error') {
      console.error(`stderr marker ${process.env.TEST_MCP_SECRET}`)
      reply({ error: { code: -32000, message: `synthetic failure ${arg}`, data: { detail: 'extra' } } })
      continue
    }
    const cursor = request.params?.cursor
    reply({
      result: {
        tools: [
          {
            name: cursor ? 'second' : 'first',
            title: 'Visible title',
            description:
              mode === 'large'
                ? 'x'.repeat(256 * 1024)
                : mode === 'env'
                  ? `daemon-only:${process.env.MESH_PROBE_DAEMON_ONLY ?? 'absent'} home:${process.env.HOME ? 'set' : 'absent'}`
                  : `${arg} ${process.env.TEST_MCP_SECRET}`,
            inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
            annotations: { readOnlyHint: true },
          },
        ],
        ...(mode === 'endless' || (!cursor && mode !== 'large') ? { nextCursor: 'more' } : {}),
      },
    })
  }
}
