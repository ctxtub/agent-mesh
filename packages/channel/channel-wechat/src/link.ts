// 轮询和退避移植自 DSH，改编自 @xmanrui/dsh-im 5.10.0
// src/channels/weixin/weixin-runtime.mjs (MIT License, Copyright (c) 2026 xmanrui)
import { setTimeout as delay } from 'node:timers/promises'
import type { ChannelDeps, ChannelStatus } from '@agent-mesh/contracts/assistant-channel'
import { type createWeixinApi, orderWeixinMessages, WeixinApiError, type WeixinMessage, weixinMessageId } from './api.ts'
import type { createWechatStore } from './store.ts'

export interface WechatConfig {
  baseUrl: string
  accountId: string
  ownerUserId: string
  token: string
}

const EXPIRED = '微信令牌失效，需要重新登录 iLink'
const POLL_FAILING_AFTER_MS = 5 * 60_000

export function createWechatLink(
  config: WechatConfig,
  deps: ChannelDeps,
  api: ReturnType<typeof createWeixinApi>,
  store: ReturnType<typeof createWechatStore>,
  prepare: (message: WeixinMessage, id: string, signal: AbortSignal, receivedAt: number) => Promise<() => void>,
  wait = (ms: number, signal: AbortSignal) => delay(ms, undefined, { signal }),
) {
  const session = { baseUrl: config.baseUrl, token: config.token }
  let controller: AbortController | undefined
  let loop: Promise<void> | undefined
  let connected = false
  let pollError: string | undefined
  let sendError: string | undefined
  let alerted = false

  function report(error: unknown) {
    try {
      deps.report(error instanceof WeixinApiError ? error : new Error('微信渠道处理失败。'))
    } catch {
      // 诊断回调不能中断轮询。
    }
  }

  function expired(error: unknown) {
    if (!(error instanceof WeixinApiError) || error.code !== 'stale-token') return false
    pollError = EXPIRED
    controller?.abort()
    if (!alerted) {
      alerted = true
      try {
        deps.alert(EXPIRED)
      } catch {
        report(new Error())
      }
    }
    return true
  }

  function status(): ChannelStatus {
    const lastError = pollError ?? sendError
    const at = store.state.lastInboundAt
    return {
      kind: 'wechat',
      enabled: true,
      state: !controller ? 'stopped' : lastError ? 'error' : connected ? 'connected' : 'connecting',
      ...(at !== null ? { lastInboundAt: at } : {}),
      ...(controller && lastError ? { lastError } : {}),
    }
  }

  async function accept(message: WeixinMessage, signal: AbortSignal, receivedAt: number) {
    if (!message || message.message_type === 2 || message.group_id || message.from_user_id !== config.ownerUserId) return
    const id = weixinMessageId(message)
    const state = store.state
    if (!id || state.seenMessageIds.includes(id) || !Array.isArray(message.item_list)) return
    const now = deps.now()
    // 下载中关停时不写入已读 ID，重启后仍可用旧游标取回。交付前先持久化去重键和回复上下文。
    const deliver = await prepare(message, id, signal, receivedAt)
    if (signal.aborted) return
    const sent = Number(message.create_time_ms)
    const context = typeof message.context_token === 'string' ? message.context_token.trim() : ''
    await store.update({
      contextToken: context || state.contextToken,
      seenMessageIds: [...state.seenMessageIds, id],
      lastInboundAt: Math.max(state.lastInboundAt ?? 0, sent > 0 && sent <= now ? sent : now),
    })
    if (context) sendError = undefined
    try {
      deliver()
    } catch (error) {
      if (!signal.aborted) report(error)
    }
  }

  async function run(signal: AbortSignal) {
    try {
      await api.notifyStart({ ...session, signal })
      connected = true
    } catch (error) {
      if (signal.aborted || expired(error)) return
      report(error)
    }

    let failures = 0
    let firstFailureAt: number | undefined
    while (!signal.aborted) {
      try {
        const reply = await api.getUpdates({ ...session, signal, getUpdatesBuf: store.state.getUpdatesBuf })
        if (signal.aborted) return
        connected = true
        alerted = false
        const receivedAt = deps.now()
        for (const message of orderWeixinMessages(reply.msgs)) {
          await accept(message, signal, receivedAt)
          if (signal.aborted) return
        }
        const buf = reply.get_updates_buf
        if (typeof buf === 'string' && buf && buf !== store.state.getUpdatesBuf) await store.update({ getUpdatesBuf: buf })
        if (signal.aborted) return
        pollError = undefined
        failures = 0
        firstFailureAt = undefined
      } catch (error) {
        if (signal.aborted || expired(error)) return
        report(error)
        firstFailureAt ??= deps.now()
        if (deps.now() - firstFailureAt >= POLL_FAILING_AFTER_MS) {
          pollError = error instanceof WeixinApiError ? error.message : '微信渠道状态写入失败。'
        }
        await wait(Math.min(2000 * 2 ** failures++, 10_000), signal)
      }
    }
  }

  return {
    status,
    report,
    expired,
    get signal() {
      return controller?.signal
    },
    sent() {
      sendError = undefined
    },
    failed(error: WeixinApiError) {
      if (!expired(error)) sendError = error.message
    },
    start() {
      if (controller) return
      controller = new AbortController()
      connected = false
      pollError = undefined
      sendError = undefined
      const { signal } = controller
      loop = run(signal).catch((error) => {
        if (!signal.aborted) {
          pollError = '微信轮询意外停止。'
          report(error)
        }
      })
    },
    async close() {
      if (!controller) return
      const stopping = controller
      stopping.abort()
      await loop
      try {
        await api.notifyStop(session)
      } catch (error) {
        report(error)
      }
      if (controller === stopping) controller = undefined
    },
  }
}
