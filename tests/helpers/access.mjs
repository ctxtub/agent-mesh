// provenance: synthetic — 假的 Cloudflare Access 签发方。密钥由测试现生成，公钥拉取注入假实现，不连网。
import { sign } from 'node:crypto'
import { createServer } from 'node:http'

export const TEAM = 'example.cloudflareaccess.com'
export const AUD = 'aud-test-label'
export const EMAIL = 'Owner@Example.com'

export function freePort() {
  return new Promise((resolve) => {
    const probe = createServer()
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address()
      probe.close(() => resolve(port))
    })
  })
}

export function jwkOf(publicKey, kid) {
  return { kty: 'RSA', kid, alg: 'RS256', use: 'sig', ...publicKey.export({ format: 'jwk' }) }
}

/** 签一枚 Access JWT；claims 缺省为完全合法的值。 */
export function makeToken(privateKey, { kid = 'k1', aud = AUD, iss = `https://${TEAM}`, exp = 4102444800, nbf, email = EMAIL, alg = 'RS256' } = {}) {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')
  const header = encode({ alg, kid })
  const payload = encode({ aud, iss, exp, ...(nbf === undefined ? {} : { nbf }), email, sub: 'sub-test' })
  return `${header}.${payload}.${sign('RSA-SHA256', Buffer.from(`${header}.${payload}`), privateKey).toString('base64url')}`
}
