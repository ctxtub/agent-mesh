import assert from 'node:assert/strict'
import test from 'node:test'
import { parseMarkdown } from '../apps/web/src/lib/markdown-parser.js'

test('MarkdownView / markdown-parser: nested list and continuation line parsing (R5)', () => {
  // 1. 有序列表内嵌无序列表
  {
    const md = '1. 第一项\n   - 子项 A\n   - 子项 B\n2. 第二项'
    const html = parseMarkdown(md).join('')
    assert.equal(html, '<ol><li>第一项<ul><li>子项 A</li><li>子项 B</li></ul></li><li>第二项</li></ol>')
  }

  // 2. 无序列表内嵌有序列表
  {
    const md = '- 待办\n  1. 步骤一\n  2. 步骤二\n- 结束'
    const html = parseMarkdown(md).join('')
    assert.equal(html, '<ul><li>待办<ol><li>步骤一</li><li>步骤二</li></ol></li><li>结束</li></ul>')
  }

  // 3. 列表项缩进续行
  {
    const md = '1. 第一条说明\n   这是第一条的缩进续行内容\n2. 第二条'
    const html = parseMarkdown(md).join('')
    assert.equal(html, '<ol><li>第一条说明<br>这是第一条的缩进续行内容</li><li>第二条</li></ol>')
  }

  // 4. 子列表项缩进续行
  {
    const md = '1. 主项\n   - 子任务\n     子任务补充说明第二行\n2. 结束项'
    const html = parseMarkdown(md).join('')
    assert.equal(html, '<ol><li>主项<ul><li>子任务<br>子任务补充说明第二行</li></ul></li><li>结束项</li></ol>')
  }

  // 5. 格式转义与行内标记在嵌套列表中正常工作
  {
    const md = '1. **加粗项**\n   - 行内代码 `console.log(1)` 与 & 转义\n2. 普通项'
    const html = parseMarkdown(md).join('')
    assert.equal(html, '<ol><li><strong>加粗项</strong><ul><li>行内代码 <code>console.log(1)</code> 与 &amp; 转义</li></ul></li><li>普通项</li></ol>')
  }
})

test('有序列表中间隔着别的内容时，后半截接着编号', () => {
  assert.equal(
    parseMarkdown('1. 先停\n\n说明一句\n\n2. 再起\n3. 复查').join(''),
    '<ol><li>先停</li></ol><p>说明一句</p><ol start="2"><li>再起</li><li>复查</li></ol>',
  )
})

test('裸网址显示成链接，已有链接、行内代码和句末标点不受影响', () => {
  const a = (url, label = url) => `<a href="${url}" target="_blank" rel="noreferrer">${label}</a>`
  const cases = [
    ['见 https://x.com/a/status/1。', `见 ${a('https://x.com/a/status/1')}。`],
    ['https://example.com/?q=1&b=2, 然后', `${a('https://example.com/?q=1&amp;b=2')}, 然后`],
    ['（https://example.com/a）', `（${a('https://example.com/a')}）`],
    ['[原文](https://example.com/b)', a('https://example.com/b', '原文')],
    ['[https://example.com/c](https://example.com/c)', a('https://example.com/c')],
    ['`curl https://example.com/d`', '<code>curl https://example.com/d</code>'],
    ['"https://example.com/e"', `&quot;${a('https://example.com/e')}&quot;`],
    ['<https://example.com/f>', `&lt;${a('https://example.com/f')}&gt;`],
  ]
  for (const [md, html] of cases) assert.equal(parseMarkdown(md).join(''), `<p>${html}</p>`, md)
})
