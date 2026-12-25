/**
 * 主节点上的技能包目录：每个版本一份快照，永久保留，`.mesh-skill.json` 记当前版本。
 * 先写临时目录再改名；只收普通文件，符号链接一律拒绝。
 */

import { randomBytes } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { now } from '@agent-mesh/kernel/crypto'
import { ensure, MeshError, object, str } from '@agent-mesh/kernel/errors'
import { type FingerprintCache, packageFingerprint } from '../shared/fingerprint.ts'
import { resolveScope } from '../shared/scope.ts'
import { hasLiteralToken } from '../shared/secret-file.ts'
import { commitSnapshot, pointToSnapshot, readIndex, resolveVersion } from '../shared/snapshots.ts'
import { DEPTH_MAX, FILE_MAX, FILES_MAX, MAIN_DOC, MANIFEST, NAME, PACKAGE_MAX, safeRel } from './constants.ts'
import { injectFrontmatter, parseFrontmatter } from './frontmatter.ts'
import type { SkillLibrary } from './library.ts'
import { isTextMedia, mimeFor } from './media.ts'
import { writeSkillFile } from './secret-file.ts'

type Loose = Record<string, any>

/** 索引清单 `<技能库>/<name>/.mesh-skill.json`；技能不存在时为空。 */
export function manifestOf(lib: SkillLibrary, name: string): Loose | null {
  return NAME.test(name) ? readIndex(lib.dirOf(name), MANIFEST) : null
}
const snapshotOf = (manifest: Loose, version: string): Loose | undefined => manifest.versions.find((v: Loose) => v.version === version)

/** 技能包的指纹；传入缓存时，文件属性没变就不重读内容。 */
export function skillFingerprint(dir: string, files: unknown, cache?: FingerprintCache) {
  return packageFingerprint(dir, files, { manifest: MANIFEST, main: MAIN_DOC, maxFiles: FILES_MAX, safeRel }, cache)
}

function currentSkills(lib: SkillLibrary): { name: string; manifest: Loose; current: Loose }[] {
  if (!existsSync(lib.root)) return []
  return readdirSync(lib.root).flatMap((name) => {
    if (name.includes('.tmp-') || !NAME.test(name) || !lstatSync(join(lib.root, name)).isDirectory()) return []
    const manifest = manifestOf(lib, name)
    const current = manifest && snapshotOf(manifest, manifest.currentVersion)
    return current ? [{ name, manifest, current }] : []
  })
}

export function listContent(lib: SkillLibrary): { items: Loose[] } {
  const items: Loose[] = currentSkills(lib).map(({ name, manifest, current }) => ({
    ref: lib.refOf(name),
    name,
    version: manifest.currentVersion,
    ...(manifest.description !== undefined ? { description: manifest.description } : {}),
    'agentMesh-meshId': manifest['agentMesh-meshId'],
    'agentMesh-agentId': manifest['agentMesh-agentId'],
    files: current.files,
    bytes: current.bytes,
    origin: manifest.origin,
    updatedAt: manifest.updatedAt,
  }))
  items.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
  return { items }
}

/** 巡检清单：每个技能的当前版本、范围标签和内容指纹，各节点据此判断要不要读包。读不出来的包没有指纹。 */
export function indexLocal(lib: SkillLibrary): { items: Loose[] } {
  const contentHash = (name: string, version: string) => {
    try {
      const dir = join(lib.dirOf(name), version)
      const paths = filesOf(dir).map((file) => file.path)
      return skillFingerprint(dir, paths, lib.fingerprints)?.hash
    } catch {
      return undefined
    }
  }
  const items = currentSkills(lib).map(({ name, manifest }) => ({
    name,
    version: manifest.currentVersion,
    'agentMesh-meshId': manifest['agentMesh-meshId'],
    'agentMesh-agentId': manifest['agentMesh-agentId'],
    contentHash: contentHash(name, manifest.currentVersion),
  }))
  return { items }
}

/** 列出一个版本目录里的文件：只收普通文件，拒绝符号链接，限制大小和数量。 */
function filesOf(verDir: string): Loose[] {
  const files: Loose[] = []
  const walk = (rel: string, depth: number) => {
    ensure(depth < DEPTH_MAX, 'Package nesting is too deep', -32602)
    for (const entry of readdirSync(join(verDir, rel))) {
      if (entry === MANIFEST) continue
      const child = rel ? `${rel}/${entry}` : entry,
        path = join(verDir, child),
        stat = lstatSync(path)
      ensure(!stat.isSymbolicLink(), 'Package must not contain symlinks', -32602)
      if (stat.isDirectory()) walk(safeRel(child), depth + 1)
      else {
        ensure(stat.isFile() && stat.size <= FILE_MAX, `Package file exceeds ${FILE_MAX} bytes: ${child}`, -32602)
        files.push({ path: safeRel(child), bytes: stat.size, mediaType: mimeFor(child) })
        ensure(files.length <= FILES_MAX, `Package exceeds ${FILES_MAX} files`, -32602)
      }
    }
  }
  walk('', 0)
  return files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
}

export function readLocal(lib: SkillLibrary, name: string, version?: string): Loose {
  const manifest = manifestOf(lib, name)
  if (!manifest) throw new MeshError(-32001, 'Skill not found')
  const wanted = version ?? manifest.currentVersion
  const snapshot = snapshotOf(manifest, wanted)
  const verDir = join(lib.dirOf(name), wanted)
  if (!snapshot || !existsSync(join(verDir, MAIN_DOC))) throw new MeshError(-32001, `Skill version ${wanted} not found`)
  return {
    ref: lib.refOf(name),
    name,
    version: wanted,
    currentVersion: manifest.currentVersion,
    ...(snapshot.description !== undefined ? { description: snapshot.description } : {}),
    'agentMesh-meshId': snapshot['agentMesh-meshId'],
    'agentMesh-agentId': snapshot['agentMesh-agentId'],
    origin: snapshot.origin,
    updatedAt: snapshot.updatedAt,
    versions: manifest.versions,
    distributions: lib.distributionsFor(name),
    skillMd: readFileSync(join(verDir, MAIN_DOC), 'utf8'),
    packagePath: verDir,
    files: filesOf(verDir),
  }
}

function writeMainDoc(tmp: string, text: unknown): Loose {
  str(text, 'text', 1048576)
  writeFileSync(join(tmp, MAIN_DOC), text as string)
  return { files: 1, bytes: Buffer.byteLength(text as string, 'utf8') }
}

function importPackage(tmp: string, sourcePath: unknown): Loose {
  str(sourcePath, 'sourcePath', 4096)
  ensure(isAbsolute(sourcePath as string), 'sourcePath must be absolute', -32004)
  const stat = lstatSync(sourcePath as string)
  ensure(!stat.isSymbolicLink() && (stat.isFile() || stat.isDirectory()), 'sourcePath must be a regular file or directory', -32004)
  if (stat.isFile()) {
    ensure(
      (sourcePath as string).slice((sourcePath as string).lastIndexOf('/') + 1) === MAIN_DOC,
      'single-file sourcePath must be a SKILL.md; use a package directory or text',
      -32602,
    )
    ensure(stat.size <= FILE_MAX, 'sourcePath file exceeds the size limit', -32004)
    writeFileSync(join(tmp, MAIN_DOC), readFileSync(sourcePath as string))
    return { files: 1, bytes: stat.size }
  }
  let files = 0,
    bytes = 0
  const copy = (src: string, dst: string, depth: number): void => {
    ensure(depth < DEPTH_MAX, 'Package nesting is too deep', -32602)
    mkdirSync(dst, { recursive: true })
    for (const entry of readdirSync(src)) {
      if (entry === MANIFEST) continue
      const from = join(src, entry),
        to = join(dst, entry),
        st = lstatSync(from)
      ensure(!st.isSymbolicLink(), 'Package must not contain symlinks', -32602)
      if (st.isDirectory()) copy(from, to, depth + 1)
      else {
        ensure(st.isFile() && st.size <= FILE_MAX, `Package file exceeds the size limit: ${entry}`, -32004)
        bytes += st.size
        ensure(bytes <= PACKAGE_MAX, 'Package exceeds the 10 MiB total limit')
        writeSkillFile(to, readFileSync(from))
        files++
        ensure(files <= FILES_MAX, `Package exceeds ${FILES_MAX} files`, -32602)
      }
    }
  }
  copy(sourcePath as string, tmp, 0)
  ensure(existsSync(join(tmp, MAIN_DOC)), 'Package must contain a SKILL.md', -32602)
  return { files, bytes }
}

export function readSourceFiles(sourcePath: unknown): Loose[] {
  str(sourcePath, 'sourcePath', 4096)
  ensure(isAbsolute(sourcePath as string), 'sourcePath must be absolute', -32004)
  const stat = lstatSync(sourcePath as string)
  ensure(!stat.isSymbolicLink() && (stat.isFile() || stat.isDirectory()), 'sourcePath must be a regular file or directory', -32004)
  if (stat.isFile()) {
    ensure(
      (sourcePath as string).slice((sourcePath as string).lastIndexOf('/') + 1) === MAIN_DOC,
      'single-file sourcePath must be a SKILL.md; use a package directory or text',
      -32602,
    )
    ensure(stat.size <= FILE_MAX, 'sourcePath file exceeds the size limit', -32004)
    return [{ path: MAIN_DOC, mediaType: 'text/markdown', bytes: stat.size, text: readFileSync(sourcePath as string, 'utf8') }]
  }
  const files: Loose[] = []
  let bytes = 0
  const walk = (rel: string, depth: number): void => {
    ensure(depth < DEPTH_MAX, 'Package nesting is too deep', -32602)
    for (const entry of readdirSync(join(sourcePath as string, rel))) {
      if (entry === MANIFEST) continue
      const child = rel ? `${rel}/${entry}` : entry,
        path = join(sourcePath as string, child),
        st = lstatSync(path)
      ensure(!st.isSymbolicLink(), 'Package must not contain symlinks', -32602)
      if (st.isDirectory()) walk(safeRel(child), depth + 1)
      else {
        ensure(st.isFile() && st.size <= FILE_MAX, `Package file exceeds the size limit: ${entry}`, -32004)
        bytes += st.size
        ensure(bytes <= PACKAGE_MAX, 'Package exceeds the 10 MiB total limit')
        const mediaType = mimeFor(child),
          relPath = safeRel(child)
        if (isTextMedia(mediaType)) files.push({ path: relPath, bytes: st.size, mediaType, text: readFileSync(path, 'utf8') })
        else files.push({ path: relPath, bytes: st.size, mediaType, data: readFileSync(path).toString('base64') })
        ensure(files.length <= FILES_MAX, `Package exceeds ${FILES_MAX} files`, -32602)
      }
    }
  }
  walk('', 0)
  ensure(
    files.some((f) => f.path === MAIN_DOC),
    'Package must contain a SKILL.md',
    -32602,
  )
  return files
}

function importPackageFiles(tmp: string, files: Loose[]): Loose {
  let bytes = 0
  ensure(Array.isArray(files) && files.length <= FILES_MAX, `Package exceeds ${FILES_MAX} files`, -32602)
  for (const f of files) {
    ensure(object(f) && typeof f.path === 'string', 'Malformed file descriptor', -32602)
    const rel = safeRel(f.path),
      to = join(tmp, rel)
    mkdirSync(join(to, '..'), { recursive: true })
    if (f.text !== undefined) {
      const buf = Buffer.from(f.text, 'utf8')
      bytes += buf.length
      ensure(bytes <= PACKAGE_MAX, 'Package exceeds the 10 MiB total limit')
      writeSkillFile(to, buf)
    } else if (f.data !== undefined) {
      const buf = Buffer.from(f.data, 'base64')
      bytes += buf.length
      ensure(bytes <= PACKAGE_MAX, 'Package exceeds the 10 MiB total limit')
      writeSkillFile(to, buf)
    } else {
      ensure(false, `File ${rel} has no text or data content`, -32602)
    }
  }
  ensure(existsSync(join(tmp, MAIN_DOC)), 'Package must contain a SKILL.md', -32602)
  return { files: files.length, bytes }
}

/**
 * 本地版本提交：tmp 目录装载 → 注入 frontmatter → 版本快照清单 → 原子改名 →
 * 索引清单更新。返回 resolvedVersion/summary/existing 供调用方写审计与分发。
 */
export function commitUpdate(lib: SkillLibrary, name: string, args: Loose, origin: Loose): Loose {
  const existing = manifestOf(lib, name)
  const dir = lib.dirOf(name)
  const tmpVer = `${dir}.tmp-${randomBytes(4).toString('hex')}`

  let summary: Loose, resolvedVersion: string
  try {
    mkdirSync(tmpVer, { recursive: true, mode: 0o700 })
    if (args.text !== undefined) summary = writeMainDoc(tmpVer, args.text)
    else if (args.sourcePath !== undefined) summary = importPackage(tmpVer, args.sourcePath)
    else if (args.files !== undefined) summary = importPackageFiles(tmpVer, args.files)
    else summary = { files: 0, bytes: 0 }

    const mainDocPath = join(tmpVer, MAIN_DOC)
    ensure(existsSync(mainDocPath), 'Package must contain a SKILL.md', -32602)
    const rawSkillMd = readFileSync(mainDocPath, 'utf8')
    const { frontmatter } = parseFrontmatter(rawSkillMd)
    ensure(!hasLiteralToken(rawSkillMd), 'Put literal credentials in the package .env file', -32602)

    resolvedVersion = resolveVersion(args.version, frontmatter.version, existing?.currentVersion)
    const { mesh: meshIds, agent: agentIds } = resolveScope(args, frontmatter, existing)

    // Inject frontmatter into SKILL.md
    const description = args.description ?? frontmatter.description ?? existing?.description
    const injectedMd = injectFrontmatter(rawSkillMd, {
      version: resolvedVersion,
      'agentMesh-meshId': meshIds,
      'agentMesh-agentId': agentIds,
      ...(description !== undefined ? { description } : {}),
    })
    writeFileSync(mainDocPath, injectedMd, 'utf8')

    // 写入 frontmatter 后主文档大小有变，合计随之更新。
    summary.bytes += Buffer.byteLength(injectedMd) - Buffer.byteLength(rawSkillMd)

    commitSnapshot(dir, tmpVer, MANIFEST, existing, {
      name,
      version: resolvedVersion,
      ...(description !== undefined ? { description } : {}),
      'agentMesh-meshId': meshIds,
      'agentMesh-agentId': agentIds,
      files: summary.files,
      bytes: summary.bytes,
      origin,
      updatedAt: now(),
    })
  } finally {
    if (existsSync(tmpVer)) rmSync(tmpVer, { recursive: true, force: true })
  }
  return { resolvedVersion: resolvedVersion!, summary: summary!, existing }
}

/** 本地回滚：把已存在的历史快照重设为 currentVersion，返回 previousVersion。 */
export function rollbackLocal(lib: SkillLibrary, name: string, version: string): string {
  const dir = lib.dirOf(name)
  const manifest = manifestOf(lib, name)
  if (!manifest) throw new MeshError(-32001, 'Skill not found')
  const snapshot = snapshotOf(manifest, version)
  if (!snapshot || !existsSync(join(dir, version, MAIN_DOC))) throw new MeshError(-32001, `Skill version ${version} not found`)
  return pointToSnapshot(dir, MANIFEST, manifest, version, snapshot)
}

/** 本地删除：校验存在后整目录移除，返回 ref 供调用方写审计。 */
export function removeLocal(lib: SkillLibrary, name: string): string {
  ensure(manifestOf(lib, name), 'Skill not found', -32001)
  const ref = lib.refOf(name)
  rmSync(lib.dirOf(name), { recursive: true, force: true })
  return ref
}
