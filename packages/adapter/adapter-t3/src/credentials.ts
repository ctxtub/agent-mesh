/** T3 接单用到的本机凭据：接单授权和额度刷新凭证。 */
import type { HostCredential } from '@agent-mesh/infra/credential-registry'
import { credentialFileStatus, credentialPath, readCredential } from './auth.ts'
import { readUsageToken, usageTokenPath } from './usage-token.ts'

const authorization: HostCredential = {
  id: 't3-oauth',
  name: 'T3 接单授权',
  category: '主节点独有',
  issuer: '本机 T3',
  holder: '本节点守护与运维',
  permissions: '私有普通文件 0600，目录 0700，拒绝符号链接',
  rotation: 't3 auth login',
  locate: (stateDir) => ({ location: credentialPath(stateDir), status: credentialFileStatus(stateDir) }),
  observe(stateDir) {
    const identity = { id: this.id, name: 'T3 授权' }
    try {
      const credential = readCredential(stateDir)
      if (!credential) return { ...identity, status: 'missing', expiresAt: null }
      const { expiresAt } = credential
      return { ...identity, status: expiresAt <= Date.now() ? 'expired' : 'ok', expiresAt: new Date(expiresAt).toISOString() }
    } catch {
      return { ...identity, status: 'invalid', expiresAt: null }
    }
  },
}

const usageRefresh: HostCredential = {
  id: 't3-usage-refresh',
  name: 'T3 额度刷新凭证',
  category: '本机签发',
  issuer: '本机 T3',
  holder: '本节点守护与运维',
  permissions: '私有普通文件 0600，目录 0700',
  rotation: 't3 usage-token issue --force',
  locate(stateDir) {
    const location = usageTokenPath(stateDir)
    try {
      return { location, status: readUsageToken(stateDir) ? 'ok' : 'missing' }
    } catch {
      return { location, status: 'too-open' }
    }
  },
}

export const hostCredentials = (): HostCredential[] => [authorization, usageRefresh]
