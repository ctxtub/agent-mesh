// 右侧详情抽屉：内部为 shadcn Sheet，Esc、点遮罩和右上角的关闭都由它承担，打开期间锁定页面滚动；
// 关闭即卸载内容，不播退场动画，免得调用方先清空内容造成闪空。
// 用法：<Drawer open={bool} onClose={fn} head={<DrawerTitle …/>} label="读屏用的名字">内容</Drawer>，内容用 DetailKit.jsx 拼。
// 宽度只有两档：默认 --drawer-w，带多列表格的加 wide；手机上铺满整屏。
import { CloseIcon } from '@/components/icons/Navigation.jsx'
import { Button } from '@/components/ui/button'
import { Sheet, SheetClose, SheetContent, SheetTitle } from '@/components/ui/sheet'
import { cn } from '@/lib/utils'
import { useMobileLayout } from '../hooks/useMobileLayout.js'
import MobileBack from './MobileBack.jsx'

export default function Drawer({ open, onClose, label, head, wide = false, children }) {
  const mobile = useMobileLayout()
  return (
    <Sheet open={Boolean(open)} onOpenChange={(next) => !next && onClose()}>
      <SheetContent
        side="right"
        showCloseButton={false}
        aria-label={label}
        aria-describedby={undefined}
        data-mobile-fullscreen={mobile || undefined}
        className={cn(
          'drawer inset-y-2 right-2 h-auto max-w-[calc(100vw-16px)] gap-0 overflow-hidden rounded-2xl border-l-0 bg-card p-0 shadow-sheet ring-1 ring-hairline-strong data-[state=closed]:animate-none data-[state=open]:duration-300 sm:max-w-[calc(100vw-16px)]',
          wide ? 'w-(--drawer-w-wide)' : 'w-(--drawer-w)',
        )}
      >
        <div className="drawer-head">
          {mobile && <MobileBack onClick={onClose} />}
          {head}
          <SheetTitle className="sr-only">{label ?? '详情'}</SheetTitle>
          {!mobile && (
            <SheetClose asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className="nav-control -mr-1.5 shrink-0 rounded-lg text-muted-foreground hover:text-foreground"
                aria-label="关闭"
              >
                <CloseIcon />
              </Button>
            </SheetClose>
          )}
        </div>
        <div className="drawer-body">{children}</div>
      </SheetContent>
    </Sheet>
  )
}
