import type { RpcPeer } from '@agent-mesh/sdk'
import { createVoiceService } from './browser.ts'
import { createLiveService, type LiveDeps } from './session.ts'

/**
 * 只向守护发送开通、工具、台账与记录请求，音频不进入 IPC。
 * 网页语音和其他语音端共用同一个 Live 服务（`live`），同一时间只有一通电话。
 */
export function createVoiceBridge(
  peer: () => Pick<RpcPeer, 'request'> | null,
  upstream = globalThis.WebSocket,
  log: (entry: Record<string, unknown>) => void = (entry) => console.info(JSON.stringify(entry)),
) {
  function request<K extends 'open' | 'tool' | 'board' | 'record'>(op: K, args: Record<string, unknown>) {
    const client = peer()
    if (!client) throw new Error('Mesh 守护未连接')
    return client.request('command', { method: `assistant.voice.${op}`, args }, op === 'board' ? 5000 : 60000) as ReturnType<LiveDeps[K]>
  }
  const deps: LiveDeps = {
    WebSocket: upstream,
    open: () => request('open', {}),
    tool: (callId, name, args) => request('tool', { callId, name, args }),
    board: (callId) => request('board', { callId }),
    record: (record) => request('record', { ...record }),
    log,
  }
  const live = createLiveService(deps)
  return { ...createVoiceService({ ...deps, live }), live }
}
