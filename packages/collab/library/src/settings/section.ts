export const BEGIN = '<!-- agent-mesh:settings:begin · 由 Agent Mesh 管理，改动请走 agent_mesh_settings_update -->'
export const END = '<!-- agent-mesh:settings:end -->'
const MARKER = /^\s*<!--\s*agent-mesh:settings:(?:begin|end)\b/

export function hasMarker(text: string): boolean {
  return text.split(/\r\n|\r|\n/).some((line) => MARKER.test(line))
}

type Section =
  | { kind: 'missing'; newline: string }
  | { kind: 'malformed' }
  | { kind: 'section'; start: number; bodyStart: number; bodyEnd: number; end: number; newline: string; body: Buffer }

/** Latin-1 只用作逐字节定位，用户内容的原始字节留在 Buffer 内。 */
export function findSection(file: Buffer): Section {
  const bytes = file.toString('latin1')
  const beginMarker = Buffer.from(BEGIN).toString('latin1')
  let opening: { start: number; bodyStart: number; newline: string } | undefined
  let section: Section | undefined
  for (const match of bytes.matchAll(/([^\r\n]*)(\r\n|\n|\r|$)/g)) {
    const [, line, newline] = match
    if (!MARKER.test(line)) continue
    const start = match.index!
    if (line === beginMarker && newline && !opening) {
      opening = { start, bodyStart: start + match[0].length, newline }
    } else if (line === END && opening && !section) {
      section = { kind: 'section', ...opening, bodyEnd: start, end: start + match[0].length, body: file.subarray(opening.bodyStart, start) }
    } else {
      return { kind: 'malformed' }
    }
  }
  return section ?? (opening ? { kind: 'malformed' } : { kind: 'missing', newline: bytes.match(/\r\n|\n|\r/)?.[0] ?? '\n' })
}

export function sectionBody(text: string, newline: string): Buffer {
  const body = text.replace(/\r\n|\r|\n/g, newline)
  return Buffer.from(body.endsWith(newline) ? body : body + newline)
}

export function setSection(file: Buffer, section: Section, body: Buffer): Buffer {
  if (section.kind === 'malformed') throw new Error('Settings markers are malformed')
  if (section.kind === 'section') {
    return Buffer.concat([file.subarray(0, section.bodyStart), body, file.subarray(section.bodyEnd)])
  }
  const bytes = file.toString('latin1')
  const { newline } = section
  const separator = !file.length || bytes.endsWith(newline.repeat(2)) ? '' : /[\r\n]$/.test(bytes) ? newline : newline.repeat(2)
  return Buffer.concat([file, Buffer.from(separator + BEGIN + newline), body, Buffer.from(END + newline)])
}

export function removeSection(file: Buffer, section: Extract<Section, { kind: 'section' }>): Buffer {
  return Buffer.concat([file.subarray(0, section.start), file.subarray(section.end)])
}
