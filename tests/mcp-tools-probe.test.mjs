import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { PRODUCT_VERSION } from '@agent-mesh/kernel/version'
import { probeTools } from '../packages/collab/library/lib/mcp/tools-probe.js'
import { tmpRoot } from './helpers.mjs'

const fixture = fileURLToPath(new URL('./fixtures/mcp-tools-stdio.mjs', import.meta.url))
const key = 'synthetic-private-value'
const secrets = `ARG=${key}\nENV=synthetic-env-only\n`
const version = PRODUCT_VERSION
const stdio = (mode, args = []) => ({
  name: 'probe-test',
  transport: 'stdio',
  auth: 'none',
  command: process.execPath,
  args: [fixture, mode, '${ARG}', ...args],
  env: { TEST_MCP_SECRET: '${ENV}' },
})

test('stdio 获取支持日志行与游标，且工具元数据中的密钥会脱敏', async () => {
  const result = await probeTools(stdio('ok'), secrets, { version })
  assert.deepEqual(
    result.tools?.map((tool) => tool.name),
    ['first', 'second'],
    result.error,
  )
  assert.deepEqual(Object.keys(result.tools[0]), ['name', 'title', 'description', 'inputSchema'])
  assert.equal(result.tools[0].description, '[REDACTED] [REDACTED]')
})

test('stdio 错误保留 JSON-RPC 对象和 stderr，只遮盖密钥', async () => {
  const result = await probeTools(stdio('error'), secrets, { version })
  assert.equal(result.error, '{"code":-32000,"message":"synthetic failure [REDACTED]","data":{"detail":"extra"}}\nstderr marker [REDACTED]\n')
  assert.deepEqual(await probeTools(stdio('ok'), '', { version }), { error: 'Missing .env variable: ARG' })
  const command = join(tmpRoot(), 'missing-mcp')
  assert.deepEqual(await probeTools({ ...stdio('ok'), command }, secrets, { version }), { error: `spawn ${command} ENOENT` })
})

test('stdio 探测进程只继承白名单环境，拿不到守护环境里的节点令牌', async () => {
  process.env.MESH_PROBE_DAEMON_ONLY = 'node-token'
  try {
    const result = await probeTools(stdio('env'), secrets, { version })
    assert.equal(result.tools?.[0]?.description, 'daemon-only:absent home:set', result.error)
  } finally {
    delete process.env.MESH_PROBE_DAEMON_ONLY
  }
})

test('stdio 工具清单超过 256 KB 或 20 页时失败', async () => {
  assert.deepEqual(await probeTools(stdio('large'), secrets, { version }), { error: 'Tool list exceeds 256 KB' })
  assert.deepEqual(await probeTools(stdio('endless'), secrets, { version }), { error: 'Tool list exceeds 20 pages' })
})

test('stdio 整体超时后进程组结束，忽略 SIGTERM 的主进程被强制结束', {
  skip: process.platform === 'win32',
  timeout: 10000,
}, async () => {
  const path = join(tmpRoot(), 'ready.json')
  // Production escalates SIGTERM to SIGKILL after 1.5s; inject a short wait so the real timer path stays quick.
  assert.deepEqual(await probeTools(stdio('timeout', [path]), secrets, { version, timeoutMs: 2500, escalateMs: 100 }), {
    error: 'MCP tools probe timed out after 2500 ms',
  })
  const { pid, child } = JSON.parse(readFileSync(path, 'utf8'))
  assert.throws(() => process.kill(-pid, 0), { code: 'ESRCH' })
  assert.throws(() => process.kill(child, 0), { code: 'ESRCH' })
})

// provenance: synthetic Streamable HTTP fixture, loopback only.
async function server(t, handle) {
  const http = createServer(async (req, res) => {
    try {
      let body = ''
      for await (const chunk of req) body += chunk
      await handle(req, res, body ? JSON.parse(body) : null)
    } catch (err) {
      res.writeHead(500).end(err.message)
    }
  })
  http.listen(0, '127.0.0.1')
  await once(http, 'listening')
  t.after(
    () =>
      new Promise((resolve) => {
        http.close(resolve)
        http.closeAllConnections()
      }),
  )
  return { name: 'probe-http', transport: 'http', auth: 'none', url: `http://127.0.0.1:${http.address().port}/mcp` }
}

for (const sse of [false, true]) {
  test(`HTTP MCP ${sse ? 'SSE' : 'JSON'} 支持初始化、会话头、游标和 DELETE`, async (t) => {
    const seen = []
    const definition = await server(t, (req, res, frame) => {
      seen.push({ method: frame?.method ?? req.method, headers: req.headers, params: frame?.params })
      if (!frame || frame.id === undefined) return res.writeHead(202).end()
      const result =
        frame.method === 'initialize'
          ? { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'synthetic', version: '1.0.0' } }
          : {
              tools: [{ name: frame.params?.cursor ? 'two' : 'one', inputSchema: { type: 'object' } }],
              ...(!frame.params?.cursor ? { nextCursor: 'page-two' } : {}),
            }
      const payload = JSON.stringify({ jsonrpc: '2.0', id: frame.id, result })
      const headers = { 'content-type': sse ? 'text/event-stream' : 'application/json' }
      if (frame.method === 'initialize') headers['Mcp-Session-Id'] = 'synthetic-session'
      res.writeHead(200, headers)
      if (!sse) return res.end(payload)
      // 按 SSE 事件边界取响应，服务器可以保持连接。
      res.write(`: greeting\r\nevent: message\r\ndata: ${payload}\r\n`)
      res.write('\r\n')
    })
    const result = await probeTools(definition, '', { version })
    assert.deepEqual(
      result.tools?.map((tool) => tool.name),
      ['one', 'two'],
      result.error,
    )
    assert.deepEqual(
      seen.map((r) => r.method),
      ['initialize', 'notifications/initialized', 'tools/list', 'tools/list', 'DELETE'],
    )
    assert.equal(seen[0].headers.accept, 'application/json, text/event-stream')
    assert.deepEqual(seen[0].params.clientInfo, { name: 'agent-mesh', version })
    for (const { headers } of seen.slice(1)) {
      assert.equal(headers['mcp-session-id'], 'synthetic-session')
      assert.equal(headers['mcp-protocol-version'], '2025-06-18')
    }
    assert.deepEqual(seen[3].params, { cursor: 'page-two' })
  })
}

test('HTTP 4xx/5xx 保留状态和正文首 512 字节', async (t) => {
  for (const [status, reason] of [
    [404, 'Not Found'],
    [502, 'Bad Gateway'],
  ]) {
    const body = '远端原文' + 'x'.repeat(600)
    const definition = await server(t, (_req, res) => res.writeHead(status).end(body))
    assert.deepEqual(await probeTools(definition, '', { version }), {
      error: `HTTP ${status} ${reason}: ${Buffer.from(body).subarray(0, 512).toString()}`,
    })
  }
})
