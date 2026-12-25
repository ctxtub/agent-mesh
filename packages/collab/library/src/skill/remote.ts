/** 技能库的跨节点读写：从节点转给主节点，主节点在这里应答。写入由主节点的库记审计。 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ensure, MeshError } from '@agent-mesh/kernel/errors'
import { proxyPrimary } from '../shared/primary.ts'
import { SKILL_READ_BUDGET, SKILL_RPC_READ } from './constants.ts'
import type { SkillLibrary } from './library.ts'
import { isTextMedia } from './media.ts'

type Loose = Record<string, any>

export async function proxy(lib: SkillLibrary, op: string, args: Loose = {}, origin?: Loose): Promise<unknown> {
  return proxyPrimary(lib, SKILL_RPC_READ, lib.c.skills?.timeoutMs ?? 15000, SKILL_READ_BUDGET, op, args, origin)
}

export async function serve(lib: SkillLibrary, p: Loose): Promise<unknown> {
  ensure(!lib.isProxy, 'Shared skill library is hosted by the primary', -32004)
  switch (p.op) {
    case 'list':
      return await lib.list()
    case 'index':
      return await lib.index()
    case 'read': {
      // 对方读不到本机目录，文件内容随响应带回。
      const res: Loose = await lib.read(p.args?.ref, p.args?.version)
      const inline = (file: Loose) => {
        const body = readFileSync(join(res.packagePath, file.path))
        return isTextMedia(file.mediaType) ? { ...file, content: body.toString('utf8') } : { ...file, data: body.toString('base64') }
      }
      return { ...res, files: res.files.map(inline) }
    }
    case 'update':
      return await lib.update(p.args, p.origin)
    case 'rollback':
      return await lib.rollback(p.args, p.origin)
    default:
      throw new MeshError(-32601, `Unknown skill op: ${p.op}`)
  }
}
