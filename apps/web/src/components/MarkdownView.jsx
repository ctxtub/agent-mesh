// 简版 Markdown 渲染，不引入依赖，覆盖控制台详情文本够用的语法子集——
// #/##/### 标题、**粗**、*斜*、`行内码`、``` 围栏代码块、- 无序 / 1. 有序列表（支持至少一层嵌套与缩进续行）、
// [文字](URL) 链接、> 引用、--- 分隔线、段落与换行。
// 解析在 lib/markdown-parser.js。

import { parseMarkdown } from '../lib/markdown-parser.js'

export default function MarkdownView({ text }) {
  const blocks = parseMarkdown(text)
  if (blocks.length === 0) return null
  return (
    <div className="md-view">
      {blocks.map((html, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: 块序列由同一段文本整体解析得出，没有独立身份，文本变化时整体重建。
        // biome-ignore lint/security/noDangerouslySetInnerHtml: parseMarkdown 先对全文转义 & < > " '，链接只放行 http(s)/mailto/站内路径。
        <div key={i} dangerouslySetInnerHTML={{ __html: html }} />
      ))}
    </div>
  )
}
