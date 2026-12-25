import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { now } from '@agent-mesh/kernel/crypto'
import { ensure } from '@agent-mesh/kernel/errors'
import { bumpPatch, isValidSemver } from './semver.ts'

type Loose = Record<string, any>

export function readIndex(dir: string, manifest: string): Loose | null {
  try {
    return JSON.parse(readFileSync(join(dir, manifest), 'utf8'))
  } catch {
    return null
  }
}

export function resolveVersion(explicit: unknown, file: unknown, current?: string): string {
  if (explicit !== undefined) {
    ensure(isValidSemver(explicit), 'Invalid SemVer version', -32602)
    return explicit as string
  }
  if (isValidSemver(file) && current !== file) return file as string
  return current === undefined ? '1.0.0' : bumpPatch(current)
}

export function commitSnapshot(dir: string, temporary: string, manifest: string, existing: Loose | null, snapshot: Loose): void {
  const { name, version, description, origin, transport } = snapshot
  writeFileSync(join(temporary, manifest), JSON.stringify(snapshot, null, 2))
  const target = join(dir, version)
  if (existsSync(target)) rmSync(target, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  renameSync(temporary, target)

  const oldVersions = Array.isArray(existing?.versions) ? existing.versions.filter((v: Loose) => v.version !== version) : []
  const index = {
    name,
    currentVersion: version,
    ...(description !== undefined ? { description } : {}),
    ...(transport !== undefined ? { transport } : {}),
    'agentMesh-meshId': snapshot['agentMesh-meshId'],
    'agentMesh-agentId': snapshot['agentMesh-agentId'],
    origin,
    updatedAt: now(),
    versions: [snapshot, ...oldVersions].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)),
  }
  writeFileSync(join(dir, manifest), JSON.stringify(index, null, 2))
}

export function pointToSnapshot(dir: string, manifest: string, index: Loose, version: string, snapshot: Loose): string {
  const previous = index.currentVersion
  index.currentVersion = version
  for (const key of ['description', 'transport', 'agentMesh-meshId', 'agentMesh-agentId']) {
    if (snapshot[key] !== undefined) index[key] = snapshot[key]
  }
  index.updatedAt = now()
  writeFileSync(join(dir, manifest), JSON.stringify(index, null, 2))
  return previous
}
