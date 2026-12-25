/**
 * 写入技能时校验新加的范围标签，拒绝不存在的节点或 Agent。
 * 已有标签原样放行，免得旧标签挡住无关更新；对端 Agent 未知时也放行。
 */
import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { type KnownTargets, resolveScope, validateTags } from '../shared/scope.ts'
import { MAIN_DOC } from './constants.ts'
import { parseFrontmatter } from './frontmatter.ts'

type Loose = Record<string, any>

/** 取本次写入随载荷带来的 SKILL.md 正文（读不到返回 undefined，真正的错误由提交流程报告）。 */
function mainDocText(args: Loose): string | undefined {
  try {
    if (typeof args.text === 'string') return args.text
    if (Array.isArray(args.files)) {
      const f = args.files.find((x: Loose) => x?.path === MAIN_DOC)
      return typeof f?.text === 'string' ? f.text : f?.data !== undefined ? Buffer.from(f.data, 'base64').toString('utf8') : undefined
    }
    if (typeof args.sourcePath === 'string' && args.sourcePath.startsWith('/')) {
      const st = lstatSync(args.sourcePath)
      if (st.isSymbolicLink()) return undefined
      const file = st.isDirectory() ? join(args.sourcePath, MAIN_DOC) : args.sourcePath
      return existsSync(file) && lstatSync(file).isFile() ? readFileSync(file, 'utf8') : undefined
    }
  } catch {}
  return undefined
}

/** 与 store.commitUpdate 同一取值顺序：args → 新正文 frontmatter → 已有技能 → ['*']。 */
function resolveTags(args: Loose, existing: Loose | null | undefined): { mesh: string[]; agent: string[] } {
  const text = mainDocText(args)
  const fm = text !== undefined ? parseFrontmatter(text).frontmatter : {}
  return resolveScope(args, fm, existing)
}

export function validateScopeTags(args: Loose, existing: Loose | null | undefined, known: ReturnType<KnownTargets>): void {
  validateTags(resolveTags(args, existing), existing, known, 'skill')
}
export type { KnownTargets } from '../shared/scope.ts'
