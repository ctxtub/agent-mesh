/**
 * SKILL.md frontmatter 的解析与注入。只支持一个小子集：首尾 `---`，单行 `key: value`，
 * `[...]` 或后随 `- ` 行的列表；空行、`#` 注释和没有冒号的行跳过。
 */

type Loose = Record<string, any>

/** Parses YAML frontmatter from Markdown text. */
export function parseFrontmatter(md: unknown): { frontmatter: Loose; body: string } {
  if (typeof md !== 'string') return { frontmatter: {}, body: '' }
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(md)
  if (!match) return { frontmatter: {}, body: md }
  const raw = match[1],
    body = match[2]
  const frontmatter: Loose = {}
  const lines = raw.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim()
    if (!line || line.startsWith('#')) continue
    const colon = line.indexOf(':')
    if (colon === -1) continue
    const key = line.slice(0, colon).trim()
    const val = line.slice(colon + 1).trim()
    if (val.startsWith('[') && val.endsWith(']')) {
      try {
        frontmatter[key] = JSON.parse(val)
      } catch {
        frontmatter[key] = val
          .slice(1, -1)
          .split(',')
          .map((s) => s.trim().replace(/^['"]|['"]$/g, ''))
          .filter(Boolean)
      }
    } else if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      frontmatter[key] = val.slice(1, -1)
    } else if (val === '') {
      const list = []
      while (i + 1 < lines.length && lines[i + 1].trim().startsWith('- ')) {
        i++
        list.push(
          lines[i]
            .trim()
            .slice(2)
            .trim()
            .replace(/^['"]|['"]$/g, ''),
        )
      }
      if (list.length > 0) frontmatter[key] = list
      else frontmatter[key] = ''
    } else {
      frontmatter[key] = val
    }
  }
  return { frontmatter, body }
}

/** Injects or updates YAML frontmatter fields in Markdown text. */
export function injectFrontmatter(md: unknown, fields: Loose = {}): string {
  const { frontmatter, body } = parseFrontmatter(md)
  const merged = { ...frontmatter, ...fields }
  const lines = ['---']
  for (const [k, v] of Object.entries(merged)) {
    if (v === undefined || v === null) continue
    if (Array.isArray(v)) lines.push(`${k}: ${JSON.stringify(v)}`)
    else lines.push(`${k}: ${v}`)
  }
  lines.push('---', '')
  return lines.join('\n') + (body.startsWith('\n') ? body.slice(1) : body)
}

export { normalizeTags } from '../shared/scope.ts'
