import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { atomicWrite } from '@agent-mesh/infra/atomic-file'
import { privateDir } from '@agent-mesh/infra/private-dir'
import { type WechatState, wechatState } from './state.ts'

/** 只有轮询循环写状态，写入成功后再发布新游标。 */
export function createWechatStore(dir: string, report: (error: Error) => void) {
  const path = join(dir, 'wechat.json')
  let state = wechatState(null)
  try {
    state = wechatState(JSON.parse(readFileSync(path, 'utf8')))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') report(new Error('微信渠道状态读取失败。'))
  }
  return {
    get state() {
      return state
    },
    async update(patch: Partial<WechatState>) {
      const next = wechatState({ ...state, ...patch })
      try {
        privateDir(dir)
        await atomicWrite(path, JSON.stringify(next))
      } catch {
        throw new Error('微信渠道状态写入失败。')
      }
      state = next
    },
  }
}
