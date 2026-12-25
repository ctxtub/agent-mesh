/** 读命令的返回内容：版本记录和安装情况只在 details 为 true 时带上，它们常常比正文大几倍，平时用不到。 */
type Loose = Record<string, any>

export function brief(entry: Loose, details: unknown): Loose {
  if (details === true) return entry
  const { versions: _versions, distributions: _distributions, ...rest } = entry
  return rest
}

export function briefList(list: Loose, details: unknown): Loose {
  return Array.isArray(list?.items) ? { ...list, items: list.items.map((item: Loose) => brief(item, details)) } : list
}

/** 从节点读技能时文件内容随响应带回，其中的 SKILL.md 和 skillMd 是同一份，只留一份。 */
export function withoutRepeatedDoc(skill: Loose): Loose {
  return {
    ...skill,
    files: skill.files.map((file: Loose) => {
      if (file.content === undefined || file.content !== skill.skillMd) return file
      const { content: _content, ...rest } = file
      return rest
    }),
  }
}
