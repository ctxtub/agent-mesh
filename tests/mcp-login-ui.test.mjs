import assert from 'node:assert/strict'
import test from 'node:test'
import { mcpLogin, safeAuthorizationUrl } from '../apps/web/src/features/library/mcp-login.js'

// provenance: synthetic fetch stubs; no network.
test('控制台登录 MCP：请求带自定义头，授权链接限 https', async () => {
  const reply =
    (data, status = 200) =>
    async () => ({ ok: status < 400, status, json: async () => data })
  let seen
  const ok = await mcpLogin({ name: 'gmail' }, async (url, init) => {
    seen = { url, init }
    return { ok: true, status: 200, json: async () => ({ authorizationUrl: 'https://a.example/x' }) }
  })
  assert.equal(ok.authorizationUrl, 'https://a.example/x')
  assert.equal(seen.url, 'api/mcp-login')
  assert.equal(seen.init.headers['x-agent-mesh-console'], 'login')
  assert.equal(seen.init.headers['content-type'], 'application/json')
  await assert.rejects(mcpLogin({ name: 'gmail' }, reply({ error: 'No pending login' }, 400)), /No pending login/)

  assert.equal(safeAuthorizationUrl('https://accounts.google.com/o/oauth2/v2/auth?x=1'), 'https://accounts.google.com/o/oauth2/v2/auth?x=1')
  assert.equal(safeAuthorizationUrl('http://127.0.0.1:9/a'), 'http://127.0.0.1:9/a')
  assert.equal(safeAuthorizationUrl('javascript:alert(1)'), '')
  assert.equal(safeAuthorizationUrl('http://evil.example/a'), '')
  assert.equal(safeAuthorizationUrl('not a url'), '')
})
