// 通用分页条：右对齐一行「共 N 条 ‹ 1 2 … 9 › 每页 [20▾]」。
// more=true 表示还有未拉取的数据：总数显示「N+」，最后一页的「下一页」仍可点（由页面负责续拉）。
// 外壳用 shadcn Pagination，页码为 Button，每页条数为 Select；页码与条数计算在 pager-model.js。
import { ChevronLeft, ChevronRight } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Pagination, PaginationContent, PaginationItem } from '@/components/ui/pagination'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { PAGE_SIZES, pageCount, pageItems, totalText } from '../lib/pager-model.js'

export default function Pager({ total, more = false, page, size, pages: explicitPages, onPage, onSize }) {
  const pages = explicitPages ?? pageCount(total, size)
  if (explicitPages ? pages <= 1 : total === 0 && !more) return null
  const showTotal = typeof total === 'number' && Number.isFinite(total)
  return (
    <Pagination aria-label="分页" className="mx-0 mt-3 justify-end text-ui text-muted-foreground">
      <PaginationContent className="flex-wrap justify-end">
        {showTotal ? <PaginationItem className="mr-2 tabular-nums">{totalText(total, more)}</PaginationItem> : null}
        <PaginationItem>
          <Button type="button" variant="ghost" size="icon-sm" aria-label="上一页" disabled={page <= 1} onClick={() => onPage(page - 1)}>
            <ChevronLeft />
          </Button>
        </PaginationItem>
        {pageItems(page, pages).map((p, i) =>
          p === 'gap' ? (
            // biome-ignore lint/suspicious/noArrayIndexKey: 省略号位置固定
            <PaginationItem key={`gap${i}`} className="min-w-5 text-center">
              …
            </PaginationItem>
          ) : (
            <PaginationItem key={p}>
              <Button
                type="button"
                variant={p === page ? 'outline' : 'ghost'}
                size="icon-sm"
                className={p === page ? 'font-semibold text-foreground tabular-nums' : 'tabular-nums'}
                aria-current={p === page ? 'page' : undefined}
                onClick={() => onPage(p)}
              >
                {p}
              </Button>
            </PaginationItem>
          ),
        )}
        <PaginationItem>
          <Button type="button" variant="ghost" size="icon-sm" aria-label="下一页" disabled={page >= pages && !more} onClick={() => onPage(page + 1)}>
            <ChevronRight />
          </Button>
        </PaginationItem>
        {onSize ? (
          <PaginationItem className="ml-2 flex items-center gap-1.5">
            <span>每页</span>
            <Select value={String(size)} onValueChange={(v) => onSize(Number(v))}>
              <SelectTrigger size="sm" aria-label="每页条数" className="w-[4.5rem]">
                <SelectValue />
              </SelectTrigger>
              <SelectContent position="popper">
                {PAGE_SIZES.map((n) => (
                  <SelectItem key={n} value={String(n)}>
                    {n}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </PaginationItem>
        ) : null}
      </PaginationContent>
    </Pagination>
  )
}
