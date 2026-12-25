/** 技能包的命名、文件名与大小限制。 */
import { ensure } from '@agent-mesh/kernel/errors'

export const SKILL_RPC_READ = 'mesh.skill.read'
// 10 MiB packages base64 to ~13.7 MiB inside one JSON-RPC response.
export const SKILL_READ_BUDGET = 16 * 1024 * 1024

export const NAME = /^[a-z][a-z0-9-]{0,63}$/
export const MANIFEST = '.mesh-skill.json'
export const MAIN_DOC = 'SKILL.md'
export const FILE_MAX = 10 * 1024 * 1024,
  PACKAGE_MAX = 10 * 1024 * 1024,
  FILES_MAX = 256,
  DEPTH_MAX = 8
export { SWEEP_INTERVAL } from '../shared/primary.ts'

/** A package path is a bounded relative path; no traversal, no absolute segments. */
export function safeRel(path: unknown): string {
  const seg = String(path).split('/')
  ensure(
    seg.length <= DEPTH_MAX && seg.every((s) => s && s !== '.' && s !== '..' && !s.includes('\0') && s.length <= 128),
    `Invalid package path: ${path}`,
    -32602,
  )
  return seg.join('/')
}
