/**
 * 按范围标签把技能装进节点副本目录和各宿主的技能目录，不再命中的卸载。
 * 只动带 Mesh 标签的目录；用户自己装的、别的工具生成的和软链接一律不覆盖、不删除。
 */

import { randomBytes } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { now } from '@agent-mesh/kernel/crypto'
import { ensure, str } from '@agent-mesh/kernel/errors'
import { packageDrifted } from '../shared/fingerprint.ts'
import { auditInstall } from '../shared/install-audit.ts'
import { matchesNode, matchesTarget } from '../shared/scope.ts'
import { MAIN_DOC, MANIFEST, NAME } from './constants.ts'
import { injectFrontmatter, parseFrontmatter } from './frontmatter.ts'

export { matchesNode, matchesTarget } from '../shared/scope.ts'

import type { SkillLibrary } from './library.ts'
import { repairSecretFiles, writeSkillFile } from './secret-file.ts'
import { skillFingerprint } from './store.ts'

type Loose = Record<string, any>
type Target = { id: string; dir: string; nodeId: string; matches: (summary: Loose) => boolean }
type RemovalReason = 'deleted' | 'scope-mismatch'

function readManifest(dir: string): Loose | undefined {
  const path = join(dir, MANIFEST)
  try {
    if (lstatSync(path).isFile()) return JSON.parse(readFileSync(path, 'utf8')) ?? undefined
  } catch {}
}

function hasScope(meta: Loose | undefined): boolean {
  return meta?.['agentMesh-meshId'] !== undefined && meta['agentMesh-agentId'] !== undefined
}

function managedInstall(dir: string): { meta: Loose | undefined } | undefined {
  try {
    if (!lstatSync(dir).isDirectory()) return
  } catch {
    return
  }
  const meta = readManifest(dir)
  if (hasScope(meta)) return { meta }
  const skillMdPath = join(dir, MAIN_DOC)
  try {
    if (lstatSync(skillMdPath).isFile()) {
      const { frontmatter } = parseFrontmatter(readFileSync(skillMdPath, 'utf8'))
      if (hasScope(frontmatter)) return { meta }
    }
  } catch {}
}

function isManagedSkillDir(dir: string): boolean {
  return managedInstall(dir) !== undefined
}

/** 节点副本目录：`skills.nodeDir` 优先，缺省 `~/.config/agent-mesh/skills`；非绝对路径视为未配置（config 层已校验，这里防御）。 */
function nodeCopyDir(lib: SkillLibrary): string | null {
  const dir = lib.c.skills?.nodeDir ?? join(homedir(), '.config/agent-mesh/skills')
  return typeof dir === 'string' && isAbsolute(dir) ? dir : null
}

function installedDirectoryNames(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return []
    throw error
  }
}

function localTargets(lib: SkillLibrary): Target[] {
  const nodeId = lib.c.nodeId
  const alias = lib.c.alias
  const node = alias || nodeId
  const targets: Target[] = []
  for (const [agent, dir] of Object.entries(lib.c.skills?.targets ?? {})) {
    if (typeof dir !== 'string' || !isAbsolute(dir)) continue
    targets.push({ id: `${node}/${agent}`, dir, nodeId, matches: (skill) => matchesTarget(skill, nodeId, alias, agent) })
  }
  const nodeDir = nodeCopyDir(lib)
  if (nodeDir) targets.push({ id: `${node}/*`, dir: nodeDir, nodeId, matches: (skill) => matchesNode(skill, nodeId, alias) })
  return targets
}

function packagePaths(skill: Loose): string[] {
  const paths = new Set<string>(skill.files.map((file: Loose) => file.path))
  paths.delete(MANIFEST)
  paths.add(MAIN_DOC)
  return [...paths].sort()
}

function isDrifted(lib: SkillLibrary, dir: string, meta: Loose | undefined): boolean {
  return packageDrifted(skillFingerprint(dir, meta?.files, lib.fingerprints), meta?.installedHash)
}

export function installedSkills(lib: SkillLibrary, name?: string): { name: string; distribution: Loose }[] {
  const list: { name: string; distribution: Loose }[] = []
  for (const target of localTargets(lib)) {
    const names = name === undefined ? installedDirectoryNames(target.dir) : [name]
    for (const installed of names) {
      if (!NAME.test(installed)) continue
      const dst = join(target.dir, installed)
      const install = managedInstall(dst)
      if (!install) continue
      const { meta } = install
      list.push({
        name: installed,
        distribution: {
          targetAgentId: target.id,
          targetNodeId: target.nodeId,
          path: dst,
          version: meta?.version,
          status: isDrifted(lib, dst, meta) ? 'drifted' : 'synced',
          distributedAt: meta?.distributedAt,
        },
      })
    }
  }
  return list
}

function writeDistribution(lib: SkillLibrary, target: Target, dst: string, fullSkill: Loose, contentHash: string, reinstall = false): void {
  const tmp = `${dst}.tmp-${randomBytes(4).toString('hex')}`
  try {
    mkdirSync(tmp, { recursive: true, mode: 0o755 })
    if (fullSkill.packagePath && existsSync(fullSkill.packagePath)) {
      for (const file of fullSkill.files) {
        const from = join(fullSkill.packagePath, file.path)
        const to = join(tmp, file.path)
        mkdirSync(join(to, '..'), { recursive: true })
        writeSkillFile(to, readFileSync(from))
      }
    } else if (Array.isArray(fullSkill.files)) {
      for (const file of fullSkill.files) {
        const to = join(tmp, file.path)
        mkdirSync(join(to, '..'), { recursive: true })
        if (file.content !== undefined) writeSkillFile(to, file.content)
        else if (file.text !== undefined) writeSkillFile(to, file.text)
        else if (file.data !== undefined) writeSkillFile(to, Buffer.from(file.data, 'base64'))
      }
    }

    const mainDocPath = join(tmp, MAIN_DOC)
    if (!existsSync(mainDocPath) && typeof fullSkill.skillMd === 'string') {
      writeFileSync(mainDocPath, fullSkill.skillMd, 'utf8')
    }
    ensure(existsSync(mainDocPath), `Distributed skill ${fullSkill.name} is missing SKILL.md`)
    if (existsSync(mainDocPath)) {
      const currentMd = readFileSync(mainDocPath, 'utf8')
      const injected = injectFrontmatter(currentMd, {
        version: fullSkill.version,
        'agentMesh-meshId': fullSkill['agentMesh-meshId'],
        'agentMesh-agentId': fullSkill['agentMesh-agentId'],
      })
      writeFileSync(mainDocPath, injected, 'utf8')
    }

    const files = packagePaths(fullSkill)
    const fingerprint = skillFingerprint(tmp, files)
    ensure(fingerprint?.complete, `Distributed skill ${fullSkill.name} has missing package files`)
    const distManifest = {
      name: fullSkill.name,
      version: fullSkill.version,
      'agentMesh-meshId': fullSkill['agentMesh-meshId'],
      'agentMesh-agentId': fullSkill['agentMesh-agentId'],
      contentHash,
      files,
      installedHash: fingerprint!.hash,
      distributedAt: now(),
      targetNodeId: target.nodeId,
      targetAgentId: target.id,
    }
    writeFileSync(join(tmp, MANIFEST), JSON.stringify(distManifest, null, 2))

    if (existsSync(dst)) rmSync(dst, { recursive: true, force: true })
    renameSync(tmp, dst)

    auditInstall(
      lib.s,
      'skill_audit',
      lib.refOf(fullSkill.name),
      {
        name: fullSkill.name,
        targetNodeId: target.nodeId,
        targetAgentId: target.id,
        targetPath: dst,
      },
      { version: fullSkill.version, reinstall },
    )
  } finally {
    if (existsSync(tmp)) rmSync(tmp, { recursive: true, force: true })
  }
}

function removeDistribution(lib: SkillLibrary, target: Target, dst: string, name: string, reason: RemovalReason): void {
  rmSync(dst, { recursive: true, force: true })
  auditInstall(
    lib.s,
    'skill_audit',
    lib.refOf(name),
    {
      name,
      targetNodeId: target.nodeId,
      targetAgentId: target.id,
      targetPath: dst,
    },
    { reason },
  )
}

type Load = (summary: Loose) => Promise<Loose | undefined>

/** 一轮巡检里每个技能最多读一次包；读不到的这一轮跳过。 */
function packageLoader(lib: SkillLibrary): Load {
  const packages = new Map<string, Promise<Loose | undefined>>()
  return ({ name, version }) => {
    const reading = packages.get(name) ?? (lib.read(name, version) as Promise<Loose>).catch(() => undefined)
    packages.set(name, reading)
    return reading
  }
}

/** 单个目标目录的同步与卸载，宿主目录和节点副本共用。没变的技能只比对清单，不读包。 */
async function syncTarget(
  lib: SkillLibrary,
  target: Target,
  skills: Map<string, Loose>,
  load: Load,
  distributed: Loose[],
  undistributed: Loose[],
): Promise<void> {
  mkdirSync(target.dir, { recursive: true })
  for (const summary of skills.values()) {
    if (!target.matches(summary)) continue
    const dst = join(target.dir, summary.name)
    const location = { target: target.id, path: dst }
    const install = managedInstall(dst)
    if (!install && lstatSync(dst, { throwIfNoEntry: false })) {
      distributed.push({ name: summary.name, status: 'skipped-unmanaged', ...location })
      continue
    }
    const meta = install?.meta
    if (isDrifted(lib, dst, meta)) {
      repairSecretFiles(dst)
      distributed.push({ name: summary.name, version: meta?.version, status: 'drifted', ...location })
      continue
    }
    const synced = { name: summary.name, version: summary.version, status: 'synced', ...location }
    if (meta?.installedHash && meta.version === summary.version && meta.contentHash === summary.contentHash) {
      repairSecretFiles(dst)
      distributed.push(synced)
      continue
    }
    const skill = await load(summary)
    if (!skill) continue
    writeDistribution(lib, target, dst, skill, summary.contentHash)
    distributed.push(synced)
  }

  for (const name of installedDirectoryNames(target.dir)) {
    if (name.startsWith('.')) continue
    const summary = skills.get(name)
    if (summary && target.matches(summary)) continue
    const dst = join(target.dir, name)
    const install = managedInstall(dst)
    if (!install) continue
    if (isDrifted(lib, dst, install.meta)) {
      repairSecretFiles(dst)
      distributed.push({ name, version: install.meta?.version, status: 'drifted', target: target.id, path: dst })
      continue
    }
    const reason = summary ? 'scope-mismatch' : 'deleted'
    removeDistribution(lib, target, dst, name, reason)
    undistributed.push({ name, target: target.id, path: dst, reason })
  }
}

export async function distributeAll(lib: SkillLibrary): Promise<Loose> {
  const { items } = await lib.index()
  const skills = new Map<string, Loose>(items.map((summary) => [summary.name, summary]))
  const load = packageLoader(lib)
  const distributed: Loose[] = []
  const undistributed: Loose[] = []
  for (const target of localTargets(lib)) await syncTarget(lib, target, skills, load, distributed, undistributed)
  return { distributed, undistributed }
}

export async function reinstall(lib: SkillLibrary, requestedName: unknown, requestedTarget: unknown) {
  const name = str(requestedName, 'name', 64)
  ensure(NAME.test(name), 'Invalid skill name; use a lowercase slug and put semantics in description')
  const targets = localTargets(lib)
  const selected = requestedTarget === undefined ? targets : targets.filter((target) => target.id === requestedTarget)
  ensure(requestedTarget === undefined || selected.length, `Invalid target. Available local targets: ${targets.map((target) => target.id).join(', ')}`)

  const reinstalled: { target: string; path: string; version: string }[] = []
  const removed: { target: string; path: string; reason: RemovalReason }[] = []
  const skipped: { target: string; path: string }[] = []
  const result = { reinstalled, removed, skipped }
  if (!selected.some((target) => lstatSync(join(target.dir, name), { throwIfNoEntry: false }))) return result

  const { items } = await lib.index()
  const summary = items.find((skill) => skill.name === name)
  for (const target of selected) {
    const path = join(target.dir, name)
    const location = { target: target.id, path }
    if (!lstatSync(path, { throwIfNoEntry: false })) continue
    if (!isManagedSkillDir(path)) {
      skipped.push(location)
      continue
    }
    if (!summary || !target.matches(summary)) {
      const reason = summary ? 'scope-mismatch' : 'deleted'
      removeDistribution(lib, target, path, name, reason)
      removed.push({ ...location, reason })
      continue
    }

    const skill = (await lib.read(name, summary.version)) as Loose
    if (!lstatSync(path, { throwIfNoEntry: false })) continue
    if (!isManagedSkillDir(path)) {
      skipped.push(location)
      continue
    }
    writeDistribution(lib, target, path, skill, summary.contentHash, true)
    reinstalled.push({ ...location, version: skill.version })
  }
  return result
}
