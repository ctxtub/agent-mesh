import { Button } from '@/components/ui/button'
import { startSignIn, useSignInExpired } from '../lib/sign-in.js'

// 登录过期、又没有自动跳去登录时显示：有没写完的内容、正在通话，或刚登录过仍然不行。
export default function SignedOutBar() {
  if (!useSignInExpired()) return null
  return (
    <div role="alert" className="flex flex-none items-center justify-center gap-3 border-b border-row-line bg-warn-bg px-4 py-2 text-ui text-warn">
      登录已过期
      <Button type="button" variant="outline" size="sm" onClick={() => startSignIn()}>
        重新登录
      </Button>
    </div>
  )
}
