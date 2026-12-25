import { type Dirent, lstatSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { ConfigSection, MeshConfig, PluginResolver } from './config/index.ts'
import { sectionSecrets } from './config/sections.ts'
import { CREDENTIAL_REGISTRY, type CredentialId } from './credential-registry.ts'
import { envFileFor, readEnvFile } from './env-file.ts'
import { hostIdentityFiles } from './host-identities.ts'
import { ENVFILE_REF, type Env, isSecretRef, resolveSecretRef } from './secrets.ts'

type FileStatus = 'ok' | 'missing' | 'too-open'
type Status = FileStatus | 'not-configured'
type Location = { location: string; status: Status }
type Sources = Partial<Record<CredentialId, Location[]>>

/** 凭据文件应当是只有本人可读的普通文件；follow 允许符号链接，owner 要求属主是当前用户。 */
function fileStatus(path: string, options: { follow?: boolean; owner?: boolean } = {}): FileStatus {
  try {
    const stat = (options.follow ? statSync : lstatSync)(path, { throwIfNoEntry: false })
    if (!stat) return 'missing'
    return !stat.isFile() || (stat.mode & 0o077) !== 0 || (options.owner && process.getuid && stat.uid !== process.getuid()) ? 'too-open' : 'ok'
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EACCES') return 'too-open'
    throw error
  }
}

function entries(path: string, keep: (entry: Dirent) => boolean): string[] {
  try {
    return readdirSync(path, { withFileTypes: true })
      .filter(keep)
      .map((entry) => join(path, entry.name))
      .sort()
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) return []
    throw error
  }
}
const directories = (path: string): string[] => entries(path, (entry) => entry.isDirectory())

function packageSecrets(library: string, targets: string[], depth: number): string[] {
  const dirs = [...directories(library).flatMap(directories), ...targets.flatMap(directories)]
  const walk = (dir: string, remaining: number): string[] => {
    const env = join(dir, '.env')
    const files = fileStatus(env) === 'missing' ? [] : [env]
    return remaining > 0 ? files.concat(directories(dir).flatMap((child) => walk(child, remaining - 1))) : files
  }
  return [...new Set(dirs.flatMap((dir) => walk(dir, depth)))]
}

export function credentialStatus(
  c: MeshConfig,
  {
    configPath,
    env,
    plugins,
    sections = [],
    fileEnv,
  }: { configPath?: string; env: Env; plugins: PluginResolver; sections?: readonly ConfigSection[]; fileEnv?: ReadonlyMap<string, string> },
) {
  const sources: Sources = {}
  /** 同一处密钥可以被几段配置引用，只列一次。 */
  const add = (id: CredentialId, location: string, status: Status) => {
    const found = (sources[id] ??= [])
    if (!found.some((row) => row.location === location)) found.push({ location, status })
  }
  const file = (id: CredentialId, path: string, options?: Parameters<typeof fileStatus>[1]) => add(id, path, fileStatus(path, options))
  const envPath = configPath ? envFileFor(configPath) : 'mesh.env'
  const envStatus = configPath ? fileStatus(envPath, { owner: true }) : 'not-configured'
  const values = fileEnv ?? (envStatus === 'ok' ? readEnvFile(envPath).values : new Map<string, string>())
  const envKey = (id: CredentialId, key: string) => add(id, `${envPath}#${key}`, envStatus === 'ok' ? (values.get(key) ? 'ok' : 'missing') : envStatus)

  file('operator', join(c.stateDir, 'operator.json'))
  add('mesh-env', envPath, envStatus)
  for (const { path } of hostIdentityFiles(c, configPath).values()) file('agent-identity', path)
  for (const peer of Object.values(c.peers)) for (const key of [peer.secretEnv, peer.inboundSecretEnv]) if (typeof key === 'string') envKey('peer-token', key)
  for (const { value } of sectionSecrets(c, sections)) {
    if (!isSecretRef(value)) continue
    const [, path, key] = ENVFILE_REF.exec(value as string) ?? []
    if (!path) envKey('config-secret', (value as string).slice('env:'.length))
    else {
      const status = fileStatus(path, { follow: true })
      add('config-secret', `${path}#${key}`, status === 'ok' && !resolveSecretRef(value) ? 'missing' : status)
    }
  }
  const tls = c.tls as { keyFile?: string } | undefined
  if (typeof tls?.keyFile === 'string') file('tls-key', tls.keyFile, { follow: true })
  const shell = c.shell as { enabled?: boolean; caKeyFile?: string } | undefined
  const defaultCa = join(c.stateDir, 'shell', 'ca')
  if (shell?.caKeyFile || shell?.enabled || fileStatus(defaultCa) !== 'missing') file('shell-ca', shell?.caKeyFile ?? defaultCa, { follow: true })
  const muxRoot = join(c.stateDir, 'shell', 'mux')
  for (const dir of directories(muxRoot)) {
    for (const [id, name] of [
      ['shell-key', 'id'],
      ['shell-cert', 'id-cert.pub'],
    ] as const) {
      const path = join(dir, name)
      const status = fileStatus(path)
      if (status !== 'missing') add(id, path, status)
    }
  }
  const skills = c.skills as { nodeDir?: string; targets?: Record<string, string> } | undefined
  const homeConfig = join(homedir(), '.config/agent-mesh')
  for (const path of packageSecrets(join(c.stateDir, 'skills'), [skills?.nodeDir ?? join(homeConfig, 'skills'), ...Object.values(skills?.targets ?? {})], 8))
    file('skill-env', path)
  for (const path of packageSecrets(join(c.stateDir, 'mcps'), [(c.mcp as { nodeDir?: string } | undefined)?.nodeDir ?? join(homeConfig, 'mcp')], 0))
    file('mcp-env', path)
  for (const path of entries(join(c.stateDir, 'credentials', 'mcp'), (entry) => entry.name.endsWith('.json'))) file('mcp-auth', path)

  const items = CREDENTIAL_REGISTRY.flatMap((entry) => {
    const locations: Location[] = sources[entry.id] ?? [{ location: entry.location, status: 'not-configured' }]
    return locations.map(({ location, status }) => ({ ...entry, location, status }))
  })
  const hosts = Object.values(c.agents).flatMap((agent) =>
    (plugins(agent.plugin)?.credentials?.(agent, env) ?? []).map(({ locate, observe: _observe, ...entry }) => ({ ...entry, ...locate(c.stateDir) })),
  )
  return { items: [...items, ...new Map(hosts.map((item) => [`${item.id} ${item.location}`, item])).values()] }
}
