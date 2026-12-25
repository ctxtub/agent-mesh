import { Button } from '@/components/ui/button'
import { BackIcon } from './icons/Navigation.jsx'

export default function MobileBack({ onClick, label = '返回列表', title }) {
  return (
    <>
      <Button aria-label={label} size="icon" type="button" variant="ghost" className="mobile-back nav-control shrink-0" onClick={onClick}>
        <BackIcon />
      </Button>
      {title && <h2 className="m-0 min-w-0 truncate text-ui-title font-semibold">{title}</h2>}
    </>
  )
}
