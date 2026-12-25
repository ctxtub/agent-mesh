// OAuth MCP 登录面板：开始登录 → 用户本人在浏览器打开授权链接并同意 → 把跳转后的地址贴回来完成。
import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import CopyBtn from '../../components/CopyBtn.jsx'
import { fmtTime } from '../../lib/format.js'
import { mcpLogin, safeAuthorizationUrl } from './mcp-login.js'

export default function McpLogin({ name, status }) {
  const [pending, setPending] = useState(null)
  const [pasted, setPasted] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [done, setDone] = useState('')

  const run = async (body, onOk) => {
    setBusy(true)
    setError('')
    try {
      onOk(await mcpLogin(body))
    } catch (e) {
      setError(e?.message ?? String(e))
    } finally {
      setBusy(false)
    }
  }
  const begin = () =>
    run({ name }, (r) => {
      setDone('')
      setPasted('')
      setPending({ url: safeAuthorizationUrl(r.authorizationUrl), redirectUri: r.redirectUri, expiresAt: r.expiresAt })
    })
  const complete = () =>
    run({ name, complete: pasted.trim() }, (r) => {
      setPending(null)
      setPasted('')
      setDone(r.status === 'connected' ? '登录完成，令牌已保存在主节点' : `登录状态：${r.status}`)
    })

  return (
    <div className="grid gap-2">
      {!pending && (
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" variant="outline" disabled={busy} onClick={begin}>
            {status === 'connected' ? '重新登录' : '登录'}
          </Button>
          {done && <span className="text-ui-caption text-ok">{done}</span>}
        </div>
      )}
      {pending && (
        <div className="grid gap-2 rounded-md border border-line p-3 text-ui-caption">
          <div>
            1. 在浏览器打开授权链接并同意（{fmtTime(pending.expiresAt)} 前有效）：
            {pending.url ? (
              <span className="ml-1 inline-flex items-center gap-3">
                <a href={pending.url} target="_blank" rel="noopener noreferrer" className="inline-link">
                  打开授权页
                </a>
                <CopyBtn text={pending.url} label="复制链接" />
              </span>
            ) : (
              <span className="ml-1 text-bad">授权链接不是 https，已拦下</span>
            )}
          </div>
          <div>2. 同意后浏览器会跳到 {pending.redirectUri}（页面打不开是正常的），把地址栏里的完整地址贴到这里：</div>
          <div className="flex gap-2">
            <Input
              className="h-8 text-ui-caption"
              value={pasted}
              placeholder={`${pending.redirectUri}?code=…&state=…`}
              onChange={(e) => setPasted(e.target.value)}
            />
            <Button size="sm" disabled={busy || !pasted.trim()} onClick={complete}>
              完成登录
            </Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => setPending(null)}>
              取消
            </Button>
          </div>
        </div>
      )}
      {error && <div className="notice error">{error}</div>}
    </div>
  )
}
