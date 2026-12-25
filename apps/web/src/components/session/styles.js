// 等宽输出块（工具输出 / diff / 思考全文 / 错误）：浅底圆角 + 极细内描边，限高内部滚动
export const OUTPUT =
  'mt-1.5 mb-1 max-h-80 overflow-auto rounded-lg bg-code px-3 py-2 font-mono text-ui-caption leading-relaxed whitespace-pre-wrap break-words text-foreground ring-1 ring-row-line ring-inset [overflow-wrap:anywhere]'
// 卡片内的 pre（审批输入 / 失败说明）：覆盖全局 pre 面板描边，统一成浅底圆角块
export const PRE = 'm-0 mt-2 rounded-lg border-0 bg-code px-3 py-2 font-mono text-ui-caption whitespace-pre-wrap ring-1 ring-row-line ring-inset'
// 原生 details 摘要行：去掉浏览器三角与全局 summary 的链接色/下划线
export const SUMMARY = 'list-none cursor-pointer select-none hover:no-underline [&::-webkit-details-marker]:hidden'
