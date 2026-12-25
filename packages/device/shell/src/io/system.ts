/** 把 shell 通道接到真实系统：OpenSSH、本机进程、进程表和 {stateDir}/shell/ 下的文件。 */
import { readFileSync, statSync } from 'node:fs'
import { uptime } from 'node:os'
import { join } from 'node:path'
import type { MeshConfig } from '@agent-mesh/infra/config'
import type { PeerClient } from '@agent-mesh/infra/peer-client'
import { ensure, object } from '@agent-mesh/kernel/errors'
import { validateShell } from '../config.ts'
import type { ShellPorts } from '../context.ts'
import { ensureCaKey, readHostKey, signCertificate } from './ca.ts'
import { ShellAuditLog, ShellSessionFiles, shellRoot } from './files.ts'
import { clearLinks, prepareLink } from './link.ts'
import { localShell } from './local-shell.ts'
import { listPids, procName } from './os-process.ts'
import { run } from './run.ts'

type Loose = Record<string, any>

export interface SystemShellOptions {
  config: MeshConfig
  peer: PeerClient
  configPath?: string
  safe(value: unknown): string
  diagnose(error: unknown): void
}

/**
 * 配置文件有改动时重读 shell 段。只校验这一段，授权引用的节点按当前生效的 peers 核对，
 * 其余段要重启才生效，写错了也不影响 shell 段。改坏的内容只报一次错，直到文件再次改动。
 */
const shellReloader = (path: string, config: MeshConfig): NonNullable<ShellPorts['reload']> => {
  let seen = 0
  return () => {
    const mtime = statSync(path).mtimeMs
    if (mtime === seen) return undefined
    seen = mtime
    const raw: unknown = JSON.parse(readFileSync(path, 'utf8'))
    ensure(object(raw), 'Expected mesh.config/2')
    const { shell } = raw as Loose
    return { shell: shell === undefined ? undefined : validateShell(shell, config) }
  }
}

/** 没有 stateDir 时不落盘：签发会被拒绝，会话视图为空，其他功能不受影响。 */
export function systemShell({ config, peer, configPath, safe, diagnose }: SystemShellOptions): { ports: ShellPorts; auditLog?: ShellAuditLog } {
  const stateDir = typeof config.stateDir === 'string' && config.stateDir ? config.stateDir : undefined
  const dir = stateDir ? shellRoot(stateDir) : '/nonexistent'
  const auditLog = stateDir ? new ShellAuditLog({ stateDir }) : undefined
  const ports: ShellPorts = {
    config,
    peer,
    audit: auditLog ?? { append: () => ({}), read: () => [] },
    sessions: stateDir ? new ShellSessionFiles({ stateDir }) : { write: () => {}, read: () => null, update: () => null, list: () => [], remove: () => {} },
    defaultCaFile: join(dir, 'ca'),
    ensureCa: ensureCaKey,
    sign: (opts) => signCertificate({ ...opts, tmpDir: join(dir, 'tmp') }),
    hostKey: readHostKey,
    ttyActivity: (path) => {
      try {
        const { atimeMs, mtimeMs } = statSync(path)
        return Math.max(atimeMs, mtimeMs)
      } catch {
        return null
      }
    },
    pids: listPids,
    procName,
    bootedAt: () => Date.now() - uptime() * 1000,
    run,
    localShell,
    link: () => {
      ensure(stateDir, 'Shell exec is not available', -32004)
      return prepareLink(stateDir as string)
    },
    clearLinks: () => {
      if (stateDir) clearLinks(stateDir)
    },
    safe,
    reload: configPath ? shellReloader(configPath, config) : undefined,
    diagnose,
  }
  return { ports, auditLog }
}
