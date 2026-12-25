// 统一数据表格。
// 列：{key,label,width?,align?,mono?,ellip?,nowrap?,render?}。width 为百分比，配合 fixed 定宽；align 支持 'right'|'center'；
// ellip 在列宽内截断；nowrap 整格不换行；render(row) 优先，缺省取 row[key]，空值写「—」。
// 传 onRowClick 则整行可点，键盘可达；再传 rowHref 时首列包真实链接，左键走 onRowClick，中键和修饰键新开。
// embedded 为卡内裸表；缺省自带卡片外框，超宽时横向滚动。手机上每行自成一张卡片，外框隐去。
import { Table, TableBody, TableCell, TableHeader, TableRow, TableHead as UiTableHead } from '@/components/ui/table'
import { cn } from '@/lib/utils'
import Empty from './Empty.jsx'
import { SURFACE } from './surface.js'

// align → 工具类映射（left 为默认对齐，不落类）
const ALIGN_CLASS = { right: 'ta-right', center: 'ta-center' }

// 单个单元格内容：render 优先，否则 row[key]（?? 只兜 null/undefined，0/false 正常渲染）；
// 行首列在同时给出 onRowClick 与 rowHref 时包真实 <a class="cell-link">——左键转 onRowClick（开抽屉），
// 键盘聚焦与中键/修饰键新开由原生 a 提供（「点击行任意位置都在本页打开详情」，直链不与抽屉体验叠加）
function CellBody({ col, row, ci, onRowClick, rowHref }) {
  const body = col.render ? col.render(row) : (row?.[col.key] ?? '—')
  if (ci === 0 && typeof onRowClick === 'function' && typeof rowHref === 'function')
    return (
      <a
        className="cell-link"
        href={rowHref(row)}
        onClick={(e) => {
          if (e.button === 0 && !e.metaKey && !e.ctrlKey && onRowClick) {
            e.preventDefault()
            onRowClick(row)
          } else e.stopPropagation()
        }}
      >
        {body}
      </a>
    )
  return body
}

// 单行，分组表也用它
export function DataRow({ columns, row, onRowClick, rowHref }) {
  const clickable = typeof onRowClick === 'function'
  // 行级 aria-label：首列值为原始字符串/数字时以其命名（render 返回元素时省略，读屏改读行内文本）
  const v = columns.length ? row?.[columns[0].key] : undefined
  return (
    <TableRow
      className={cn('hover:bg-transparent', clickable && 'link')}
      {...(clickable
        ? {
            tabIndex: 0,
            role: 'link',
            'aria-label': typeof v === 'string' || typeof v === 'number' ? String(v) : undefined,
            onClick: () => onRowClick(row),
            onKeyDown: (e) => {
              // 行内交互子元素（cell-link、按钮等）自行处理按键：Enter 在链接上走原生导航，不触发行点击
              if (e.target.closest('a,button,input,select,textarea,summary')) return
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault()
                onRowClick(row)
              }
            },
          }
        : null)}
    >
      {columns.map((c, ci) => (
        <TableCell
          key={c.key}
          data-column={c.label ?? c.key}
          className={cn(c.mono && 'mono', c.ellip && 'ellipsis', c.nowrap && 'whitespace-nowrap', ALIGN_CLASS[c.align], 'first:pl-5 last:pr-5')}
        >
          <CellBody col={c} row={row} ci={ci} onRowClick={onRowClick} rowHref={rowHref} />
        </TableCell>
      ))}
    </TableRow>
  )
}

// 表头行，列宽经 colgroup 定
export function TableHead({ columns }) {
  return (
    <>
      <colgroup>
        {columns.map((c) => (
          <col key={c.key} style={c.width ? { width: c.width } : undefined} />
        ))}
      </colgroup>
      <TableHeader>
        <TableRow className="hover:bg-transparent">
          {columns.map((c) => (
            <UiTableHead key={c.key} scope="col" className={cn(ALIGN_CLASS[c.align], 'first:pl-5 last:pr-5')}>
              {c.label ?? c.key}
            </UiTableHead>
          ))}
        </TableRow>
      </TableHeader>
    </>
  )
}

export default function DataTable({ columns, rows, rowKey, onRowClick, rowHref, emptyText = '暂无数据', embedded = false, fixed = false }) {
  const table = (
    <Table className={fixed ? 'table-fixed' : undefined}>
      <TableHead columns={columns} />
      <TableBody>
        {rows.length === 0 ? (
          <TableRow className="border-0 hover:bg-transparent">
            <Empty as="td" colSpan={columns.length}>
              {emptyText}
            </Empty>
          </TableRow>
        ) : (
          rows.map((row, i) => <DataRow key={rowKey ? rowKey(row) : i} columns={columns} row={row} onRowClick={onRowClick} rowHref={rowHref} />)
        )}
      </TableBody>
    </Table>
  )
  return embedded ? table : <div className={cn('data-table', SURFACE, 'overflow-hidden')}>{table}</div>
}
