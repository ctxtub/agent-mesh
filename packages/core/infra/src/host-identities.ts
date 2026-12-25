import { randomBytes } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { ensure, str } from '@agent-mesh/kernel/errors'
import type { MeshConfig } from './config/index.ts'
import { envFileFor } from './env-file.ts'
import type { SecretRegistry } from './secrets.ts'

type IdentityFile = { path: string; connectorId: string; agentId: string }

export function hostIdentityFiles(c: MeshConfig, configPath?: string): Map<string, IdentityFile> {
  const dir = configPath ? dirname(resolve(configPath)) : c.stateDir
  const paths = new Set([resolve(c.db), resolve(c.stateDir, 'operator.json')])
  if (configPath) {
    paths.add(resolve(configPath))
    paths.add(envFileFor(configPath))
  }
  const files = new Map<string, IdentityFile>()
  for (const [agentId, agent] of Object.entries(c.agents)) {
    if (typeof agent.connector !== 'string') continue
    const path = resolve(typeof agent.hostFile === 'string' ? agent.hostFile : join(dir, `${agentId}-host.json`))
    ensure(!paths.has(path), `Agent hostFile conflicts with another Mesh file: ${path}`)
    paths.add(path)
    files.set(agentId, { path, connectorId: agent.connector, agentId })
  }
  return files
}

function existingToken(file: IdentityFile, socket: string): string | undefined {
  if (!lstatSync(file.path, { throwIfNoEntry: false })?.isFile()) return undefined
  let fd: number
  try {
    fd = openSync(file.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch (error) {
    if (['ENOENT', 'ELOOP'].includes((error as NodeJS.ErrnoException).code ?? '')) return undefined
    throw error
  }
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || (stat.mode & 0o077) !== 0) return undefined
    let data
    try {
      data = JSON.parse(readFileSync(fd, 'utf8'))
    } catch (error) {
      if (error instanceof SyntaxError) return undefined
      throw error
    }
    if (
      data?.socket === socket &&
      data.connectorId === file.connectorId &&
      data.agentId === file.agentId &&
      typeof data.token === 'string' &&
      data.token.length >= 32
    )
      return data.token
    return undefined
  } finally {
    closeSync(fd)
  }
}

export class HostIdentities {
  readonly files: ReadonlyMap<string, IdentityFile>
  readonly connectors = new Map<string, { token: string; agents: string[] }>()

  constructor(
    c: MeshConfig,
    configPath: string | undefined,
    private readonly socket: string,
    private readonly secrets: SecretRegistry,
  ) {
    this.files = hostIdentityFiles(c, configPath)
    for (const file of this.files.values()) this.install(file, existingToken(file, socket) ?? this.issue(file))
  }

  rotate(agent: unknown) {
    const agentId = str(agent, 'agent', 64)
    const file = this.files.get(agentId)
    ensure(file, 'Agent has no host identity', -32001)
    this.install(file!, this.issue(file!))
    return { agentId, path: file!.path }
  }

  private issue({ path, connectorId, agentId }: IdentityFile): string {
    const token = randomBytes(32).toString('hex')
    const dir = dirname(path)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const temporary = mkdtempSync(join(dir, '.mesh-host-'))
    try {
      const file = join(temporary, 'identity.json')
      writeFileSync(file, `${JSON.stringify({ socket: this.socket, connectorId, agentId, token })}\n`, { flag: 'wx', mode: 0o600 })
      chmodSync(file, 0o600)
      renameSync(file, path)
    } finally {
      rmSync(temporary, { recursive: true, force: true })
    }
    return token
  }

  private install(file: IdentityFile, token: string): void {
    this.connectors.set(file.connectorId, { token, agents: [file.agentId] })
    // 每个签发过的令牌各占一个键：轮换后旧令牌仍留在脱敏表里，日志里不会因此露出旧值。
    this.secrets.set(`host:${file.connectorId}:${token.slice(0, 12)}`, token)
  }
}
