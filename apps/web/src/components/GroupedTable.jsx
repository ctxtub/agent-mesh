// 分组表：一套表头承接多个可折叠的分组，行与 DataTable 同一写法。
// groups：{key, head, rows, collapsed, onToggle}，收起的组只留分组行；全部为空时只出现一次空态。
import { Fragment } from 'react'
import { Table, TableBody, TableCell, TableRow } from '@/components/ui/table'
import { cn } from '@/lib/utils'
import { DataRow, TableHead } from './DataTable.jsx'
import Empty from './Empty.jsx'
import { SURFACE } from './surface.js'

export default function GroupedTable({ columns, groups, rowKey, emptyText, className }) {
  const span = columns.length
  return (
    <div className={cn('data-table', SURFACE, className)}>
      <Table className="table-fixed">
        <TableHead columns={columns} />
        <TableBody>
          {groups.map((g) => (
            <Fragment key={g.key}>
              <TableRow
                className="grp-row clickable hover:bg-transparent"
                onClick={g.onToggle}
                tabIndex={0}
                aria-expanded={!g.collapsed}
                onKeyDown={(e) => {
                  if (e.key !== 'Enter' && e.key !== ' ') return
                  e.preventDefault()
                  g.onToggle()
                }}
              >
                <TableCell colSpan={span} className="px-5">
                  {g.head}
                </TableCell>
              </TableRow>
              {g.collapsed ? null : g.rows.map((row) => <DataRow key={rowKey(row)} columns={columns} row={row} />)}
            </Fragment>
          ))}
          {groups.length === 0 ? (
            <TableRow className="border-0 hover:bg-transparent">
              <Empty as="td" colSpan={span}>
                {emptyText}
              </Empty>
            </TableRow>
          ) : null}
        </TableBody>
      </Table>
    </div>
  )
}
