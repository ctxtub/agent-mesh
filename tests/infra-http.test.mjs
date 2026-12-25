import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import test from 'node:test'
import { BodyTooLargeError, fetchOutbound, HttpError, outboundSignal, readBody } from '@agent-mesh/infra/http'
import { until } from './helpers.mjs'

// infra/http 是出站 HTTP 的传输层能力件：超时组合、redirect:'error'、响应体
// 上限读取；状态码与错误映射留给调用方（本文件断言的正是「不替调用方映射」）。
async function serve(t, handler) {
  const server = createServer(handler)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    return new Promise((r) => server.close(r))
  })
  return `http://127.0.0.1:${server.address().port}`
}

test('infra/http outboundSignal：内部 deadline 与外部 signal 并联', async () => {
  const c = new AbortController()
  const s = outboundSignal(60000, c.signal)
  assert.equal(s.aborted, false)
  c.abort()
  assert.equal(s.aborted, true, '外部 signal 中止必须传导')
  const s2 = outboundSignal(60000)
  assert.equal(s2.aborted, false, '无外部 signal 时仅内部 deadline')
  const s3 = outboundSignal(10)
  await until(() => s3.aborted)
  assert.equal(s3.aborted, true, '内部 deadline 到期必须中止')
})

test('infra/http fetchOutbound：方法/头/体透传，返回原始 Response', async (t) => {
  const base = await serve(t, (req, res) => {
    let b = ''
    req.on('data', (c) => (b += c))
    req.on('end', () => {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ m: req.method, h: req.headers['x-test'], b }))
    })
  })
  const res = await fetchOutbound(`${base}/x`, { timeoutMs: 2000, method: 'POST', headers: { 'x-test': 'v' }, body: 'payload' })
  assert.equal(res.status, 200)
  assert.deepEqual(await res.json(), { m: 'POST', h: 'v', b: 'payload' })
})

test('infra/http fetchOutbound：固定 redirect:error 且错误不映射', async (t) => {
  const base = await serve(t, (req, res) => {
    res.writeHead(302, { location: '/elsewhere' })
    res.end()
  })
  await assert.rejects(fetchOutbound(`${base}/r`, { timeoutMs: 2000 }), '重定向必须拒绝而非跟随')
})

test('infra/http fetchOutbound：内部超时与外部取消各自生效', async (t) => {
  const base = await serve(t, () => {})
  await assert.rejects(fetchOutbound(`${base}/hang`, { timeoutMs: 50 }), '内部 deadline 到期必须拒绝')
  const c = new AbortController()
  const p = fetchOutbound(`${base}/hang`, { timeoutMs: 60000, signal: c.signal })
  c.abort()
  await assert.rejects(p, '外部 signal 中止必须拒绝')
})

test('infra/http readBody：上限内读取、超限报错、空体为空', async (t) => {
  const base = await serve(t, (req, res) => {
    if (req.url === '/empty') {
      res.writeHead(204)
      res.end()
      return
    }
    res.end('0123456789')
  })
  const ok = await fetchOutbound(`${base}/b`, { timeoutMs: 2000 })
  assert.deepEqual(await readBody(ok, 10), Buffer.from('0123456789'))
  const over = await fetchOutbound(`${base}/b`, { timeoutMs: 2000 })
  await assert.rejects(
    readBody(over, 4),
    (e) => e instanceof BodyTooLargeError && e instanceof HttpError && e.maxBytes === 4 && e.message === 'Response exceeds size limit',
  )
  const empty = await fetchOutbound(`${base}/empty`, { timeoutMs: 2000 })
  assert.deepEqual(await readBody(empty, 10), Buffer.alloc(0), '无 body 响应读为空 Buffer')
})
