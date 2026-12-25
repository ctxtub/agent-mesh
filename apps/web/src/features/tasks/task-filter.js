// Hash query helpers keep task IDs in the path and preserve unrelated parameters.
// day 只认 '24h'（告警区「近 24 小时失败」深链），其他值一律归一为空。
export function readTaskFilter(hash) {
  const query = new URLSearchParams(hash.split('?')[1] || '')
  return {
    chip: ['working', 'completed', 'failed'].includes(query.get('filter')) ? query.get('filter') : 'all',
    day: query.get('day') === '24h' ? '24h' : '',
  }
}

export function taskFilterQuery(hash, filter) {
  const query = new URLSearchParams(hash.split('?')[1] || '')
  for (const [key, value] of Object.entries({
    filter: filter.chip === 'all' ? '' : filter.chip,
    day: filter.day,
  })) {
    if (value) query.set(key, value)
    else query.delete(key)
  }
  return query.size ? `?${query}` : ''
}
