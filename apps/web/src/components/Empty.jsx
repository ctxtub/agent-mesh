import { Inbox } from 'lucide-react'

// 空态：居中的浅底圆形图标 + 一句短文案；表格空行用 as="td" 并透传 colSpan。
export default function Empty({ as: Tag = 'p', children, ...rest }) {
  return (
    <Tag className="empty" {...rest}>
      <span
        className="empty-art mx-auto mb-3 grid size-10 place-items-center rounded-full bg-muted text-subtle ring-1 ring-hairline ring-inset"
        aria-hidden="true"
      >
        <Inbox className="size-[18px]" strokeWidth={1.8} />
      </span>
      <span className="block text-ui text-muted-foreground">{children}</span>
    </Tag>
  )
}
