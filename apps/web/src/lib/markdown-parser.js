// 简版 Markdown 纯函数解析器（零依赖，Node 与前端共用）
// 支持 #/##/###/#### 标题、**粗**、*斜*、`行内码`、``` 围栏代码块、
// 有序/无序列表（支持至少一层嵌套与缩进续行）、> 引用、--- 分隔线、表格、段落与换行。

const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')

const link = (url, label) => `<a href="${url}" target="_blank" rel="noreferrer">${label}</a>`
// 裸网址：已经在链接或行内代码里的跳过，到空白、引号、括号或中文标点为止，句末的英文标点不算
const BARE_URL = /(<a .*?<\/a>|<code>.*?<\/code>)|https?:\/\/(?:(?!&(?:lt|gt|quot|#39);)[^\s<>"'()（）[\]，。；：、！？“”])+(?<![.,;:!?*])/g

export function inline(s) {
  return s
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\*([^*]+)\*/g, '<em>$1</em>')
    .replace(/\[([^\]]+)\]\(([^()\s]+)\)/g, (_m, label, url) => (/^(https?:\/\/|mailto:|\/|#)/i.test(url) ? link(url, label) : label))
    .replace(BARE_URL, (m, tagged) => (tagged ? m : link(m, m)))
}

function parseList(lines, startIndex) {
  const firstLine = lines[startIndex]
  const isOrdered = /^\d+\.\s+/.test(firstLine)
  const topTag = isOrdered ? 'ol' : 'ul'
  const topBulletRe = isOrdered ? /^\d+\.\s+(.*)$/ : /^[-*]\s+(.*)$/

  const items = []
  let currentItem = null
  let currentSub = null
  let currentSubItem = null

  let i = startIndex
  while (i < lines.length) {
    const rawLine = lines[i]

    if (/^\s*$/.test(rawLine)) {
      let nextIdx = i + 1
      while (nextIdx < lines.length && /^\s*$/.test(lines[nextIdx])) {
        nextIdx++
      }
      if (nextIdx >= lines.length) {
        i = nextIdx
        break
      }
      const nextLine = lines[nextIdx]
      if (/^(```|#{1,4}\s|&gt;|-{3,}\s*$|\|)/.test(nextLine)) {
        break
      }
      if (/^\s{2,}/.test(nextLine) || /^\d+\.\s+/.test(nextLine) || /^[-*]\s+/.test(nextLine)) {
        i = nextIdx
        continue
      }
      break
    }

    const topMatch = rawLine.match(topBulletRe)
    if (topMatch) {
      currentItem = { text: topMatch[1], continuations: [], subLists: [] }
      items.push(currentItem)
      currentSub = null
      currentSubItem = null
      i++
      continue
    }

    if (/^(\d+\.\s+|[-*]\s+)/.test(rawLine)) {
      break
    }

    const indentMatch = rawLine.match(/^([ \t]{2,})(.*)$/)
    if (indentMatch) {
      const content = indentMatch[2]
      const subUlMatch = content.match(/^[-*]\s+(.*)$/)
      const subOlMatch = content.match(/^\d+\.\s+(.*)$/)
      if (subUlMatch || subOlMatch) {
        const subTag = subUlMatch ? 'ul' : 'ol'
        const subText = subUlMatch ? subUlMatch[1] : subOlMatch[1]
        if (!currentSub || currentSub.tag !== subTag) {
          currentSub = { tag: subTag, items: [] }
          if (currentItem) {
            currentItem.subLists.push(currentSub)
          }
        }
        currentSubItem = { text: subText, continuations: [] }
        currentSub.items.push(currentSubItem)
        i++
        continue
      }

      if (currentSubItem) {
        currentSubItem.continuations.push(content.trim())
      } else if (currentItem) {
        currentItem.continuations.push(content.trim())
      }
      i++
      continue
    }

    if (/^(```|#{1,4}\s|&gt;|-{3,}\s*$|\|)/.test(rawLine)) {
      break
    }

    if (currentSubItem) {
      currentSubItem.continuations.push(rawLine.trim())
      i++
      continue
    } else if (currentItem) {
      currentItem.continuations.push(rawLine.trim())
      i++
      continue
    }

    break
  }

  const formatItem = (item) => {
    let html = inline(item.text)
    if (item.continuations.length) {
      html += `<br>${item.continuations.map(inline).join('<br>')}`
    }
    if (item.subLists?.length) {
      for (const sub of item.subLists) {
        html += `<${sub.tag}>${sub.items.map((si) => `<li>${formatItem(si)}</li>`).join('')}</${sub.tag}>`
      }
    }
    return html
  }

  // 列表中间隔了别的内容时，后半截从原来的编号接着数
  const first = isOrdered ? Number.parseInt(firstLine, 10) : 1
  const html = `<${topTag}${first === 1 ? '' : ` start="${first}"`}>${items.map((it) => `<li>${formatItem(it)}</li>`).join('')}</${topTag}>`
  return { html, nextIndex: i }
}

function blockLines(text) {
  const lines = text.split('\n')
  const out = []
  const BLOCK_START = /^(```|#{1,4}\s|&gt;|[-*]\s|\d+\.\s|-{3,}\s*$|\|)/
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    if (/^```/.test(line)) {
      const buf = []
      for (i++; i < lines.length && !/^```/.test(lines[i]); i++) buf.push(lines[i])
      i++
      out.push(`<pre><code>${buf.join('\n')}</code></pre>`)
      continue
    }
    if (line.startsWith('|')) {
      const rows = []
      for (; i < lines.length && lines[i].startsWith('|'); i++) rows.push(lines[i])
      if (rows.length >= 2) {
        const parseCells = (r) =>
          r
            .split('|')
            .slice(1, -1)
            .map((c) => c.trim())
        const headerCells = parseCells(rows[0])
        const hasSep = /^\|?\s*:?-+:?\s*(\||\s*$)/.test(rows[1])
        const dataRows = hasSep ? rows.slice(2) : rows.slice(1)
        const thHtml = headerCells.map((c) => `<th>${inline(c)}</th>`).join('')
        const trHtml = dataRows
          .map(
            (r) =>
              `<tr>${parseCells(r)
                .map((c) => `<td>${inline(c)}</td>`)
                .join('')}</tr>`,
          )
          .join('')
        out.push(`<table><thead><tr>${thHtml}</tr></thead><tbody>${trHtml}</tbody></table>`)
      } else {
        out.push(`<p>${inline(rows[0])}</p>`)
      }
      continue
    }
    const h = line.match(/^(#{1,4})\s+(.*)$/)
    if (h) {
      out.push(`<h${h[1].length}>${inline(h[2])}</h${h[1].length}>`)
      i++
      continue
    }
    if (/^-{3,}\s*$/.test(line)) {
      out.push('<hr>')
      i++
      continue
    }
    if (/^&gt;/.test(line)) {
      const buf = []
      for (; i < lines.length && /^&gt;/.test(lines[i]); i++) buf.push(lines[i].replace(/^&gt;\s?/, ''))
      out.push(`<blockquote><p>${buf.map(inline).join('<br>')}</p></blockquote>`)
      continue
    }
    if (/^[-*]\s+/.test(line) || /^\d+\.\s+/.test(line)) {
      const { html, nextIndex } = parseList(lines, i)
      out.push(html)
      i = nextIndex
      continue
    }
    if (/^\s*$/.test(line)) {
      i++
      continue
    }
    const buf = []
    for (; i < lines.length && !/^\s*$/.test(lines[i]) && !BLOCK_START.test(lines[i]); i++) buf.push(lines[i])
    out.push(`<p>${buf.map(inline).join('<br>')}</p>`)
  }
  return out
}

export function parseMarkdown(text) {
  return blockLines(esc(String(text ?? '')))
}
