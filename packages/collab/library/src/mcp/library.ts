import { randomBytes } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { parseEnv } from 'node:util'
import { TOOLS } from '@agent-mesh/contracts/commands'
import { BUILTIN_MCP, MCP_NAME, type McpConfig } from '@agent-mesh/contracts/mcp-config'
import { now } from '@agent-mesh/kernel/crypto'
import { ensure, MeshError, object, reasonOf, str } from '@agent-mesh/kernel/errors'
import type { Store } from '@agent-mesh/store'
import type { CallQuery, McpCallLog, RelayTrace } from '../io/call-log.ts'
import { libraryOrigin, type PeerRpc, proxyPrimary, SWEEP_INTERVAL } from '../shared/primary.ts'
import { type KnownTargets, matchesTarget, resolveScope, validateTags } from '../shared/scope.ts'
import { SECRET_FILE, writePackageFile } from '../shared/secret-file.ts'
import { isValidSemver } from '../shared/semver.ts'
import { commitSnapshot, pointToSnapshot, readIndex, resolveVersion } from '../shared/snapshots.ts'
import { McpCredentials, oauthRejected } from './auth.ts'
import { McpDistribution } from './distribute.ts'
import type { McpOutbound } from './outbound.ts'
import {
  DEFINITION,
  defaultNodeDir,
  isRelayed,
  launchEntry,
  MANIFEST,
  MAX_PAYLOAD,
  parseDefinition,
  type RelayedDefinition,
  readPackageFile,
  validName,
} from './package.ts'
import { RELAY_MAX_BYTES, type RelayResult, relayUpstream } from './relay.ts'
import { filterTools, screenReplies, screenRequest, type ToolPolicy } from './tool-policy.ts'
import { probeRelayed, probeTools, type ToolsProbeResult } from './tools-probe.ts'

type Loose = Record<string, any>
export const MCP_RPC_READ = 'mesh.mcp.read'
export const MCP_RPC_RELAY = 'mesh.mcp.relay'
const RELAY_TIMEOUT = 120_000
const MAX_RELAY_MESSAGE = 1024 * 1024
/** 2026-07-28 起的错误码：请求头和正文对不上。 */
const HEADER_MISMATCH = -32020
const unavailable = async (): Promise<never> => {
  throw new MeshError(-32004, 'MCP outbound access is not configured')
}
const UNAVAILABLE: McpOutbound = { fetch: unavailable, readBody: unavailable, writePrivate: unavailable }
const RETRY_PROBE_MS = 60 * 60 * 1000
/** oauth MCP 每天重新探测一次：顺带走一次令牌续期，续期失败会把登录状态标成 refresh-failed。 */
const RENEW_CHECK_MS = 24 * 60 * 60 * 1000
const BUILTIN_TOOLS = TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }))
type CachedTools = ToolsProbeResult & { checkedAt: string }
type Relayed = Extract<RelayResult, { messages: unknown[] }>
type ProbeJob = { name: string; version: string }

/** 成功了能说明登录有效的请求。握手、ping 和通知不算，有的服务不验令牌也会答应。 */
const needsLogin = (message: unknown) => [message].flat().some((item) => object(item) && /^(?:tools|resources|prompts)\//.test(String(item.method)))

function fromSource(pathArg: unknown): { text: string; secret?: string } {
  const path = str(pathArg, 'sourcePath', 4096)
  ensure(isAbsolute(path) && existsSync(path), 'sourcePath must be an existing absolute MCP package path', -32004)
  const stat = lstatSync(path)
  ensure(stat.isDirectory() || (stat.isFile() && path.endsWith('/mcp.json')), 'sourcePath must be an MCP package directory or mcp.json', -32004)
  const dir = stat.isDirectory() ? path : join(path, '..')
  return {
    text: readPackageFile(dir, DEFINITION),
    ...(existsSync(join(dir, SECRET_FILE)) ? { secret: readPackageFile(dir, SECRET_FILE) } : {}),
  }
}

export class McpLibrary {
  readonly distribution: McpDistribution
  readonly credentials: McpCredentials
  #lastSweep = 0
  #probeJobs = new Map<string, ProbeJob>()
  #activeProbe?: { key: string; controller: AbortController }
  #probeRun?: Promise<void>
  #closed = false

  constructor(
    readonly c: Loose,
    readonly s: Store,
    readonly peer: PeerRpc,
    readonly meshBin: string,
    readonly targetConfig: (id: string) => McpConfig | undefined,
    readonly knownTargets?: KnownTargets,
    readonly productVersion = '',
    readonly builtinHostFile: (id: string) => string | undefined = () => undefined,
    readonly builtAt?: string,
    readonly outbound: McpOutbound = UNAVAILABLE,
    /** 认证转发条目用的宿主身份文件；与内置桥不同，直连 Mesh 的宿主（DSH）也需要。缺省同 builtinHostFile。 */
    readonly relayHostFile: (id: string) => string | undefined = builtinHostFile,
    readonly callLog?: McpCallLog,
  ) {
    this.distribution = new McpDistribution(this)
    this.credentials = new McpCredentials(c.stateDir ?? '', (name, op, data) => this.audit(name, op, data), outbound)
  }

  get root() {
    return join(this.c.stateDir, 'mcps')
  }
  get peerKey() {
    return this.c.topology?.primary ?? null
  }
  get isProxy() {
    return Boolean(this.peerKey)
  }
  refOf(name: string) {
    return `${this.c.nodeId}:mcp_${name}`
  }
  dirOf(name: string) {
    return join(this.root, validName(name))
  }
  audit(name: string, op: string, data: Loose) {
    this.s.audit('mcp_audit', this.refOf(name), op, data)
  }

  #proxy(op: string, args: Loose = {}, origin?: Loose) {
    return proxyPrimary(this, MCP_RPC_READ, this.c.mcp?.timeoutMs ?? 15000, MAX_PAYLOAD * 4, op, args, origin)
  }

  listLocal(): { items: Loose[] } {
    const items: Loose[] = []
    if (this.c.stateDir && existsSync(this.root)) {
      for (const name of readdirSync(this.root)) {
        if (!MCP_NAME.test(name) || name === BUILTIN_MCP) continue
        const index = readIndex(this.dirOf(name), MANIFEST)
        if (!index?.currentVersion) continue
        const { versions, currentVersion, ...summary } = index
        const snapshot = versions.find((v: Loose) => v.version === currentVersion)
        const cache = this.#cachedTools(name, currentVersion)
        let auth: Loose = {}
        let policy: ToolPolicy | undefined
        try {
          const { definition } = this.#readLocal(name, currentVersion, true)
          policy = definition.tools
          auth = this.#authFields(definition)
        } catch {}
        items.push({
          ...summary,
          ref: this.refOf(name),
          version: currentVersion,
          files: snapshot?.files,
          bytes: snapshot?.bytes,
          ...auth,
          ...(cache ? { toolCount: filterTools(policy, cache.tools ?? []).length } : {}),
        })
      }
    }
    items.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
    return { items }
  }

  async listShared(): Promise<{ items: Loose[] }> {
    return this.isProxy ? ((await this.#proxy('list')) as { items: Loose[] }) : this.listLocal()
  }

  async list() {
    const { items } = await this.listShared()
    const installations = this.installations()
    const builtin = this.builtin()
    return {
      items: [...items.filter((item) => item.name !== BUILTIN_MCP), ...(builtin ? [builtin] : [])].map((item) => ({
        ...item,
        distributions: installations.filter((r) => r.name === item.name).map((r) => r.distribution),
      })),
    }
  }

  builtin() {
    if (!this.c.mcp?.targets?.some((id: string) => this.builtinHostFile(id))) return undefined
    return {
      ref: this.refOf(BUILTIN_MCP),
      name: BUILTIN_MCP,
      version: this.productVersion,
      transport: 'stdio',
      builtin: true,
      toolCount: BUILTIN_TOOLS.length,
      description: '委派任务、跨机器执行与传文件、管理共享技能与 MCP 库。',
      ...(this.builtAt ? { updatedAt: this.builtAt } : {}),
      launch: { transport: 'stdio', command: process.execPath, args: [this.meshBin, 'mcp', '--host-file', '<Agent 身份文件>'] },
    }
  }

  #readBuiltin() {
    const builtin = this.builtin()
    if (!builtin) return undefined
    const { version, launch } = builtin
    const updatedAt = 'updatedAt' in builtin ? builtin.updatedAt : undefined
    return {
      ...builtin,
      ...launch,
      currentVersion: version,
      env: {},
      tools: BUILTIN_TOOLS,
      versions: [{ version, updatedAt }],
      hasSecret: false,
      secretKeys: [],
    }
  }

  #cachedTools(name: string, version: string) {
    return this.s.get('mcp-tools', `${name}@${version}`) as CachedTools | undefined
  }

  #enqueueProbe(name: string, version: string) {
    if (this.isProxy || this.#closed) return
    const key = `${name}@${version}`
    if (this.#activeProbe?.key === key && !this.#activeProbe.controller.signal.aborted) return
    this.#probeJobs.set(key, { name, version })
    this.#startProbes()
  }

  #startProbes() {
    if (this.#probeRun || !this.#probeJobs.size) return
    this.#probeRun = Promise.resolve()
      .then(() => this.#drainProbes())
      .finally(() => {
        this.#probeRun = undefined
        this.#startProbes()
      })
  }

  async #drainProbes() {
    for (const [key, { name, version }] of this.#probeJobs) {
      this.#probeJobs.delete(key)
      const controller = new AbortController()
      this.#activeProbe = { key, controller }
      try {
        const { definition, secret } = this.#readLocal(name, version, true)
        const result = isRelayed(definition)
          ? await this.#probeRelayed(definition as RelayedDefinition, secret ?? '', controller.signal)
          : await probeTools(definition, secret ?? '', { version: this.productVersion, signal: controller.signal })
        if (!controller.signal.aborted) this.s.put('mcp-tools', key, { ...result, checkedAt: now() })
      } catch (error) {
        if (!controller.signal.aborted) {
          this.s.put('mcp-tools', key, { error: reasonOf(error), checkedAt: now() })
        }
      } finally {
        this.#activeProbe = undefined
      }
    }
  }

  #probeRelayed(definition: RelayedDefinition, secret: string, signal: AbortSignal) {
    return probeRelayed(
      (message, session, protocolVersion) =>
        this.#upstream(definition, secret, message, signal, (headers) =>
          relayUpstream(this.outbound, {
            url: definition.url,
            headers,
            message,
            session,
            protocolVersion,
            timeoutMs: 30000,
            signal,
          }),
        ),
      { version: this.productVersion, signal },
    )
  }

  /**
   * 带认证头发一次上游请求。oauth：取头时续期失败或上游回 401，就再主动续期一次并重试。
   * 登录确实失效时告诉用户，同一次失效只通知一次，每天的检查发现的也通知；
   * 授权服务器一时连不上只报错。没有令牌文件（未登录或已注销）不重试也不通知。
   */
  async #upstream(
    definition: RelayedDefinition,
    secret: string,
    message: unknown,
    signal: AbortSignal | undefined,
    send: (headers: Record<string, string>) => Promise<RelayResult>,
    trace?: RelayTrace,
  ): Promise<Relayed> {
    const name = definition.name
    const unauthorized = (body: string) => {
      if (trace) trace.failure = 'unauthorized'
      return new MeshError(-32004, `HTTP 401${body ? `: ${body}` : ''}`)
    }
    if (definition.auth !== 'oauth') {
      const result = await send(await this.credentials.headers(definition, secret, false, signal))
      if (result.unauthorized) throw unauthorized(result.body)
      return result
    }
    // 取头失败即续期失败；未登录、已取消的请求直接抛出。上游请求本身的失败（网络、5xx）不在这里，原样抛出。
    const headers = async (force: boolean): Promise<{ headers?: Record<string, string>; error?: unknown }> => {
      try {
        return { headers: await this.credentials.headers(definition, secret, force, signal) }
      } catch (error) {
        if (signal?.aborted) throw error
        if (!this.credentials.hasLogin(name)) {
          if (trace) trace.failure = 'login-required'
          throw error
        }
        return { error }
      }
    }
    const accepted = async (result: Relayed) => {
      if (needsLogin(message)) await this.credentials.recovered(name)
      return result
    }
    const first = await headers(false)
    if (first.headers) {
      const result = await send(first.headers)
      if (!result.unauthorized) return accepted(result)
    }
    if (trace) trace.retried = true
    const second = await headers(true)
    if (second.error !== undefined) {
      const rejected = oauthRejected(second.error)
      if (trace) trace.failure = rejected ? 'unauthorized' : 'http-error'
      if (rejected) await this.#notifyRenewFailed(name)
      throw second.error
    }
    const result = await send(second.headers!)
    if (result.unauthorized) {
      const error = unauthorized(result.body)
      if (await this.credentials.markFailed(name, second.headers!.Authorization)) await this.#notifyRenewFailed(name)
      throw error
    }
    return accepted(result)
  }

  /** 主动续期也失败：告诉用户一次，结果（渠道名或失败）记审计，不记令牌和错误原文。没写成的退回标记，下次再通知。 */
  async #notifyRenewFailed(name: string) {
    if (!this.outbound.notifyUser || !(await this.credentials.claimUserNotice(name))) return
    try {
      const channel = await this.outbound.notifyUser({
        source: 'Agent Mesh',
        title: `MCP ${name} 登录已失效，需要重新登录`,
        text: `Agent Mesh 调用 MCP ${name} 时发现令牌失效，已自动续期一次，仍然失败。\n请在控制台 MCP「${name}」详情的「连接」页点「重新登录」，或在主节点运行 agent-mesh mcp-lib login ${name}。重新登录之前，这个 MCP 的调用都会失败。`,
        urgency: 'urgent',
      })
      this.audit(name, channel ? 'user-notified' : 'user-notify-unavailable', { name, ...(channel ? { channel } : {}) })
    } catch (error) {
      await this.credentials.releaseUserNotice(name)
      this.audit(name, 'user-notify-failed', { name, error: error instanceof Error ? error.message.slice(0, 200) : 'unknown' })
    }
  }

  #invalidateProbes(matches: (key: string) => boolean) {
    for (const key of this.#probeJobs.keys()) if (matches(key)) this.#probeJobs.delete(key)
    if (this.#activeProbe && matches(this.#activeProbe.key)) this.#activeProbe.controller.abort()
  }

  async close() {
    this.#closed = true
    this.#invalidateProbes(() => true)
    await this.#probeRun
    await this.credentials.settle()
  }

  #authFields(definition: Loose): Loose {
    const auth = definition.auth ?? 'none'
    const status = isRelayed(definition as never) ? this.credentials.status(definition as RelayedDefinition) : undefined
    const changed = status === undefined || status === 'login-required' ? [] : this.credentials.notice(definition as RelayedDefinition)
    return { auth, ...(status ? { authStatus: status } : {}), ...(changed.length ? { authChanged: changed } : {}) }
  }

  #definition(name: string, versionArg?: unknown) {
    const dir = this.dirOf(name)
    const index = readIndex(dir, MANIFEST)
    ensure(index, 'MCP not found', -32001)
    const version = versionArg === undefined ? index!.currentVersion : str(versionArg, 'version', 64)
    ensure(isValidSemver(version), 'Invalid SemVer version', -32602)
    const packagePath = join(dir, version)
    const file = join(packagePath, DEFINITION)
    ensure(existsSync(file), `MCP version ${version} not found`, -32001)
    const text = readPackageFile(packagePath, DEFINITION)
    const definition = parseDefinition(text, name)
    return { index: index!, version, packagePath, text, definition }
  }

  calls(query: CallQuery) {
    const log = ensure(this.callLog, 'MCP calls are hosted by the primary', -32004)
    const { definition } = this.#definition(validName(query.name))
    ensure(isRelayed(definition), 'MCP does not use authenticated relay', -32004)
    const known = this.knownTargets?.()
    const agents: string[] = []
    const local = this.c.nodeId
    for (const node of [local, ...Object.keys(this.c.peers ?? {})]) {
      const alias = node === local ? this.c.alias : this.c.peers[node].alias
      for (const agent of known?.get(node) ?? []) {
        if (matchesTarget(definition, node, alias, agent)) agents.push(`${node}/${agent}`)
      }
    }
    return { ...log!.query(query), agents: agents.sort() }
  }

  #readLocal(name: string, versionArg: unknown, includeSecret: boolean): Loose {
    const { index, version, packagePath, text, definition } = this.#definition(name, versionArg)
    const files = [{ path: DEFINITION, mediaType: 'application/json', bytes: Buffer.byteLength(text) }]
    const secret = join(packagePath, SECRET_FILE)
    const hasSecret = existsSync(secret)
    if (hasSecret) files.push({ path: SECRET_FILE, mediaType: 'text/plain', bytes: lstatSync(secret).size })
    const secretText = hasSecret ? readPackageFile(packagePath, SECRET_FILE) : ''
    if (includeSecret) return { definition, secret: hasSecret ? secretText : undefined }
    const cache = this.#cachedTools(name, version)
    const snapshot = index!.versions.find((entry: Loose) => entry.version === version)
    return {
      ref: this.refOf(name),
      ...definition,
      version,
      ...this.#authFields(definition),
      currentVersion: index!.currentVersion,
      versions: index!.versions,
      origin: snapshot?.origin ?? index!.origin,
      updatedAt: snapshot?.updatedAt ?? index!.updatedAt,
      packagePath,
      definition,
      mcpJson: text,
      files,
      tools: filterTools(definition.tools, cache?.tools ?? []),
      ...(definition.tools && cache?.tools ? { blockedTools: cache.tools.filter((t) => !filterTools(definition.tools, [t]).length).map((t) => t.name) } : {}),
      ...(cache ? { toolsCheckedAt: cache.checkedAt } : {}),
      ...(cache?.error !== undefined ? { toolsError: cache.error } : {}),
      hasSecret,
      secretKeys: Object.keys(parseEnv(secretText)),
      launch: launchEntry(definition, this.c.mcp?.nodeDir ?? defaultNodeDir(), this.meshBin),
    }
  }

  async read(ref: unknown, version?: unknown): Promise<Loose> {
    const value = str(ref, 'ref', 160)
    const name = validName(value.includes(':mcp_') ? value.split(':mcp_')[1] : value)
    if (!this.isProxy && value !== name) ensure(value === this.refOf(name), 'MCP ref is not hosted by this node', -32004)
    const result =
      name === BUILTIN_MCP && (value === name || value === this.refOf(name))
        ? this.#readBuiltin()
        : this.isProxy
          ? ((await this.#proxy('read', { ref: value, version })) as Loose)
          : this.#readLocal(name, version, false)
    ensure(result && (name !== BUILTIN_MCP || version === undefined || version === result.version), 'MCP not found', -32001)
    return {
      ...result,
      distributions: this.installations()
        .filter((r) => r.name === name)
        .map((r) => r.distribution),
    }
  }

  async distributionPackage(name: string, version: string): Promise<{ definition: ReturnType<typeof parseDefinition>; secret?: string }> {
    const { definition, secret } = this.isProxy ? ((await this.#proxy('package', { name, version })) as Loose) : this.#readLocal(name, version, true)
    // 认证类 http MCP 的 .env 只留在主库，不随节点副本下发。
    return isRelayed(definition) ? { definition } : { definition, secret }
  }

  async update(args: Loose, source?: Loose, wire = false) {
    const name = validName(args.name)
    ensure(name !== BUILTIN_MCP, 'agent_mesh is a reserved MCP name', -32602)
    if (args.delete === true) {
      ensure(args.text === undefined && args.sourcePath === undefined && args.secret === undefined, 'delete takes no package payload')
      if (this.isProxy) {
        const result = await this.#proxy('update', { name, delete: true }, source)
        await this.distributeAll()
        return result
      }
      ensure(readIndex(this.dirOf(name), MANIFEST), 'MCP not found', -32001)
      rmSync(this.dirOf(name), { recursive: true, force: true })
      const matches = (key: string) => key.startsWith(`${name}@`)
      this.#invalidateProbes(matches)
      for (const { key } of this.s.all('mcp-tools') as { key: string }[]) {
        if (matches(key)) this.s.del('mcp-tools', key)
      }
      this.audit(name, 'delete', { name })
      await this.distributeAll()
      return { removed: name, ref: this.refOf(name) }
    }

    ensure((args.text !== undefined) !== (args.sourcePath !== undefined), 'Provide exactly one of text or sourcePath')
    ensure(wire || args.secret === undefined, 'Use sourcePath for packages with a .env file')
    const payload =
      args.sourcePath !== undefined
        ? fromSource(args.sourcePath)
        : {
            text: str(args.text, 'text', MAX_PAYLOAD),
            ...(args.secret !== undefined ? { secret: args.secret === '' ? '' : str(args.secret, 'secret', MAX_PAYLOAD) } : {}),
          }
    if (this.isProxy) {
      const result = await this.#proxy('update', { ...args, sourcePath: undefined, ...payload }, source)
      return this.#withSkipped(result, name)
    }

    const dir = this.dirOf(name)
    const existing = readIndex(dir, MANIFEST)
    const definition = parseDefinition(payload.text, name)
    const version = resolveVersion(args.version, definition.version, existing?.currentVersion)
    const scope = resolveScope(args, definition, existing)
    if (this.knownTargets) validateTags(scope, existing, this.knownTargets(), 'MCP')
    const description = args.description !== undefined ? str(args.description, 'description', 512) : (definition.description ?? existing?.description)
    const fields = { 'agentMesh-meshId': scope.mesh, 'agentMesh-agentId': scope.agent }
    const text = JSON.stringify({ ...definition, description, version, ...fields }, null, 2)
    const temporary = `${dir}.tmp-${randomBytes(4).toString('hex')}`
    const origin = libraryOrigin(this.c, source)
    const hasSecret = payload.secret !== undefined
    const files = hasSecret ? 2 : 1
    const bytes = Buffer.byteLength(text) + (hasSecret ? Buffer.byteLength(payload.secret!) : 0)
    try {
      mkdirSync(temporary, { recursive: true, mode: 0o700 })
      writePackageFile(join(temporary, DEFINITION), text)
      if (hasSecret) writePackageFile(join(temporary, SECRET_FILE), payload.secret!)
      commitSnapshot(dir, temporary, MANIFEST, existing, {
        name,
        version,
        description,
        transport: definition.transport,
        auth: definition.auth,
        ...fields,
        files,
        bytes,
        origin,
        updatedAt: now(),
      })
    } finally {
      rmSync(temporary, { recursive: true, force: true })
    }
    const key = `${name}@${version}`
    this.#invalidateProbes((candidate) => candidate === key)
    this.s.del('mcp-tools', key)
    this.#enqueueProbe(name, version)
    this.audit(name, existing ? 'overwrite' : 'create', { files, bytes, origin })
    return this.#withSkipped({ ref: this.refOf(name), name, version }, name)
  }

  async rollback(args: Loose, source?: Loose) {
    const name = validName(args.name)
    ensure(name !== BUILTIN_MCP, 'agent_mesh is a reserved MCP name', -32602)
    const version = str(args.version, 'version', 64)
    ensure(isValidSemver(version), 'Invalid SemVer version', -32602)
    if (this.isProxy) return this.#withSkipped(await this.#proxy('rollback', args, source), name)
    const dir = this.dirOf(name)
    const index = readIndex(dir, MANIFEST)
    ensure(index, 'MCP not found', -32001)
    ensure(existsSync(join(dir, version, DEFINITION)), `MCP version ${version} not found`, -32001)
    const snapshot = index!.versions.find((v: Loose) => v.version === version)
    const previousVersion = pointToSnapshot(dir, MANIFEST, index!, version, snapshot)
    this.#enqueueProbe(name, version)
    this.audit(name, 'rollback', { name, fromVersion: previousVersion, version, origin: libraryOrigin(this.c, source) })
    return this.#withSkipped({ ref: this.refOf(name), name, version, previousVersion }, name)
  }

  async #withSkipped(result: unknown, name: string) {
    const distribution = await this.distributeAll()
    const skipped = distribution.skipped.filter((r) => r.name === name && r.status === 'skipped-unmanaged').map(({ target, path }) => ({ target, path }))
    const previous = (result as Loose)?.skipped ?? []
    return skipped.length ? { ...(result as Loose), skipped: [...previous, ...skipped] } : result
  }

  #relayedLocal(name: string): { definition: RelayedDefinition; secret: string } {
    ensure(!this.isProxy, 'MCP credentials are held by the primary node', -32004)
    const { definition, secret } = this.#readLocal(validName(name), undefined, true)
    ensure(isRelayed(definition), 'MCP does not use authenticated relay', -32004)
    return { definition: definition as RelayedDefinition, secret: secret ?? '' }
  }

  #relayArgs(args: Loose, sizes?: WeakMap<object, number>) {
    const name = validName(args?.name)
    ensure(args.message !== undefined, 'Invalid MCP relay message', -32602)
    const size = sizes && this.callLog ? this.callLog.measure(args.message, sizes) : Buffer.byteLength(JSON.stringify(args.message))
    ensure(size <= MAX_RELAY_MESSAGE, 'Invalid MCP relay message', -32602)
    const session = args.session === undefined ? undefined : str(args.session, 'session', 1024)
    const protocolVersion = args.protocolVersion === undefined ? undefined : str(args.protocolVersion, 'protocolVersion', 64)
    ensure(session === undefined || /^[\x21-\x7e]+$/.test(session), 'Invalid MCP session id', -32602)
    ensure(protocolVersion === undefined || /^[\x21-\x7e]+$/.test(protocolVersion), 'Invalid MCP protocol version', -32602)
    return { name, message: args.message, session, protocolVersion }
  }

  /** 主节点执行转发：调用方 Agent 必须命中范围标签；oauth 续期失败或遇 401 时主动续期一次再重试，仍失败才通知用户。 */
  async #relayPrimary(args: Loose, caller: { nodeId: string; alias?: string; agent: string }, via: 'local' | 'peer', signal?: AbortSignal) {
    const started = Date.now()
    const sizes = new WeakMap<object, number>()
    const { name, message, session, protocolVersion } = this.#relayArgs(args, sizes)
    const { definition, secret } = this.#relayedLocal(name)
    const version = definition.version ?? this.#currentVersion(name)
    const trace: RelayTrace = {}
    let denied: unknown[] = []
    let replies: unknown[] = []
    try {
      if (!matchesTarget(definition, caller.nodeId, caller.alias, caller.agent)) {
        trace.failure = 'not-available'
        throw new MeshError(-32004, 'MCP is not available to this Agent')
      }
      if (object(message) && message.method === 'subscriptions/listen' && message.id !== undefined) {
        replies = [{ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Relayed MCPs do not support long-lived subscriptions' } }]
        return { messages: replies }
      }
      const screened = screenRequest(definition.tools, message)
      denied = screened.denied
      if (screened.forward === undefined) return { messages: denied }
      const timeoutMs = this.c.mcp?.relayTimeoutMs ?? RELAY_TIMEOUT
      const result = await this.#upstream(
        definition,
        secret,
        screened.forward,
        signal,
        (headers) =>
          relayUpstream(this.outbound, {
            url: definition.url,
            headers,
            message: screened.forward,
            session,
            protocolVersion,
            toolSchema: (tool) => this.#cachedTools(name, version)?.tools?.find((item) => item.name === tool)?.inputSchema,
            timeoutMs,
            signal,
            trace,
          }),
        trace,
      )
      replies = screenReplies(definition.tools, screened.listIds, result.messages)
      // 请求头和正文对不上，多半是工具的参数定义变了：重取清单，下一次调用就对了。
      if (replies.some((reply) => object(reply) && object(reply.error) && reply.error.code === HEADER_MISMATCH)) this.#enqueueProbe(name, version)
      return { messages: [...replies, ...denied], ...(result.session ? { session: result.session } : {}) }
    } catch (error) {
      if (signal?.aborted) trace.failure = 'canceled'
      else if (error instanceof DOMException && error.name === 'TimeoutError') trace.failure = 'timeout'
      trace.failure ??= 'internal'
      if (error instanceof MeshError) trace.errorCode = error.code
      throw error
    } finally {
      this.callLog?.record(
        {
          at: new Date(started).toISOString(),
          durationMs: Math.max(0, Date.now() - started),
          mcp: { name, version },
          via,
          caller: { node: caller.nodeId, alias: caller.alias, agent: caller.agent },
        },
        message,
        denied,
        replies,
        trace,
        sizes,
      )
    }
  }

  /** 宿主命令 mcp.relay：主节点直接转发，从节点经 /mesh 交给主节点。 */
  async relay(args: Loose, agent: unknown, signal?: AbortSignal) {
    ensure(typeof agent === 'string' && agent, 'mcp.relay requires a host identity', -32004)
    const nodeId = this.c.nodeId
    if (!this.isProxy) return this.#relayPrimary(args, { nodeId, alias: this.c.alias, agent: agent as string }, 'local', signal)
    const parsed = this.#relayArgs(args)
    const key = this.peerKey
    ensure(this.c.peers?.[key], `Peer ${key} is not configured`, -32004)
    const timeoutMs = (this.c.mcp?.relayTimeoutMs ?? RELAY_TIMEOUT) + 10_000
    const deadline = AbortSignal.timeout(timeoutMs)
    return this.peer.rpc(key, MCP_RPC_RELAY, { ...parsed, agent }, signal ? AbortSignal.any([signal, deadline]) : deadline, RELAY_MAX_BYTES * 2, timeoutMs)
  }

  /** 节点方法 mesh.mcp.relay：来源节点由 /mesh 的配对令牌认定，主节点按「来源节点/agent」复核范围标签。 */
  relayFromPeer(owner: string, p: Loose, signal?: AbortSignal) {
    ensure(!this.isProxy, 'Shared MCP library is hosted by the primary', -32004)
    const agent = str(p?.agent, 'agent', 64)
    ensure(/^[a-z][a-z0-9_-]{0,62}$/.test(agent), 'Invalid agent', -32602)
    return this.#relayPrimary(p, { nodeId: owner, alias: this.c.peers?.[owner]?.alias, agent }, 'peer', signal)
  }

  async login(args: Loose, operator: unknown, signal?: AbortSignal) {
    // 从节点（例如 mac 上的控制台）只转发开始登录和回填两步给主节点，令牌只落在主节点。
    if (this.isProxy) {
      ensure(args?.accept === undefined, 'Confirming a changed definition (--accept) runs on the primary node', -32004)
      const complete = args?.complete === undefined ? {} : { complete: str(args.complete, 'complete', 8192) }
      return this.#proxy('login', { name: validName(args?.name), ...complete }, operator as Loose)
    }
    const { definition, secret } = this.#relayedLocal(args?.name)
    ensure(definition.auth === 'oauth', 'Only auth oauth MCPs need login', -32004)
    if (args.accept === true) {
      ensure(args.complete === undefined, 'Use either --accept or --complete', -32602)
      return { name: definition.name, ...(await this.credentials.accept(definition, operator)) }
    }
    if (args.complete !== undefined) {
      const result = await this.credentials.complete(definition, str(args.complete, 'complete', 8192), operator, signal)
      this.#enqueueProbe(definition.name, definition.version ?? this.#currentVersion(definition.name))
      return { name: definition.name, ...result }
    }
    return { name: definition.name, ...(await this.credentials.begin(definition, secret, signal)) }
  }

  async logout(args: Loose, operator: unknown, signal?: AbortSignal) {
    const { definition } = this.#relayedLocal(args?.name)
    return { name: definition.name, ...(await this.credentials.logout(definition, operator, signal)) }
  }

  #currentVersion(name: string): string {
    return readIndex(this.dirOf(name), MANIFEST)?.currentVersion
  }

  installations() {
    return this.distribution.installations()
  }
  distributeAll() {
    return this.distribution.sync()
  }
  reinstall(name: unknown, target?: unknown) {
    return this.distribution.reinstall(validName(name), target)
  }

  serve(p: Loose) {
    ensure(!this.isProxy, 'Shared MCP library is hosted by the primary', -32004)
    switch (p.op) {
      case 'list':
        return this.listShared()
      case 'read':
        return this.read(p.args?.ref ?? p.args?.name, p.args?.version)
      case 'package':
        return this.distributionPackage(validName(p.args?.name), p.args?.version)
      case 'update':
        ensure(p.args?.sourcePath === undefined, 'Peer writes must include inline package contents')
        return this.update(p.args, p.origin, true)
      case 'rollback':
        return this.rollback(p.args, p.origin)
      case 'login':
        ensure(p.args?.accept === undefined, 'Peer logins only begin or complete', -32602)
        return this.login({ name: p.args?.name, ...(p.args?.complete === undefined ? {} : { complete: p.args.complete }) }, p.origin)
      default:
        throw new MeshError(-32601, `Unknown MCP op: ${p.op}`)
    }
  }

  async tick() {
    if (Date.now() - this.#lastSweep < SWEEP_INTERVAL) return
    this.#lastSweep = Date.now()
    if (!this.isProxy) {
      for (const { name, version, auth, authStatus } of this.listLocal().items) {
        const cache = this.#cachedTools(name, version)
        const age = cache ? Date.now() - Date.parse(cache.checkedAt) : Infinity
        const renew = auth === 'oauth' && authStatus === 'connected' && age >= RENEW_CHECK_MS
        if (!cache || renew || (cache.error !== undefined && age >= RETRY_PROBE_MS)) {
          this.#enqueueProbe(name, version)
        }
      }
    }
    try {
      await this.distributeAll()
    } catch {}
  }
}
