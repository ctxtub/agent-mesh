/**
 * 媒体类型判定与扩展名→MIME 映射。
 * 边界：零 I/O、零仓库内依赖；纯字符串与纯表查询。
 */
const EXT_MIME: Record<string, string> = {
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.json': 'application/json',
  '.csv': 'text/csv',
  '.html': 'text/html',
  '.yaml': 'application/yaml',
  '.yml': 'application/yaml',
  '.xml': 'application/xml',
  '.sh': 'text/x-shellscript',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
}

/**
 * 判定媒体类型可按文本读取：text/* 全族、常见结构化 MIME 与 +json/+xml 后缀。
 * 副作用：无。失败方式：不抛错；非字符串或不在名单返回 false。
 */
export const isTextMedia = (type: unknown): boolean =>
  typeof type === 'string' &&
  (type.startsWith('text/') ||
    ['application/json', 'application/xml', 'application/yaml', 'application/x-yaml'].includes(type) ||
    type.endsWith('+json') ||
    type.endsWith('+xml'))

/**
 * 取路径小写扩展名（含点）；最后一个路径段无扩展名时返回空串。
 * 副作用：无。失败方式：不抛错。
 */
const extOf = (path: string): string => {
  const dot = path.lastIndexOf('.')
  const slash = path.lastIndexOf('/')
  return dot > slash ? path.slice(dot).toLowerCase() : ''
}

/**
 * 按扩展名推断 MIME；未登记一律 'application/octet-stream'。
 * 副作用：无。失败方式：不抛错。
 */
export const mimeFor = (path: string): string => EXT_MIME[extOf(path)] ?? 'application/octet-stream'
