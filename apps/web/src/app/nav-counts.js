import { isRecent, isToday, mergeConversations } from '../model/conversation-model.js'
import { libraryRows } from '../model/library-model.js'
import { mcpRows, needsAttention } from '../model/mcp-model.js'
import { scopeKeys, skillInScope } from '../model/scope.js'

export function taskBadge(delegated, received, now = new Date()) {
  const tasks = mergeConversations(delegated ?? [], received ?? [])
  return {
    total: tasks.filter((c) => isToday(c.updated, now)).length,
    running: tasks.filter((c) => ['working', 'submitted', 'pending'].includes(c.state)).length,
  }
}

// 续页门槛：当前页最旧一条仍在近 24 小时内才续读；总数 / truncated 是否还有下一页由调用方判断。
export function shouldContinue(page, now = new Date()) {
  const oldest = page?.items?.at(-1)
  if (!oldest) return false
  return isRecent(oldest.updated ?? oldest.updatedAt ?? oldest.at, now)
}

// 技能计数（侧栏、总览）：skillMeshes 是读「全部」得到的全网格技能，去重后按「装在选中节点上」筛选，与技能页同口径
export function scopedSkillCount(skillMeshes, mesh) {
  if (!skillMeshes?.some((m) => m.ok)) return null
  const keys = scopeKeys(skillMeshes, mesh)
  return libraryRows(skillMeshes).filter((r) => skillInScope(keys, r)).length
}

// MCP 徽标：总数，warn 表示里面有要登录、改动没确认或者装不上的
export function mcpBadge(meshes, mesh) {
  if (!meshes?.some((m) => m.ok)) return null
  const rows = mcpRows(meshes, mesh)
  return { total: rows.length, warn: rows.some(needsAttention) }
}
