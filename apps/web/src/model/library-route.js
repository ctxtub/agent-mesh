// 技能页和 MCP 页的地址：#/skills?skill=<名称>&tab=<标签>、#/mcps?mcp=<名称>&tab=<标签>。
// 标签缺省或不认识时用第一个；没有名称就是列表页。
const route = (path, field, tabs) => {
  const known = (tab) => (tabs.includes(tab) ? tab : tabs[0])
  return {
    /** hash 里的查询参数 → 选中的名称和标签。 */
    read: (params) => ({ name: params.get(field) ?? '', tab: known(params.get('tab')) }),
    href: (name, tab) => (name ? `#/${path}?${field}=${encodeURIComponent(name)}&tab=${known(tab)}` : `#/${path}`),
  }
}

export const skillsRoute = route('skills', 'skill', ['doc', 'files', 'versions', 'dist'])
export const mcpsRoute = route('mcps', 'mcp', ['tools', 'conn', 'versions', 'dist', 'calls'])
