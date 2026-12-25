// provenance: synthetic OAuth server and synthetic MCP upstream; no real service or token.
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { atomicWrite } from '@agent-mesh/infra/atomic-file'
import { fetchOutbound, readBody } from '@agent-mesh/infra/http'
import { MESH_BIN } from '@agent-mesh/infra/paths'
import { Store } from '@agent-mesh/store'
import { McpCallLog } from '../../packages/collab/library/lib/io/call-log.js'
import { McpLibrary } from '../../packages/collab/library/lib/mcp/library.js'
import { tmpRoot, until } from '../helpers.mjs'

export const outbound = {
  fetch: (url, init) => fetchOutbound(url, init),
  readBody,
  writePrivate: (path, data) => atomicWrite(path, data, { mode: 0o600 }),
}
const base64url = (buffer) => buffer.toString('base64url')
export const REDIRECT = 'http://127.0.0.1:53999/callback'

async function readRequest(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  return Buffer.concat(chunks).toString('utf8')
}

/**
 * 合成的 OAuth + MCP 服务：令牌、会话号全部是测试常量。
 * state.token(form, res) 和 state.handle(message, res) 返回真值时由它们回应，可以是异步的。
 */
export async function fakeServer(t) {
  const state = {
    challenges: new Map(),
    issued: 0,
    valid: new Set(),
    refreshFails: false,
    refreshFailNext: 0,
    revoked: [],
    seen: [],
    tokenForms: [],
    sessions: new Set(),
  }
  const server = createServer(async (req, res) => {
    const body = await readRequest(req)
    const url = new URL(req.url, 'http://127.0.0.1')
    if (url.pathname === '/token') {
      const form = new URLSearchParams(body)
      state.tokenForms.push(Object.fromEntries(form))
      if (await state.token?.(form, res)) return
      if (form.get('grant_type') === 'authorization_code') {
        const challenge = state.challenges.get(form.get('code'))
        const computed = base64url(
          createHash('sha256')
            .update(form.get('code_verifier') ?? '')
            .digest(),
        )
        if (!challenge || challenge !== computed || form.get('client_secret') !== 'synthetic-client-secret') {
          res.writeHead(400, { 'content-type': 'application/json' })
          return res.end(JSON.stringify({ error: 'invalid_grant' }))
        }
      } else if (form.get('grant_type') === 'refresh_token') {
        const failOnce = state.refreshFailNext > 0
        if (failOnce) state.refreshFailNext--
        if (failOnce || state.refreshFails || form.get('refresh_token') !== 'synthetic-refresh') {
          res.writeHead(400, { 'content-type': 'application/json' })
          return res.end(JSON.stringify({ error: 'invalid_grant' }))
        }
      }
      const access = `synthetic-access-${++state.issued}`
      state.valid.add(access)
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(
        JSON.stringify({
          access_token: access,
          token_type: 'Bearer',
          expires_in: 3600,
          ...(form.get('grant_type') === 'authorization_code' ? { refresh_token: 'synthetic-refresh' } : {}),
          scope: 'read',
        }),
      )
    }
    if (url.pathname === '/revoke') {
      state.revoked.push(new URLSearchParams(body).get('token'))
      res.writeHead(200)
      return res.end()
    }
    if (url.pathname === '/mcp' || url.pathname === '/static') {
      const auth = req.headers.authorization ?? ''
      const key = req.headers['x-api-key']
      state.seen.push({
        path: url.pathname,
        auth,
        key,
        session: req.headers['mcp-session-id'],
        version: req.headers['mcp-protocol-version'],
        headers: req.headers,
      })
      const open = state.openHandshake && JSON.parse(body).method === 'initialize'
      const ok = open || state.rejectAll ? open : url.pathname === '/static' ? key === 'synthetic-static-key' : state.valid.has(auth.replace(/^Bearer /, ''))
      if (!ok) {
        res.writeHead(401, { 'content-type': 'application/json' })
        return res.end(JSON.stringify({ error: 'unauthorized' }))
      }
      const message = JSON.parse(body)
      if (await state.handle?.(message, res)) return
      if (message.id === undefined) {
        res.writeHead(202)
        return res.end()
      }
      if (message.method === 'initialize') {
        state.sessions.add('synthetic-session')
        res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'synthetic-session' })
        return res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: message.id,
            result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1' } },
          }),
        )
      }
      if (message.method === 'tools/list') {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: { progress: 1 } })}\n\n`)
        return res.end(
          `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { tools: [{ name: 'search', inputSchema: { type: 'object' } }] } })}\n\n`,
        )
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { echo: message.method } }))
    }
    res.writeHead(404)
    res.end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise((resolve) => server.close(resolve)))
  const origin = `http://127.0.0.1:${server.address().port}`
  return { origin, state }
}

export const oauthDefinition = (name, origin, fields = {}) => ({
  name,
  transport: 'http',
  auth: 'oauth',
  url: `${origin}/mcp`,
  oauth: {
    clientId: 'synthetic-client',
    clientSecret: '${CLIENT_SECRET}',
    scopes: ['read'],
    redirectUri: REDIRECT,
    authorizationEndpoint: `${origin}/authorize`,
    tokenEndpoint: `${origin}/token`,
    revocationEndpoint: `${origin}/revoke`,
    authorizationParams: { access_type: 'offline', prompt: 'consent' },
  },
  ...fields,
})

export function fixture(t, extra = {}, io = outbound) {
  const root = tmpRoot()
  const store = new Store(':memory:')
  const nodeDir = join(root, 'node-mcps')
  const config = { nodeId: 'mesh-test', alias: 'local', stateDir: root, mcp: { nodeDir, targets: [] }, ...extra }
  const library = new McpLibrary(
    config,
    store,
    null,
    MESH_BIN,
    () => undefined,
    undefined,
    '5.8.0',
    () => undefined,
    undefined,
    io,
    undefined,
    new McpCallLog(config),
  )
  t.after(async () => {
    await library.close()
    store.close()
  })
  return { library, root, store, nodeDir }
}

export async function publish(library, root, definition, secret, scope = { meshIds: ['local'], agentIds: ['local/claude'] }) {
  const dir = join(root, `package-${definition.name}`)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'mcp.json'), JSON.stringify(definition))
  if (secret !== undefined) writeFileSync(join(dir, '.env'), secret, { mode: 0o600 })
  return library.update({ name: definition.name, sourcePath: dir, ...scope })
}

/** 模拟浏览器：按授权链接登记 code 与 challenge，返回跳转后的地址。 */
export function approve(state, authorizationUrl, overrides = {}) {
  const url = new URL(authorizationUrl)
  const code = `synthetic-code-${state.challenges.size + 1}`
  state.challenges.set(code, url.searchParams.get('code_challenge'))
  const back = new URL(url.searchParams.get('redirect_uri'))
  back.searchParams.set('code', code)
  back.searchParams.set('state', overrides.state ?? url.searchParams.get('state'))
  return back.toString()
}

/** 登录好的 gmail：返回库、合成服务和读写令牌文件的办法。 */
export async function loggedIn(t, { io = outbound, definition = {} } = {}) {
  const { origin, state } = await fakeServer(t)
  const { library, root, store } = fixture(t, {}, io)
  const name = 'gmail'
  await publish(library, root, oauthDefinition(name, origin, definition), 'CLIENT_SECRET=synthetic-client-secret\n')
  const login = async () => {
    const begun = await library.login({ name }, {})
    await library.login({ name, complete: approve(state, begun.authorizationUrl) }, {})
  }
  await login()
  await until(async () => (await library.read(name)).tools?.length)
  const path = join(root, 'credentials', 'mcp', `${name}.json`)
  const token = () => JSON.parse(readFileSync(path, 'utf8'))
  return {
    library,
    store,
    state,
    name,
    path,
    login,
    token,
    patchToken: (fields) => writeFileSync(path, JSON.stringify({ ...token(), ...fields }), { mode: 0o600 }),
    refreshes: () => state.tokenForms.filter((form) => form.grant_type === 'refresh_token').length,
    relay: (message, signal) => library.relay({ name, message: { jsonrpc: '2.0', id: 1, ...message } }, 'claude', signal),
  }
}
