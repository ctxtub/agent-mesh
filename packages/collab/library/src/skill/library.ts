/** 共享技能库：主节点保存全部版本，从节点转发读写；每个节点把命中范围的技能装进本机宿主。 */
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { ensure, str } from '@agent-mesh/kernel/errors'
import type { Store } from '@agent-mesh/store'
import type { FingerprintCache } from '../shared/fingerprint.ts'
import { libraryOrigin, type PeerRpc } from '../shared/primary.ts'
import { isValidSemver } from '../shared/semver.ts'
import { NAME, SWEEP_INTERVAL, safeRel } from './constants.ts'
import * as dist from './distribute.ts'
import { isTextMedia } from './media.ts'
import * as remote from './remote.ts'
import { type KnownTargets, validateScopeTags } from './scope.ts'
import { repairSecretFiles } from './secret-file.ts'
import * as store from './store.ts'

type Loose = Record<string, any>

/** 控制台单文件预览上限。 */
const FILE_PREVIEW_MAX = 256 * 1024

/** 内容像文本（前 8 KiB 无 NUL 且为合法 UTF-8）时返回解码结果，否则 undefined。 */
function decodeText(buf: Buffer): string | undefined {
  if (buf.subarray(0, 8192).includes(0)) return undefined
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf)
  } catch {
    return undefined
  }
}

export class SkillLibrary {
  c: Loose
  s: Store
  peer: PeerRpc
  lastSweep: number
  /** 库里和各安装目录的指纹，巡检和列表共用。 */
  readonly fingerprints: FingerprintCache = new Map()
  /** 写入校验端口：节点 alias/nodeId → 该节点宿主 agent 集合（null=未知）；不传则不校验。 */
  knownTargets?: KnownTargets
  constructor(c: Loose, store: Store, peer: PeerRpc, { knownTargets }: { knownTargets?: KnownTargets } = {}) {
    this.c = c
    this.s = store
    this.peer = peer
    this.lastSweep = 0
    this.knownTargets = knownTargets
  }

  get root() {
    return join(this.c.stateDir, 'skills')
  }
  get peerKey() {
    return this.c.topology?.primary ?? null
  }
  get isProxy() {
    return Boolean(this.peerKey)
  }

  refOf(name: string) {
    return `${this.c.nodeId}:skl_${name}`
  }
  dirOf(name: string) {
    ensure(NAME.test(name), 'Invalid skill name; use a lowercase slug and put semantics in description', -32602)
    return join(this.root, name)
  }

  manifestOf(name: string) {
    return store.manifestOf(this, name)
  }

  async _proxy(op: string, args: Loose = {}, origin?: Loose) {
    return remote.proxy(this, op, args, origin)
  }

  /** 库里的技能，不带安装情况。 */
  listContent() {
    return store.listContent(this)
  }
  listLocal() {
    return { items: this.listContent().items.map((item) => ({ ...item, distributions: this.distributionsFor(item.name) })) }
  }

  async listShared() {
    return this.isProxy ? ((await this._proxy('list')) as { items: Loose[] }) : this.listLocal()
  }

  /** 巡检清单，由主节点给出。 */
  async index() {
    return this.isProxy ? ((await this._proxy('index')) as { items: Loose[] }) : store.indexLocal(this)
  }

  async list() {
    if (this.isProxy) {
      const res = await this.listShared()
      if (Array.isArray(res?.items)) {
        return {
          ...res,
          items: res.items.map((it: Loose) => ({
            ...it,
            distributions: [...(it.distributions ?? []), ...this.distributionsFor(it.name)],
          })),
        }
      }
      return res
    }
    return this.listLocal()
  }

  async read(ref: unknown, version?: string) {
    const value = str(ref, 'ref', 160)
    if (this.isProxy) {
      const res = (await this._proxy('read', { ref: value, version })) as Loose
      return { ...res, distributions: [...(res.distributions ?? []), ...this.distributionsFor(res.name)] }
    }
    const name = value.includes(':skl_') ? value.split(':skl_')[1] : value
    ensure(value === name || value === this.refOf(name), 'Skill ref is not hosted by this node', -32004)
    return this.readLocal(name, version)
  }

  /**
   * 控制台读取单个文本文件（观察段 skills 的 `file` 参数）：路径经 safeRel 规范且必须在该版本的文件清单内；
   * 只返回文本类型且不超过 256 KiB。按内容判定是否文本（脚本常被记为 octet-stream）；本地库从 packagePath 读，代理库取读取结果里内联的 content/data。
   */
  async readFileText(ref: unknown, file: unknown, version?: string) {
    const res: Loose = await this.read(ref, version)
    const path = safeRel(str(file, 'file', 1024))
    ensure(!/^\.env/.test(path.slice(path.lastIndexOf('/') + 1)), 'This file may contain secrets (.env*); the console does not provide a preview', -32602)
    const entry = ((res?.files ?? []) as Loose[]).find((f) => f.path === path)
    ensure(entry, `File is not in the skill package: ${path}`, -32602)
    ensure(entry!.bytes <= FILE_PREVIEW_MAX, `File exceeds the ${FILE_PREVIEW_MAX / 1024} KiB preview limit`, -32602)
    // 按内容判定文本：库的 mimeFor 把 .py/.sh 等脚本记为 octet-stream，控制台预览要能看脚本。
    const raw: Buffer | undefined =
      typeof entry!.content === 'string'
        ? Buffer.from(entry!.content, 'utf8')
        : typeof entry!.data === 'string'
          ? Buffer.from(entry!.data, 'base64')
          : res.packagePath && !this.isProxy
            ? readFileSync(join(res.packagePath, path))
            : undefined
    ensure(raw !== undefined, 'File content is unavailable', -32004)
    const text = isTextMedia(entry!.mediaType) ? raw!.toString('utf8') : decodeText(raw!)
    ensure(text !== undefined, `Not a text file (${entry!.mediaType}); preview is unavailable`, -32602)
    return { name: res.name, version: res.version, path, mediaType: entry!.mediaType, bytes: entry!.bytes, text }
  }

  readLocal(name: string, version?: string) {
    return store.readLocal(this, name, version)
  }

  async update(args: Loose, source?: Loose) {
    if (args.delete === true) {
      ensure(args.text === undefined && args.sourcePath === undefined, 'delete takes no text or sourcePath')
      return await this.remove(args.name)
    }
    const name = str(args.name, 'name', 64)
    ensure(NAME.test(name), 'Invalid skill name; use a lowercase slug and put semantics in description', -32602)
    if (args.description !== undefined) str(args.description, 'description', 512)

    if (this.isProxy) {
      let proxyArgs = { ...args }
      if (args.sourcePath !== undefined) {
        const files = store.readSourceFiles(args.sourcePath)
        proxyArgs = { ...args, sourcePath: undefined, files }
      }
      const res = await this._proxy('update', proxyArgs, source)
      return this.withSkipped(res, name, await this.distributeAll())
    }

    const provided = ['text', 'sourcePath', 'files'].filter((key) => args[key] !== undefined)
    ensure(provided.length === 1, 'Provide exactly one of text, sourcePath or files')

    if (this.knownTargets) validateScopeTags(args, this.manifestOf(name), this.knownTargets())
    const origin = libraryOrigin(this.c, source)
    const { resolvedVersion, summary, existing } = store.commitUpdate(this, name, args, origin)

    this.s.audit('skill_audit', this.refOf(name), existing ? 'overwrite' : 'create', { files: summary.files, bytes: summary.bytes, origin })
    const distribution = await this.distributeAll()
    return this.withSkipped({ ref: this.refOf(name), name, version: resolvedVersion }, name, distribution)
  }

  /**
   * 写入结果附带本节点被同名非托管目录挡住的分发目标（skipped-unmanaged）；没有则不加 skipped。
   * 其他节点在各自 tick 巡检时才分发，不在这次返回里。
   */
  withSkipped<T>(result: T, name: string, distribution: Loose): T {
    const skipped = ((distribution?.distributed ?? []) as Loose[])
      .filter((d) => d.name === name && d.status === 'skipped-unmanaged')
      .map((d) => ({ target: d.target, path: d.path }))
    return skipped.length && result && typeof result === 'object' ? { ...result, skipped } : result
  }

  async rollback(args: Loose, source?: Loose) {
    if (this.isProxy) {
      const res = await this._proxy('rollback', args, source)
      return this.withSkipped(res, args.name, await this.distributeAll())
    }
    const name = str(args.name, 'name', 64)
    ensure(NAME.test(name), 'Invalid skill name; use a lowercase slug and put semantics in description', -32602)
    const version = str(args.version, 'version', 64)
    ensure(isValidSemver(version), 'Invalid SemVer version', -32602)

    const prevVersion = store.rollbackLocal(this, name, version)
    const origin = libraryOrigin(this.c, source)
    this.s.audit('skill_audit', this.refOf(name), 'rollback', { name, fromVersion: prevVersion, version, origin })
    const distribution = await this.distributeAll()
    return this.withSkipped({ ref: this.refOf(name), name, version, previousVersion: prevVersion }, name, distribution)
  }

  async remove(name: string) {
    if (this.isProxy) {
      const res = await this._proxy('update', { name, delete: true }, undefined)
      await this.distributeAll()
      return res
    }
    const ref = store.removeLocal(this, name)
    this.s.audit('skill_audit', ref, 'delete', { name })
    await this.distributeAll()
    return { removed: name, ref }
  }

  async serve(p: Loose) {
    return remote.serve(this, p)
  }

  distributionsFor(name: string) {
    return dist.installedSkills(this, name).map(({ distribution }) => distribution)
  }
  installations() {
    return dist.installedSkills(this)
  }

  async distributeAll() {
    return dist.distributeAll(this)
  }

  async reinstall(name: unknown, target?: unknown) {
    return dist.reinstall(this, name, target)
  }

  repairSecretFiles(): number {
    return repairSecretFiles(this.root)
  }

  async tick() {
    if (Date.now() - this.lastSweep < SWEEP_INTERVAL) return
    this.lastSweep = Date.now()
    if (existsSync(this.root)) {
      for (const entry of readdirSync(this.root)) {
        if (entry.includes('.tmp-')) rmSync(join(this.root, entry), { recursive: true, force: true })
      }
    }
    try {
      await this.distributeAll()
    } catch {}
  }
}
