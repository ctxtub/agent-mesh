import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 仓库根目录：本文件无论从 src/ 还是 lib/ 运行，都在根目录下四层。 */
export const REPO_ROOT: string = fileURLToPath(new URL('../../../../', import.meta.url)).replace(/\/$/, '')
/** 对外固定的 CLI 入口 bin/agent-mesh.mjs。 */
export const MESH_BIN: string = join(REPO_ROOT, 'bin/agent-mesh.mjs')
/** 控制台前端产物目录，由 npm run web:build 生成。 */
export const WEB_DIST: string = join(REPO_ROOT, 'apps/web/dist')
/** 构建时写下的提交号与时间。 */
const BUILD_INFO: string = join(REPO_ROOT, 'apps/cli/lib/build-info.json')
/** 技能种子目录（仓库根/skills）。 */
export const SKILLS_ROOT: string = join(REPO_ROOT, 'skills')
/** 转录 JSONL 事实源根目录（{stateDir}/transcripts/<nodeId>）。 */
export const transcriptsRoot = (stateDir: string): string => join(stateDir, 'transcripts')

type BuildInfo = { commit: string | null; dirty: boolean | null; builtAt?: string }
let cachedBuildInfo: BuildInfo | undefined
function readBuildInfo(): BuildInfo {
  if (cachedBuildInfo) return cachedBuildInfo
  try {
    const value = JSON.parse(readFileSync(BUILD_INFO, 'utf8'))
    cachedBuildInfo = {
      commit: typeof value.commit === 'string' ? value.commit : null,
      dirty: typeof value.dirty === 'boolean' ? value.dirty : null,
      ...(typeof value.builtAt === 'string' ? { builtAt: value.builtAt } : {}),
    }
  } catch {
    cachedBuildInfo = { commit: null, dirty: null }
  }
  return cachedBuildInfo
}

export function buildInfo(): Pick<BuildInfo, 'commit' | 'dirty'> {
  const { commit, dirty } = readBuildInfo()
  return { commit, dirty }
}

export function buildTime(): string | undefined {
  return readBuildInfo().builtAt
}
