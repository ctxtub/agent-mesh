// provenance: synthetic — 回环渠道实例，形态对齐真实渠道插件：收发、本人过滤、按消息编号持久去重。
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** 进程内的对端服务：跨守护重启存活，投递与发出记录由测试读取。 */
export function createLoopbackServer() {
  const listeners = new Set()
  const sent = []
  return {
    sent,
    listeners,
    connect(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    deliver(message) {
      for (const listener of listeners) listener(message)
    },
    record: (entry) => void sent.push(entry),
  }
}

export function createLoopbackChannel(config, deps, server) {
  const path = join(deps.stateDir, 'loopback.json')
  let seen = []
  try {
    seen = JSON.parse(readFileSync(path, 'utf8')).seenMessageIds
  } catch (error) {
    if (error.code !== 'ENOENT') deps.report(new Error('回环渠道状态读取失败。'))
  }
  let disconnect
  let lastInboundAt
  const receive = ({ id, from, text }) => {
    if (from !== config.owner || seen.includes(id)) return
    seen = [...seen, id].slice(-500)
    mkdirSync(deps.stateDir, { recursive: true, mode: 0o700 })
    writeFileSync(path, JSON.stringify({ seenMessageIds: seen }), { mode: 0o600 })
    lastInboundAt = deps.now()
    deps.onMessage({ text, channel: { kind: 'loopback', ref: from, messageId: id } })
  }
  return {
    kind: 'loopback',
    start() {
      disconnect ??= server.connect(receive)
    },
    async close() {
      disconnect?.()
      disconnect = undefined
    },
    async send(to, text) {
      server.record({ type: 'text', ref: to.ref, replyTo: to.messageId, text })
    },
    async typing(to, on) {
      server.record({ type: 'typing', ref: to.ref, on })
    },
    async sendFile(to, file) {
      server.record({ type: 'file', ref: to.ref, path: file })
    },
    status() {
      return { kind: 'loopback', enabled: true, state: disconnect ? 'connected' : 'stopped', lastInboundAt }
    },
  }
}
