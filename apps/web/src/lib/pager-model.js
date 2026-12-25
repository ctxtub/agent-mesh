// 分页纯逻辑：页码序列、越界落位、总数文案、hash 参数读写。组件见 components/Pager.jsx。
export const PAGE_SIZES = [20, 50, 100]
const DEFAULT_SIZE = 20

export const pageCount = (total, size) => Math.max(1, Math.ceil(total / size))

// 当前页落到 [1, pages]；非法值按第 1 页
export const clampPage = (page, pages) => {
  const n = Number.parseInt(page, 10)
  if (!Number.isFinite(n) || n < 1) return 1
  return Math.min(n, pages)
}

// 页码序列：不超过 7 个页码时全列；否则首尾 + 当前页前后各 1，中间缺口用 'gap'（缺口仅一页时直接显示该页）
export function pageItems(page, pages) {
  if (pages <= 7) return Array.from({ length: pages }, (_, i) => i + 1)
  const keep = new Set([1, pages, page - 1, page, page + 1])
  if (page <= 3) for (const p of [2, 3, 4]) keep.add(p)
  if (page >= pages - 2) for (const p of [pages - 3, pages - 2, pages - 1]) keep.add(p)
  const list = [...keep].filter((p) => p >= 1 && p <= pages).sort((a, b) => a - b)
  const out = []
  for (const p of list) {
    const prev = out.at(-1)
    if (typeof prev === 'number' && p - prev === 2) out.push(prev + 1)
    else if (typeof prev === 'number' && p - prev > 2) out.push('gap')
    out.push(p)
  }
  return out
}

// 「共 N 条」；还有未拉取的数据时「共 N+ 条」
export const totalText = (total, more) => `共 ${total}${more ? '+' : ''} 条`

// 从 hash 查询参数读 page/size；size 只认 20/50/100
export function readPager(params) {
  const size = Number.parseInt(params.get('size') ?? '', 10)
  const page = Number.parseInt(params.get('page') ?? '', 10)
  return { page: Number.isFinite(page) && page >= 1 ? page : 1, size: PAGE_SIZES.includes(size) ? size : DEFAULT_SIZE }
}

// 在现有 params 上写入 page/size（默认值不写，保持地址干净）；返回新的 URLSearchParams
export function writePager(params, { page, size }) {
  const next = new URLSearchParams(params)
  if (page === undefined || page <= 1) next.delete('page')
  else next.set('page', String(page))
  if (size === undefined || size === DEFAULT_SIZE) next.delete('size')
  else next.set('size', String(size))
  return next
}

// 切出当前页（page 已落位）
export const slicePage = (list, page, size) => list.slice((page - 1) * size, page * size)
