// provenance: synthetic — 测试内生成 RSA 密钥与自签证书，JWKS 拉取注入假实现，不连网。
// 覆盖控制台公网入口模式：Access 准入、Host / Origin、响应头、upgrade 挂点、
// 普通模式回归、CLI --public 与 config check。

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { connect as tlsConnect } from 'node:tls'
import { fileURLToPath } from 'node:url'
import { checkConfigFile } from '../apps/cli/lib/daemon.js'
import { WebConsole } from '../apps/web/lib/index.js'
import { validateConfig } from './config.mjs'
import { AUD, EMAIL, freePort, jwkOf, makeToken, TEAM } from './helpers/access.mjs'
import { cliMain, makeCertificate } from './helpers.mjs'

const CLI = fileURLToPath(new URL('../bin/agent-mesh.mjs', import.meta.url))
const ORIGIN = 'https://mesh.example.com'
const ORIGIN_HOST = 'mesh.example.com'
const AGENT = 'https://agent.example.com'
const NOW = 1_800_000_000_000
const HEADERS = {
  'strict-transport-security': 'max-age=31536000',
  'x-content-type-options': 'nosniff',
  'content-security-policy': "frame-ancestors 'none'",
  'referrer-policy': 'same-origin',
}
const UPGRADE_HEADERS = { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-key': randomBytes(16).toString('base64'), 'sec-websocket-version': '13' }

function entryOf(tls, overrides = {}) {
  const entry = {
    listen: '127.0.0.1:18080',
    origin: ORIGIN,
    tls,
    access: { teamDomain: TEAM, aud: AUD, emails: [EMAIL] },
    ...overrides,
  }
  return {
    entry,
    config: (stateDir) => ({
      schemaVersion: 'mesh.config/2',
      nodeId: 'node-public',
      alias: 'public',
      stateDir,
      listen: { host: '127.0.0.1', port: 0 },
      agents: { one: { plugin: 'caller', connector: 'one' } },
      console: { public: entry },
    }),
  }
}

const validate = (config) => validateConfig(config, {}, { plugins: () => ({}) }).console.public

function operatorState(dir) {
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'operator.json')
  writeFileSync(file, JSON.stringify({ token: randomBytes(32).toString('hex') }), { mode: 0o600 })
  chmodSync(file, 0o600)
}

/** 直连回环端口发请求。公网模式必须给 base（https://127.0.0.1:端口/），Host 头由 hostHeader 指定（缺省为入口域名）。 */
function raw(base, { method = 'GET', path = '/', headers = {}, body, ca, hostHeader } = {}) {
  const target = new URL(base)
  const secure = target.protocol === 'https:'
  const lib = secure ? httpsRequest : httpRequest
  return new Promise((resolve, reject) => {
    const host = hostHeader ?? (secure ? ORIGIN_HOST : undefined)
    const req = lib(
      {
        host: target.hostname,
        port: target.port,
        servername: secure ? ORIGIN_HOST : undefined,
        ca,
        method,
        path,
        headers: { ...(host === undefined ? {} : { host }), ...headers },
      },
      (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8'), headers: res.headers }))
      },
    )
    req.on('upgrade', () => reject(new Error('unexpected upgrade')))
    req.once('error', reject)
    req.end(body)
  })
}

const securityHeaders = (res) => Object.fromEntries(Object.keys(HEADERS).map((name) => [name, res.headers[name]]))

/** 起一个公网模式控制台；返回实例、直连地址与证书。 */
async function publicConsole(t, root, access, origin = ORIGIN) {
  const pem = makeCertificate(root)
  const stateDir = join(root, 'state')
  operatorState(stateDir)
  const port = await freePort()
  const entry = validate(entryOf({ cert: pem.certPath, key: pem.keyPath }, { origin, listen: `127.0.0.1:${port}` }).config(stateDir))
  const web = await new WebConsole({ config: { stateDir, nodeId: 'node-public' }, socket: join(root, 'absent.sock'), publicEntry: entry, access }).start()
  t.after(() => web.close())
  assert.equal(web.port, port)
  return { web, base: `https://127.0.0.1:${port}/`, ca: pem.cert, entry, stateDir }
}

test('config check：console.public 逐字段校验、TLS 文件实测、取值归一化', () => {
  const root = mkdtempSync(join(tmpdir(), 'mesh-test-public-cfg-'))
  try {
    const pem = makeCertificate(root)
    const tls = { cert: pem.certPath, key: pem.keyPath }
    const stateDir = join(root, 'state')
    const valid = (entry) => validate(entryOf(tls, entry).config(stateDir))
    const failure = (entry, pattern) =>
      assert.throws(
        () => valid(entry),
        (e) => e.code === -32602 && pattern.test(e.message),
      )

    // 合法配置：emails 小写去重，origin 归一为裸 origin，teamDomain 小写。
    const ok = valid({
      access: { teamDomain: 'Example.CloudflareAccess.com', aud: AUD, emails: ['Owner@Example.com', 'other@example.com', 'owner@example.com'] },
    })
    assert.deepEqual(ok.origin, [ORIGIN])
    assert.equal(ok.listen, '127.0.0.1:18080')
    assert.deepEqual(ok.access, { teamDomain: TEAM, aud: AUD, emails: ['owner@example.com', 'other@example.com'] })
    assert.deepEqual(ok.tls, { cert: join(root, 'origin.crt'), key: join(root, 'origin.key') })
    assert.equal(valid({ listen: '[::1]:18080' }).listen, '[::1]:18080')
    assert.deepEqual(valid({ origin: 'https://mesh.example.com:443/' }).origin, [ORIGIN])
    assert.deepEqual(valid({ origin: [ORIGIN, AGENT, ORIGIN + '/'] }).origin, [ORIGIN, AGENT])
    for (const origin of [[], [ORIGIN, 'http://agent.example.com'], [ORIGIN, AGENT + '/app'], Array(9).fill(ORIGIN)])
      failure({ origin }, /console\.public\.origin/)

    // 四个字段全部必填。
    const base = entryOf(tls).entry
    for (const field of ['listen', 'origin', 'tls', 'access'])
      assert.throws(
        () => valid({ ...base, [field]: undefined }),
        (e) => e.code === -32602 && e.message === `console.public.${field} is required`,
      )
    failure({ extra: true }, /console\.public\.extra is not supported/)

    for (const listen of [
      '0.0.0.0:18080',
      'localhost:18080',
      '127.0.0.1:0',
      '127.0.0.1:70000',
      '127.0.0.1',
      '[::]:18080',
      18080,
      'example.com:18080',
      '127.0.0.1:18080/path',
    ])
      failure({ listen }, /console\.public\.listen/)
    for (const origin of [
      'http://mesh.example.com',
      'https://mesh.example.com/app',
      'https://mesh.example.com/app/',
      'https://mesh.example.com?x=1',
      'mesh.example.com',
      'https://user@mesh.example.com',
      'https://mesh.example.com#f',
      'https://mesh.example.com:abc',
      42,
    ])
      failure({ origin }, /console\.public\.origin/)
    failure({ tls: { ...tls, cert: 'relative/origin.crt' } }, /console\.public\.tls\.cert must be an absolute path/)
    failure({ tls: { ...tls, key: 42 } }, /console\.public\.tls\.key must be an absolute path/)
    failure({ tls: { ...tls, extra: '/x' } }, /console\.public\.tls\.extra is not supported/)
    failure({ tls: { cert: tls.cert } }, /console\.public\.tls\.key must be an absolute path/)
    failure({ tls: '/etc/dsh/origin.crt' }, /console\.public\.tls must be an object/)
    for (const teamDomain of [
      'example',
      'https://example.cloudflareaccess.com',
      'example.cloudflareaccess.com/certs',
      'exam_ple.cloudflareaccess.com',
      'Team..example.com',
      42,
    ])
      failure({ access: { ...base.access, teamDomain } }, /console\.public\.access\.teamDomain/)
    for (const aud of ['', 'a b', 42]) failure({ access: { ...base.access, aud } }, /console\.public\.access\.aud/)
    for (const emails of [[], 'owner@example.com', ['not-an-email'], [undefined], ['a@b', 'a@b']])
      failure({ access: { ...base.access, emails } }, /console\.public\.access\.emails/)
    failure({ access: { ...base.access, extra: 1 } }, /console\.public\.access\.extra is not supported/)
    failure({ access: TEAM }, /console\.public\.access must be an object/)

    const withConsole = (console) => ({ ...entryOf(tls).config(stateDir), console })
    assert.throws(() => validateConfig(withConsole({ private: {} }), {}, { plugins: () => ({}) }), /console\.private is not supported/)
    assert.throws(() => validateConfig(withConsole({}), {}, { plugins: () => ({}) }), /console\.public must be an object/)
    assert.throws(() => validateConfig(withConsole(null), {}, { plugins: () => ({}) }), /console must be an object/)
    assert.throws(() => validateConfig(withConsole([]), {}, { plugins: () => ({}) }), /console must be an object/)
    assert.equal(
      validateConfig({ ...entryOf(tls).config(stateDir), console: undefined }, {}, { plugins: () => ({}) }).console,
      undefined,
      '未配置 console 时行为不变',
    )

    // config check：TLS 文件读不到、内容不是证书 / 私钥、与证书不配对都报错，且不回显内容。
    const check = (tlsPatch) => {
      const path = join(root, 'mesh.json')
      writeFileSync(path, JSON.stringify(entryOf({ ...tls, ...tlsPatch }).config(stateDir)))
      return checkConfigFile(path)
    }
    assert.deepEqual(check({}).errors, [])
    assert.match(check({ key: join(root, 'missing.key') }).errors.join('\n'), /console\.public\.tls\.key cannot be read/)
    const bogus = join(root, 'bogus.key')
    writeFileSync(bogus, 'not-a-private-key-secret-marker\n')
    const invalid = check({ key: bogus }).errors.join('\n')
    assert.match(invalid, /console\.public\.tls\.key is not a valid private key/)
    assert.ok(!invalid.includes('not-a-private-key-secret-marker'))
    makeCertificate(root, 'other')
    assert.match(check({ key: join(root, 'other.key') }).errors.join('\n'), /console\.public\.tls\.key does not match console\.public\.tls\.cert/)
    const text = join(root, 'text.crt')
    writeFileSync(text, 'plain-text-cert-marker\n')
    assert.match(check({ cert: text }).errors.join('\n'), /console\.public\.tls\.cert is not a valid certificate/)
    assert.equal(check({}).ok, true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('公网入口：无令牌与各类错误令牌 403，正确令牌 200，带固定安全头，日志只记原因类别', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'mesh-test-public-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const other = generateKeyPairSync('rsa', { modulusLength: 2048 })
  let fetches = 0
  const logs = []
  const { web, base, ca } = await publicConsole(t, root, {
    fetchJwks: async (url) => {
      fetches++
      assert.equal(url, `https://${TEAM}/cdn-cgi/access/certs`)
      return { keys: [jwkOf(publicKey, 'k1')] }
    },
    now: () => NOW,
    log: (line) => logs.push(JSON.parse(line)),
  })
  assert.equal(web.url, `${ORIGIN}/`)

  const denied = [
    ['无令牌', {}, 'missing'],
    ['错 aud', { 'cf-access-jwt-assertion': makeToken(privateKey, { aud: 'other-aud' }) }, 'aud'],
    ['aud 是数组且不含配置值', { 'cf-access-jwt-assertion': makeToken(privateKey, { aud: ['x', 'other-aud'] }) }, 'aud'],
    ['过期', { 'cf-access-jwt-assertion': makeToken(privateKey, { exp: NOW / 1000 - 3600 }) }, 'expired'],
    ['尚未生效', { 'cf-access-jwt-assertion': makeToken(privateKey, { nbf: NOW / 1000 + 600 }) }, 'expired'],
    ['exp 非数字', { 'cf-access-jwt-assertion': makeToken(privateKey, { exp: 'soon' }) }, 'expired'],
    ['错邮箱', { 'cf-access-jwt-assertion': makeToken(privateKey, { email: 'stranger@example.com' }) }, 'email'],
    ['邮箱非字符串', { 'cf-access-jwt-assertion': makeToken(privateKey, { email: 42 }) }, 'email'],
    ['错签名', { 'cf-access-jwt-assertion': makeToken(other.privateKey) }, 'signature'],
    ['错签发者', { 'cf-access-jwt-assertion': makeToken(privateKey, { iss: ORIGIN }) }, 'issuer'],
    ['非 RS256', { 'cf-access-jwt-assertion': makeToken(privateKey, { alg: 'none' }) }, 'signature'],
    ['乱码令牌', { 'cf-access-jwt-assertion': 'not.a.jwt' }, 'signature'],
    ['空 cookie', { cookie: 'CF_Authorization=' }, 'missing'],
  ]
  for (const [label, headers, reason] of denied) {
    for (const path of ['/healthz', '/', '/api/query']) {
      const res = await raw(base, { path, headers, ca })
      assert.equal(res.status, 403, `${label} ${path}`)
      assert.deepEqual(JSON.parse(res.body), { error: 'Forbidden' })
      assert.deepEqual(securityHeaders(res), HEADERS)
    }
    assert.deepEqual(logs.at(-1), { event: 'console.public.denied', transport: 'http', reason }, label)
  }
  const logText = JSON.stringify(logs)
  for (const [, headers] of denied) for (const value of Object.values(headers)) assert.ok(!logText.includes(String(value)), '日志不含令牌')
  assert.ok(!logText.includes('stranger@example.com') && !logText.includes('owner@example.com'), '日志不含邮箱全文')
  assert.equal(logs.length, denied.length * 3, '每个被拒请求记一行')

  // 正确令牌：健康检查与静态页 200；邮箱比较不分大小写；aud 可为数组；exp 在 60 秒容差内。
  const good = { 'cf-access-jwt-assertion': makeToken(privateKey) }
  const health = await raw(base, { path: '/healthz', headers: good, ca })
  assert.equal(health.status, 200)
  assert.deepEqual(JSON.parse(health.body), { ok: true, daemon: false, nodeId: 'node-public' })
  const page = await raw(base, { path: '/', headers: good, ca })
  assert.equal(page.status, 200)
  assert.match(page.headers['content-type'], /text\/html/)
  assert.match(page.body, /Agent Mesh/)
  assert.deepEqual(securityHeaders(page), HEADERS)
  assert.equal(
    (
      await raw(base, {
        path: '/healthz',
        headers: { 'cf-access-jwt-assertion': makeToken(privateKey, { email: 'OWNER@example.com', aud: [AUD, 'x'], exp: NOW / 1000 - 30 }) },
        ca,
      })
    ).status,
    200,
  )
  // cookie CF_Authorization 也可携带令牌；头与 cookie 同时存在时以头为准。
  assert.equal((await raw(base, { path: '/healthz', headers: { cookie: `other=x; CF_Authorization=${makeToken(privateKey)}` }, ca })).status, 200)
  assert.equal(
    (await raw(base, { path: '/healthz', headers: { cookie: `CF_Authorization=${makeToken(privateKey)}`, 'cf-access-jwt-assertion': 'bad' }, ca })).status,
    403,
  )
  assert.equal((await raw(base, { path: '/nope', headers: good, ca })).status, 404)
  assert.equal(logs.length, denied.length * 3 + 1)
  assert.equal(fetches, 1, '合法 kid 命中缓存，不重复拉取')
})

test('公网入口：错 Host 与回环 Host 拒绝，Origin 必须等于入口 origin，写入口校验保持', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'mesh-test-public-host-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const logs = []
  const { web, base, ca } = await publicConsole(
    t,
    root,
    { fetchJwks: async () => ({ keys: [jwkOf(publicKey, 'k1')] }), log: (line) => logs.push(JSON.parse(line)) },
    [ORIGIN, AGENT],
  )
  const token = { 'cf-access-jwt-assertion': makeToken(privateKey) }
  assert.equal(web.url, ORIGIN + '/')
  for (const hostHeader of [ORIGIN_HOST, 'agent.example.com']) {
    for (const origin of [ORIGIN, AGENT]) {
      const res = await raw(base, { path: '/healthz', headers: { ...token, origin }, ca, hostHeader })
      assert.equal(res.status, origin === `https://${hostHeader}` ? 200 : 403)
    }
  }
  const badHosts = [
    'evil.example',
    'mesh.example.com.evil.example',
    `mesh.example.com:${web.port}`,
    `127.0.0.1:${web.port}`,
    `localhost:${web.port}`,
    `[::1]:${web.port}`,
    '127.0.0.1:9910',
    'localhost:9910',
  ]
  for (const hostHeader of badHosts) {
    const res = await raw(base, { path: '/healthz', headers: token, ca, hostHeader })
    assert.equal(res.status, 403, `Host ${hostHeader}`)
    assert.deepEqual(JSON.parse(res.body), { error: 'Forbidden' })
    assert.deepEqual(logs.at(-1), { event: 'console.public.denied', transport: 'http', reason: 'host' })
  }
  // Host 比较不分大小写。
  assert.equal((await raw(base, { path: '/healthz', headers: token, ca, hostHeader: 'MESH.Example.Com' })).status, 200)

  // Origin：带外站 Origin 时即使令牌合法也拒绝；写入口的同源、自定义头校验以入口 origin 为比较对象。
  assert.equal((await raw(base, { path: '/healthz', headers: { ...token, origin: 'https://evil.example' }, ca })).status, 403)
  assert.deepEqual(logs.at(-1), { event: 'console.public.denied', transport: 'http', reason: 'origin' })
  assert.equal((await raw(base, { path: '/healthz', headers: { ...token, origin: `${ORIGIN}/` }, ca })).status, 403)
  assert.equal((await raw(base, { path: '/healthz', headers: { ...token, origin: ORIGIN }, ca })).status, 200)
  const post = (headers, path = '/api/assistant') =>
    raw(base, {
      method: 'POST',
      path,
      headers: { 'content-type': 'application/json', ...token, ...headers },
      body: JSON.stringify({ method: 'assistant.view', args: {} }),
      ca,
    })
  assert.equal((await post({ origin: 'https://evil.example', 'x-agent-mesh-console': 'assistant' })).status, 403)
  assert.equal((await post({ origin: ORIGIN })).status, 403, '缺少自定义头')
  assert.equal((await post({ origin: ORIGIN, 'x-agent-mesh-console': 'assistant', 'sec-fetch-site': 'cross-site' })).status, 403)
  assert.equal((await post({ origin: ORIGIN, 'x-agent-mesh-console': 'login' })).status, 403)
  assert.equal((await post({ origin: ORIGIN, 'x-agent-mesh-console': 'assistant' }, '/api/mcp-login')).status, 403)
  // 校验通过后进入现有路由：守护未连接，由原有处理回 400。
  const passed = await post({ origin: ORIGIN, 'x-agent-mesh-console': 'assistant' })
  assert.equal(passed.status, 400)
  assert.deepEqual(JSON.parse(passed.body), { error: 'Mesh daemon is not connected' })
  const login = await post({ origin: ORIGIN, 'x-agent-mesh-console': 'login' }, '/api/mcp-login')
  assert.equal(login.status, 400)
  assert.deepEqual(JSON.parse(login.body), { error: 'Mesh daemon is not connected' })
})

test('公网入口：JWKS 未知 kid 强制刷新一次，拉取失败用旧缓存，无缓存拒绝', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'mesh-test-public-jwks-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const first = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const second = generateKeyPairSync('rsa', { modulusLength: 2048 })
  let jwks = { keys: [jwkOf(first.publicKey, 'k1')] }
  let fetches = 0
  let offline = false
  let clock = NOW
  const logs = []
  const { base, ca } = await publicConsole(t, root, {
    fetchJwks: async () => {
      fetches++
      if (offline) throw new Error('offline')
      return structuredClone(jwks)
    },
    now: () => clock,
    log: (line) => logs.push(JSON.parse(line)),
  })
  const call = async (token) => {
    const before = logs.length
    const res = await raw(base, { path: '/healthz', headers: { 'cf-access-jwt-assertion': token }, ca })
    return { status: res.status, reason: logs.length > before ? logs.at(-1).reason : undefined }
  }
  const old = makeToken(first.privateKey)
  const rotated = makeToken(second.privateKey, { kid: 'k2' })

  assert.equal((await call(old)).status, 200)
  assert.equal(fetches, 1)
  // 未知 kid：缓存仍在有效期内也强制刷新一次；刷新后仍不认识则拒绝。
  const unknown = await call(rotated)
  assert.equal(unknown.status, 403)
  assert.equal(unknown.reason, 'signature')
  assert.equal(fetches, 2)
  // 强制刷新有最小间隔：间隔内的未知 kid 直接拒绝，不再触发拉取。
  assert.equal((await call(rotated)).status, 403)
  assert.equal(fetches, 2)
  assert.equal((await call(old)).status, 200, '旧密钥仍可用')
  assert.equal(fetches, 2)
  // Access 轮换密钥：间隔过后再遇到未知 kid 又强制刷新一次，刷新拿到的密钥立即生效。
  jwks = { keys: [jwkOf(second.publicKey, 'k2'), jwkOf(first.publicKey, 'k1')] }
  clock += 31 * 1000
  assert.equal((await call(rotated)).status, 200)
  assert.equal(fetches, 3)
  assert.equal((await call(rotated)).status, 200)
  assert.equal(fetches, 3)
  // 缓存 10 分钟内不重新拉取；过期后重新拉取。
  clock += 9 * 60 * 1000
  assert.equal((await call(rotated)).status, 200)
  assert.equal(fetches, 3)
  clock += 2 * 60 * 1000
  assert.equal((await call(rotated)).status, 200)
  assert.equal(fetches, 4)
  // 缓存过期后拉取失败：沿用旧缓存继续放行。
  offline = true
  clock += 11 * 60 * 1000
  assert.equal((await call(rotated)).status, 200)
  assert.equal(fetches, 5)
  assert.equal(logs.length, 2)
})

test('公网入口：JWKS 无缓存且拉取失败时拒绝', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'mesh-test-public-jwks-cold-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const logs = []
  const { base, ca } = await publicConsole(t, root, {
    fetchJwks: async () => {
      throw new Error('offline')
    },
    log: (line) => logs.push(JSON.parse(line)),
  })
  const token = makeToken(generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey)
  const res = await raw(base, { path: '/healthz', headers: { 'cf-access-jwt-assertion': token }, ca })
  assert.equal(res.status, 403)
  assert.deepEqual(JSON.parse(res.body), { error: 'Forbidden' })
  assert.deepEqual(logs, [{ event: 'console.public.denied', transport: 'http', reason: 'jwks' }])
})

test('公网入口：upgrade 无令牌 403 后关闭，通过后交给语音桥，非 /ws/voice 路径 404', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'mesh-test-public-upgrade-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const logs = []
  const { web, ca } = await publicConsole(
    t,
    root,
    { fetchJwks: async () => ({ keys: [jwkOf(publicKey, 'k1')] }), log: (line) => logs.push(JSON.parse(line)) },
    [ORIGIN, AGENT],
  )
  // 直接读裸套接字：拒绝时应收到一行 HTTP/1.1 状态行，随后连接被服务端关闭。
  const upgrade = (headers, path = '/ws/voice', hostHeader = ORIGIN_HOST) =>
    new Promise((resolve, reject) => {
      const socket = tlsConnect({ host: '127.0.0.1', port: web.port, servername: ORIGIN_HOST, ca })
      let data = ''
      socket.setEncoding('utf8')
      socket.on('data', (chunk) => (data += chunk))
      socket.on('error', reject)
      socket.on('close', () => resolve({ line: data.split('\r\n')[0], closed: true }))
      const fields = { host: hostHeader, ...UPGRADE_HEADERS, ...headers }
      socket.on('secureConnect', () =>
        socket.end(
          `GET ${path} HTTP/1.1\r\n${Object.entries(fields)
            .map(([k, v]) => `${k}: ${v}`)
            .join('\r\n')}\r\n\r\n`,
        ),
      )
    })
  const rejectLine = async (headers, reason, hostHeader) => {
    const res = await upgrade(headers, '/ws/voice', hostHeader)
    assert.equal(res.line, 'HTTP/1.1 403 Forbidden', JSON.stringify(res))
    assert.equal(res.closed, true)
    assert.deepEqual(logs.at(-1), { event: 'console.public.denied', transport: 'upgrade', reason })
  }
  await rejectLine({ origin: ORIGIN }, 'missing')
  await rejectLine({ origin: ORIGIN, 'cf-access-jwt-assertion': makeToken(privateKey, { email: 'stranger@example.com' }) }, 'email')
  await rejectLine({ 'cf-access-jwt-assertion': makeToken(privateKey) }, 'host', `127.0.0.1:${web.port}`)
  await rejectLine({ 'cf-access-jwt-assertion': makeToken(privateKey), origin: 'https://evil.example' }, 'origin')
  const token = { 'cf-access-jwt-assertion': makeToken(privateKey), origin: ORIGIN }
  await rejectLine({ 'cf-access-jwt-assertion': makeToken(privateKey) }, 'origin')
  await rejectLine(token, 'origin', 'agent.example.com')
  await rejectLine({ ...token, origin: AGENT }, 'origin')
  const other = await upgrade(token, '/ws/other')
  assert.equal(other.line, 'HTTP/1.1 404 Not Found', '只接受 /ws/voice')
  assert.equal(other.closed, true)
  // 准入通过后交给语音桥：守护未连接时由语音桥回 503。
  const offline = await upgrade(token)
  assert.equal(offline.line, 'HTTP/1.1 503 Service Unavailable')
  assert.equal(offline.closed, true)
  assert.equal((await upgrade({ ...token, origin: AGENT }, '/ws/voice', 'agent.example.com')).line, 'HTTP/1.1 503 Service Unavailable')
  assert.equal(logs.length, 7, '通过准入的请求不记拒绝日志')

  // 接线后：通过准入的升级请求连同首帧交给 voiceUpgrade；请求头带入口 Host 与 Origin。
  const seen = []
  web.voiceUpgrade = (req, socket, head) => {
    seen.push({ url: req.url, host: req.headers.host, origin: req.headers.origin, upgrade: req.headers.upgrade, head: head.length })
    socket.end('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n')
  }
  const switched = await new Promise((resolve, reject) => {
    const req = httpsRequest({
      host: '127.0.0.1',
      port: web.port,
      servername: ORIGIN_HOST,
      ca,
      path: '/ws/voice?x=1',
      headers: { host: ORIGIN_HOST, ...UPGRADE_HEADERS, ...token },
    })
    req.on('upgrade', (res, socket) => {
      socket.destroy()
      resolve(res.statusCode)
    })
    req.once('response', (res) => resolve(res.statusCode))
    req.once('error', reject)
    req.end()
  })
  assert.equal(switched, 101)
  assert.deepEqual(seen, [{ url: '/ws/voice?x=1', host: ORIGIN_HOST, origin: ORIGIN, upgrade: 'websocket', head: 0 }])
})

test('普通模式回归：回环 HTTP、无需令牌、不带公网安全头、Host 与 upgrade 校验不变', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'mesh-test-public-plain-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const stateDir = join(root, 'state')
  operatorState(stateDir)
  const web = await new WebConsole({ config: { stateDir, nodeId: 'node-plain' }, port: 0, socket: join(root, 'absent.sock') }).start()
  t.after(() => web.close())
  assert.match(web.url, /^http:\/\/127\.0\.0\.1:\d+\/$/)
  const health = await raw(web.url, { path: '/healthz' })
  assert.equal(health.status, 200)
  for (const name of Object.keys(HEADERS)) assert.equal(health.headers[name], undefined, name)
  assert.equal((await raw(web.url)).status, 200)
  const other = await raw(web.url, { path: '/healthz', hostHeader: 'evil.example' })
  assert.equal(other.status, 403)
  assert.deepEqual(JSON.parse(other.body), { error: 'Forbidden host' })
  const cross = await raw(web.url, { path: '/healthz', headers: { origin: 'https://evil.example' } })
  assert.equal(cross.status, 403)
  assert.deepEqual(JSON.parse(cross.body), { error: 'Cross-origin requests are not accepted' })
  assert.equal((await raw(web.url, { path: '/healthz', headers: { origin: web.url.slice(0, -1) } })).status, 200)
  const upgrade = (headers = {}, hostHeader) => raw(web.url, { path: '/ws/voice', headers: { ...UPGRADE_HEADERS, ...headers }, hostHeader })
  assert.equal((await upgrade({}, 'evil.example')).status, 403)
  assert.equal((await upgrade({ origin: 'https://evil.example' })).status, 403)
  assert.equal((await upgrade()).status, 403, '升级请求必须带同源 Origin')
  assert.equal((await upgrade({ origin: web.url.slice(0, -1), 'sec-fetch-site': 'cross-site' })).status, 403, 'Sec-Fetch-Site 必须是 same-origin')
  assert.equal((await upgrade({ origin: web.url.slice(0, -1), 'sec-fetch-site': 'same-origin' })).status, 503, '通过准入后交给语音桥，守护未连接回 503')
})

test('CLI：--help 列出 --public，--public 需要 console.public，公网模式可启动并拒绝无令牌请求', async () => {
  // 参数与帮助文本走进程内 main；只有真正的公网模式启动保留 CLI 子进程。
  assert.match((await cliMain(['--help'])).stdout, /agent-mesh web --config FILE --public \(public entry/)

  const root = mkdtempSync(join(tmpdir(), 'mesh-test-public-cli-'))
  try {
    const pem = makeCertificate(root)
    const stateDir = join(root, 'state')
    operatorState(stateDir)
    const tls = { cert: pem.certPath, key: pem.keyPath }
    const plain = join(root, 'plain.json')
    const { console: _console, ...withoutConsole } = entryOf(tls).config(stateDir)
    writeFileSync(plain, JSON.stringify(withoutConsole))
    await assert.rejects(cliMain(['web', '--config', plain, '--public']), /web --public requires console\.public/)

    const port = await freePort()
    const config = join(root, 'mesh.json')
    writeFileSync(config, JSON.stringify(entryOf(tls, { listen: `127.0.0.1:${port}` }).config(stateDir)))
    await assert.rejects(cliMain(['web', '--config', config, '--public', '--port', String(port)]), /do not pass --port/)
    const checked = await cliMain(['config', 'check', '--config', config])
    assert.equal(checked.code, 0, checked.stdout)

    const child = spawn(process.execPath, [CLI, 'web', '--config', config, '--public'], { stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    child.stdout.on('data', (c) => (out += c))
    child.stderr.on('data', (c) => (err += c))
    const exited = new Promise((resolve) => child.once('exit', (code) => resolve(code)))
    try {
      const readyLine = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`console did not start: ${out} ${err}`)), 20000)
        const check = () => {
          const line = out.split('\n').find((l) => l.includes('"ready"'))
          if (line) {
            clearTimeout(timer)
            resolve(JSON.parse(line))
          }
        }
        child.stdout.on('data', check)
        check()
      })
      assert.equal(readyLine.public, true)
      assert.equal(readyLine.url, `${ORIGIN}/`)
      const base = `https://127.0.0.1:${port}/`
      // 经 CLI 启动的公网模式：Host 不符与乱码令牌不依赖 JWKS，全程不触网。
      assert.equal((await raw(base, { path: '/healthz', ca: pem.cert })).status, 403)
      assert.equal((await raw(base, { path: '/healthz', hostHeader: `127.0.0.1:${port}`, ca: pem.cert })).status, 403)
      const denied = await raw(base, { path: '/', headers: { 'cf-access-jwt-assertion': 'not.a.jwt' }, ca: pem.cert })
      assert.equal(denied.status, 403)
      assert.deepEqual(securityHeaders(denied), HEADERS)
    } finally {
      child.kill('SIGTERM')
      const code = await exited
      assert.equal(code, 0, `console exit: ${out} ${err}`)
    }
    assert.ok(!err.includes('PRIVATE KEY') && !out.includes('PRIVATE KEY'), '输出不回显私钥内容')
    assert.match(err, /"reason":"missing"/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('public HTTPS console close() resolves within 3s even with open HTTPS keep-alive connection', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'mesh-test-public-close-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const pem = makeCertificate(root)
  const stateDir = join(root, 'state')
  operatorState(stateDir)
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const port = await freePort()
  const tls = { cert: pem.certPath, key: pem.keyPath }
  const publicEntry = validate(entryOf(tls, { listen: `127.0.0.1:${port}` }).config(stateDir))
  const web = await new WebConsole({
    config: { stateDir, nodeId: 'node-public' },
    socket: join(root, 'missing.sock'),
    publicEntry,
    access: { fetchJwks: async () => ({ keys: [jwkOf(publicKey, 'k1')] }), now: () => NOW, log: () => {} },
  }).start()

  const agent = new HttpsAgent({ keepAlive: true, keepAliveMsecs: 60000, ca: pem.cert, servername: ORIGIN_HOST })
  t.after(() => agent.destroy())
  const token = makeToken(privateKey)
  await new Promise((resolve, reject) => {
    const req = httpsRequest(
      {
        host: '127.0.0.1',
        port,
        servername: ORIGIN_HOST,
        path: '/healthz',
        agent,
        headers: { host: ORIGIN_HOST, 'cf-access-jwt-assertion': token },
      },
      (res) => {
        assert.equal(res.statusCode, 200)
        res.resume()
        res.once('end', resolve)
      },
    )
    req.once('error', reject)
    req.end()
  })

  const startedAt = Date.now()
  await web.close()
  const elapsed = Date.now() - startedAt
  assert.ok(elapsed < 3000, `public WebConsole.close() took ${elapsed}ms, expected < 3000ms`)
})
