import { fetchApi, meshValue } from '../../lib/api.js'
import { mergeConversations } from '../../model/conversation-model.js'

export async function receivedTaskRange(mesh, agent, range, depth) {
  let offset = 0
  let next
  let source
  const items = []
  while (items.length < depth) {
    const limit = Math.min(200, depth - items.length)
    // 每次刷新都会生成新的时间边界。直接查询单个节点，避免在共享缓存永久保留每个窗口和页。
    const replies = await fetchApi('tasks', { kind: 'received', agent, ...range, limit, offset }, mesh)
    const reply = replies.find((reply) => meshValue(reply) === mesh)
    if (!reply?.ok) throw new Error(reply?.error || '任务加载失败')
    const { result, ...metadata } = reply
    // 即使后续页恢复在线，本次合并结果仍包含较早读到的离线副本。
    if (source?.sync?.online !== false) source = metadata
    items.push(...result.items)
    next = result.nextOffset
    if (next === undefined) break
    if (next <= offset) throw new Error('任务分页未返回下一批记录')
    offset = next
  }
  const rows = mergeConversations([], [{ ...source, items }])
  return { rows, more: next !== undefined, source }
}
