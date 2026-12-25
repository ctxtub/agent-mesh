import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, get } from 'node:http'
import test from 'node:test'
import { gunzipSync } from 'node:zlib'
import { PeerClient, readJSON } from '@agent-mesh/infra/peer-client'
import { json } from '../packages/transport/transport-http/lib/index.js'

test('JSON gzip negotiation and peer response limits use decoded bytes', async (t) => {
  const large = { message: '中文'.repeat(500) }
  const oversized = { message: 'x'.repeat(2 * 1024 * 1024) }
  const server = createServer(async (req, res) => {
    if (req.url === '/mesh') {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const { id } = JSON.parse(Buffer.concat(chunks))
      return json(req, res, 200, { jsonrpc: '2.0', id, result: large })
    }
    const data = req.url === '/small' ? { ok: true } : req.url === '/oversized' ? oversized : large
    json(req, res, 200, data)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    return new Promise((resolve) => server.close(resolve))
  })
  const baseUrl = `http://127.0.0.1:${server.address().port}`
  const wire = async (path, headers) => {
    const [res] = await once(get(baseUrl + path, { headers }), 'response')
    const chunks = []
    for await (const chunk of res) chunks.push(chunk)
    return { headers: res.headers, body: Buffer.concat(chunks) }
  }
  const gzip = { 'accept-encoding': 'deflate, gzip' }
  const plain = await wire('/large')
  assert.equal(plain.headers['content-encoding'], undefined)
  const packed = await wire('/large', gzip)
  assert.equal(packed.headers['content-encoding'], 'gzip')
  assert.equal(packed.headers.vary, 'accept-encoding')
  assert.deepEqual(gunzipSync(packed.body), plain.body)
  assert.equal((await wire('/small', gzip)).headers['content-encoding'], undefined)
  assert.equal((await wire('/large', { 'accept-encoding': 'gzip;q=0' })).headers['content-encoding'], undefined)
  const peer = new PeerClient({ peers: { remote: { baseUrl, token: 'test-only', timeoutMs: 2000 } } })
  assert.equal(JSON.stringify(await peer.rpc('remote', 'mesh.node.observe')), plain.body.toString())

  const bigWire = await wire('/oversized', gzip)
  assert.equal(bigWire.headers['content-encoding'], 'gzip')
  assert.ok(bigWire.body.length < 4096)
  const response = await fetch(baseUrl + '/oversized')
  assert.equal(response.headers.get('content-encoding'), 'gzip')
  await assert.rejects(readJSON(response), /Response exceeds size limit/)
})
