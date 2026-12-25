export const MOBILE_QUERY = '(width < 768px)'

export function masterDetailPane(mobile, selection) {
  if (!mobile) return 'both'
  return selection ? 'detail' : 'list'
}

export function masterDetailListHash(hash) {
  const [path, query] = hash.split('?')
  if (path.startsWith('#/tasks/')) return query ? `#/tasks?${query}` : '#/tasks'
  if (path === '#/mcps') return '#/mcps'
  if (path === '#/skills') {
    const params = new URLSearchParams(query)
    params.delete('skill')
    params.delete('tab')
    return params.size ? `#/skills?${params}` : '#/skills'
  }
  return hash
}
