// 宿主或 Agent 名 → web/src/icons/ 图标文件名（来源见 icons/NOTICE.md）。这里不放 svg import，node:test 可直接引入。
// 不再接入的宿主也留在表里，历史记录照常显示它的图标。
const ICON_FILES = new Map([
  ['claude-code', 'claude-color.svg'],
  ['claude', 'claude-color.svg'],
  ['antigravity', 'antigravity-color.svg'],
  ['agy', 'antigravity-color.svg'],
  ['codex', 'codex-color.svg'],
  ['devin', 'devin-color.svg'],
  ['dsh', 'deepseek-color.svg'],
  ['pi', 'pi.svg'],
  ['mcp', 'mcp.svg'],
])

/** 按名字取图标，`dsh-acp`、`codex-2` 这类带后缀的按第一段认；认不出返回 null。 */
export function agentIcon(name) {
  const key = String(name ?? '').toLowerCase()
  return ICON_FILES.get(key) ?? ICON_FILES.get(key.split('-')[0]) ?? null
}
