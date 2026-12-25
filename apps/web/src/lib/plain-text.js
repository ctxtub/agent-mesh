/** 去掉 Markdown 标记，压成一行，用于摘要、通知和折叠时露出的开头。 */
export function plainText(text) {
  return String(text || '')
    .replace(/^[ \t]*(?:`{3,}|~{3,})[^\n]*$/gm, '')
    .replace(/^[ \t]*(?:[-*_][ \t]*){3,}$/gm, '')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^[ \t]*(?:>[ \t]*)+/gm, '')
    .replace(/^[ \t]*(?:#{1,6}[ \t]+|[-+*][ \t]+|\d+\.[ \t]+)/gm, '')
    .replace(/\*\*|__|~~|`/g, '')
    .replace(/([*_])([^\s*_][^*_]*?)\1/g, '$2')
    .replace(/\s+/g, ' ')
    .trim()
}
