const CACHE_DIR = /(^|\/)__pycache__(\/|$)/
// 文件树分组：目录（首级之前的完整父路径）→ 文件，根目录文件在前；隐藏 __pycache__ 下的文件并计数
export function groupFiles(files) {
  const groups = new Map()
  let hidden = 0
  for (const f of files ?? []) {
    if (!f || typeof f.path !== 'string') continue
    if (CACHE_DIR.test(f.path)) {
      hidden++
      continue
    }
    const i = f.path.lastIndexOf('/')
    const dir = i < 0 ? '' : f.path.slice(0, i)
    if (!groups.has(dir)) groups.set(dir, [])
    groups.get(dir).push({ ...f, name: f.path.slice(i + 1) })
  }
  const dirs = [...groups.keys()].sort((a, b) => (a === '' ? -1 : b === '' ? 1 : a.localeCompare(b)))
  return { groups: dirs.map((dir) => ({ dir, files: groups.get(dir).sort((a, b) => a.name.localeCompare(b.name)) })), hidden }
}

// SKILL.md 头部里单独列出来的字段；名称、版本和描述页头已经有了，原文在「文件」里看
const FRONTMATTER = { author: '作者', license: '许可' }
/** 拆开 SKILL.md 的头部和正文。 */
export function splitFrontmatter(text) {
  const src = String(text ?? '')
  const m = src.match(/^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/)
  if (!m) return { shown: [], body: src }
  const lines = m[1].split(/\r?\n/)
  const shown = Object.entries(FRONTMATTER).flatMap(([key, label]) => {
    const line = lines.find((l) => l.startsWith(`${key}:`))
    const value = line
      ?.slice(key.length + 1)
      .trim()
      .replace(/^(["'])(.*)\1$/, '$2')
    return line ? [{ label, value }] : []
  })
  return { shown, body: src.slice(m[0].length) }
}

// 文件预览：后端按内容判定文本（.py/.sh 常被记为 octet-stream），前端只排除明显的二进制类型，其余都去请求
const BINARY_TYPES = ['application/pdf', 'application/zip', 'application/gzip', 'application/x-tar']
export const isPreviewable = (type) => !(typeof type === 'string' && (/^(image|audio|video|font)\//.test(type) || BINARY_TYPES.includes(type)))

// 文件名（最后一段）以 .env 开头的文件可能含密钥：后端拒绝预览，前端不发请求
export const isSensitiveFile = (path) => /(^|\/)\.env[^/]*$/.test(String(path ?? ''))
