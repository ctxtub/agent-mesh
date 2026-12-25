import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { atomicWrite } from '@agent-mesh/infra/atomic-file'
import { now } from '@agent-mesh/kernel/crypto'
import { ensure, MeshError, object, str } from '@agent-mesh/kernel/errors'
import type { Store } from '@agent-mesh/store'
import { libraryOrigin, type PeerRpc, proxyPrimary, SWEEP_INTERVAL } from '../shared/primary.ts'
import { type KnownTargets, matchesTarget, resolveScope, validateTags } from '../shared/scope.ts'
import { hasLiteralToken } from '../shared/secret-file.ts'
import { bumpPatch, isValidSemver } from '../shared/semver.ts'
import { commitSnapshot, pointToSnapshot, readIndex, resolveVersion } from '../shared/snapshots.ts'
import { SettingsDistribution } from './distribute.ts'
import { hasMarker } from './section.ts'

type Loose = Record<string, any>
type Installation = ReturnType<SettingsDistribution['installations']>[number]
export type SettingsDetail = {
  name: 'global'
  ref: string
  text: string
  version: string
  currentVersion: string
  'agentMesh-meshId': string[]
  'agentMesh-agentId': string[]
  versions: Loose[]
  origin: Loose
  updatedAt: string
}
type CurrentSettings = Pick<SettingsDetail, 'text' | 'version' | 'agentMesh-meshId' | 'agentMesh-agentId'>

const NAME = 'global'
const MANIFEST = 'manifest.json'
const BODY = 'SETTINGS.md'
const AUDIT = 'settings_audit'
const MAX_TEXT_BYTES = 64 * 1024
export const SETTINGS_RPC_READ = 'mesh.settings.read'

function versionArg(value: unknown) {
  const version = str(value, 'version', 64).trim()
  ensure(isValidSemver(version), 'Invalid SemVer version')
  return version
}

export function settingsInstallations(current: CurrentSettings | undefined, rows: Installation[]) {
  return rows.flatMap(({ configured, agent, ...row }) => {
    const eligible = current && configured && matchesTarget(current, row.targetNodeId, row.targetAgentId.split('/')[0], agent)
    if (!eligible && !row.version && !row.drifted) return []
    const status = row.drifted ? 'drifted' : eligible && current.version === row.version ? 'synced' : 'pending'
    return [{ ...row, agent, eligible: Boolean(eligible), status }]
  })
}

export function mergeSettingsObservation(shared: unknown, local: unknown) {
  const { current } = ensure(object(shared) ? shared : undefined, 'Invalid settings observation')!
  const installations = ensure(Array.isArray(local) ? (local as Installation[]) : undefined, 'Invalid settings installations')!
  return { current, installations: settingsInstallations(current as CurrentSettings | undefined, installations) }
}

export class SettingsLibrary {
  readonly distribution = new SettingsDistribution(this)
  #lastSweep = 0
  constructor(
    readonly c: Loose,
    readonly s: Store,
    readonly peer: PeerRpc,
    readonly targetPath: (agent: string) => string | undefined,
    readonly knownTargets: KnownTargets,
    readonly writeFile: typeof atomicWrite,
  ) {}

  get nodeId(): string {
    return this.c.nodeId
  }
  get ref() {
    return `${this.nodeId}:settings_${NAME}`
  }
  get peerKey(): string {
    return this.c.topology?.primary
  }
  get dir() {
    return join(this.c.stateDir, 'settings', NAME)
  }

  #proxy(op: string, args: Loose, origin?: Loose) {
    return proxyPrimary(this, SETTINGS_RPC_READ, 15000, 2 * 1024 * 1024, op, args, origin)
  }

  #index() {
    if (!this.c.stateDir) return null
    const index = readIndex(this.dir, MANIFEST)
    if (!index) ensure(!existsSync(join(this.dir, MANIFEST)), 'Settings index is unreadable', -32004)
    return index
  }

  #readLocal(requested?: string): SettingsDetail | undefined {
    const index = this.#index()
    if (!index) return undefined
    const currentVersion = index.currentVersion
    const version = requested ?? currentVersion
    const snapshot = index.versions.find((row: Loose) => row.version === version)
    ensure(snapshot, `Settings version ${version} not found`, -32001)
    return {
      name: NAME,
      ref: this.ref,
      version,
      currentVersion,
      versions: index.versions,
      'agentMesh-meshId': snapshot['agentMesh-meshId'],
      'agentMesh-agentId': snapshot['agentMesh-agentId'],
      origin: snapshot.origin,
      updatedAt: snapshot.updatedAt,
      text: readFileSync(join(this.dir, version, BODY), 'utf8'),
    }
  }

  async readShared(requested?: unknown): Promise<SettingsDetail | undefined> {
    const version = requested === undefined ? undefined : versionArg(requested)
    const entry = this.peerKey ? ((await this.#proxy('read', { version })) as { current?: SettingsDetail }).current : this.#readLocal(version)
    if (version !== undefined) ensure(entry, `Settings version ${version} not found`, -32001)
    return entry
  }

  async observe() {
    const entry = await this.readShared()
    const current: CurrentSettings | undefined = entry && {
      text: entry.text,
      version: entry.version,
      'agentMesh-meshId': entry['agentMesh-meshId'],
      'agentMesh-agentId': entry['agentMesh-agentId'],
    }
    return mergeSettingsObservation({ current }, this.distribution.installations())
  }

  async update(args: Loose, source?: Loose) {
    ensure(object(args), 'Invalid settings update')
    ensure(args.delete === undefined || typeof args.delete === 'boolean', 'delete must be a boolean')
    const deleting = args.delete === true
    for (const key of ['meshIds', 'agentIds']) {
      const tags = args[key]
      ensure(tags === undefined || (Array.isArray(tags) && tags.every((tag) => typeof tag === 'string')), `${key} must be an array of strings`)
    }
    const version = args.version === undefined ? undefined : versionArg(args.version)
    let text: string | undefined
    if (deleting) {
      ensure(
        ['text', 'version', 'meshIds', 'agentIds'].every((key) => args[key] === undefined),
        'delete takes no settings payload',
      )
    } else {
      text = str(args.text, 'text', MAX_TEXT_BYTES)
      ensure(text.trim() && Buffer.byteLength(text) <= MAX_TEXT_BYTES, 'Settings must contain Markdown within 64 KiB')
      ensure(!hasMarker(text), 'Settings must not contain Mesh marker lines')
      ensure(
        !hasLiteralToken(text, '') &&
          !/^\s*(?:[-*]\s+)?(?:\w*[._-])?(?:token|secret|password|api[_-]?key|authorization)\s*[:=]\s*["\x27]?[\w.-]{8,}/im.test(text),
        'Settings must not contain literal credentials',
      )
    }
    if (this.peerKey)
      return this.#withSync(await this.#proxy('update', { text, version, meshIds: args.meshIds, agentIds: args.agentIds, delete: deleting }, source))

    const existing = this.#index()
    if (deleting) {
      ensure(existing, 'Settings not found', -32001)
      rmSync(this.dir, { recursive: true, force: true })
      this.s.audit(AUDIT, this.ref, 'delete', { name: NAME, origin: libraryOrigin(this.c, source) })
      return this.#withSync({ name: NAME, ref: this.ref, removed: true })
    }

    let next = resolveVersion(version, undefined, existing?.currentVersion)
    const used = new Set(existing?.versions.map((entry: Loose) => entry.version))
    if (version !== undefined) ensure(!used.has(next), 'Settings version already exists')
    while (used.has(next)) next = bumpPatch(next)
    const scope = resolveScope(args, {}, existing)
    validateTags(scope, existing, this.knownTargets(), 'settings')
    const root = join(this.c.stateDir, 'settings')
    mkdirSync(root, { recursive: true, mode: 0o700 })
    const temporary = mkdtempSync(join(root, '.global-'))
    const snapshot = {
      name: NAME,
      version: next,
      'agentMesh-meshId': scope.mesh,
      'agentMesh-agentId': scope.agent,
      bytes: Buffer.byteLength(text!),
      files: 1,
      origin: libraryOrigin(this.c, source),
      updatedAt: now(),
    }
    try {
      writeFileSync(join(temporary, BODY), text!, { mode: 0o600 })
      commitSnapshot(this.dir, temporary, MANIFEST, existing, snapshot)
    } finally {
      rmSync(temporary, { recursive: true, force: true })
    }
    this.s.audit(AUDIT, this.ref, existing ? 'overwrite' : 'create', snapshot)
    return this.#withSync({ name: NAME, ref: this.ref, version: next })
  }

  async rollback(value: unknown, origin?: Loose) {
    const version = versionArg(value)
    if (this.peerKey) return this.#withSync(await this.#proxy('rollback', { version }, origin))
    const index = this.#index()
    const snapshot = index?.versions.find((row: Loose) => row.version === version)
    ensure(snapshot && existsSync(join(this.dir, version, BODY)), `Settings version ${version} not found`, -32001)
    const previousVersion = pointToSnapshot(this.dir, MANIFEST, index!, version, snapshot)
    this.s.audit(AUDIT, this.ref, 'rollback', { name: NAME, version, fromVersion: previousVersion, origin: libraryOrigin(this.c, origin) })
    return this.#withSync({ name: NAME, ref: this.ref, version, previousVersion })
  }

  async #withSync(result: unknown) {
    const local = await this.distribution.sync()
    const prior = (result as Loose).skipped ?? []
    return local.skipped.length ? { ...(result as Loose), skipped: [...prior, ...local.skipped] } : result
  }

  async serve(params: Loose) {
    ensure(!this.peerKey, 'Shared settings are hosted by the primary', -32004)
    switch (params.op) {
      case 'read':
        return { current: await this.readShared(params.args?.version) }
      case 'update':
        return this.update(params.args, params.origin)
      case 'rollback':
        return this.rollback(params.args?.version, params.origin)
      default:
        throw new MeshError(-32601, `Unknown settings op: ${params.op}`)
    }
  }

  async tick() {
    if (Date.now() - this.#lastSweep < SWEEP_INTERVAL) return
    this.#lastSweep = Date.now()
    await this.distribution.sync().catch(() => {})
  }
}
