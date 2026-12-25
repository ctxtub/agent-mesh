// provenance: synthetic — 失败判定测试夹具（假 Jev 与判定端口），
// 供 tests/failure-judge.test.mjs 与宿主专属用例共用。

import { FAILURE_CAUSES } from '../../packages/collab/dispatch/lib/failure-judge.js'
import { createDecisionClient } from '../../packages/collab/dispatch/lib/scheduler.js'
import { QuotaManager } from '../../packages/collab/models/lib/quota.js'

export const DECISION = { endpoint: 'https://jev.example/decisions', model: 'typesafe/jev-1.14', apiKey: 'test-key', timeoutMs: 1000 }

// 假 Jev：总是把 cause 判成 cause()，并记录请求。
export function fakeJev(cause, resetAt = 'none') {
  const calls = []
  const fetch = async (_url, init) => {
    const body = JSON.parse(init.body)
    calls.push(body)
    const picked = typeof cause === 'function' ? cause(body) : cause
    const probabilities = Object.fromEntries(FAILURE_CAUSES.map((c) => [c, c === picked ? 0.9 : 0.025]))
    const answers = { cause: { type: 'choice', choice: picked, confidence: 0.9, probabilities } }
    if (body.questions.resetAt) answers.resetAt = { type: 'choice', choice: resetAt, probabilities: {} }
    return { ok: true, status: 200, text: async () => JSON.stringify({ answers, model: 'typesafe/jev-1.14', usage: null }) }
  }
  return { fetch, calls }
}

export const GEMINI = ['gemini-4-argon-high', 'gemini-4-argon-low']
export const catalog = [
  { id: GEMINI[0], default: true, quotaScope: { categories: ['Gemini Models'] } },
  { id: GEMINI[1], quotaScope: { categories: ['Gemini Models'] } },
  { id: 'claude-x', quotaScope: { categories: ['Claude'] } },
  { id: 'swe-2', quotaScope: { free: true } },
]
export const week = (at) => ({
  type: 'subscription',
  windows: [
    { category: 'Gemini Models', window: 'weekly', remainingPercent: 0, resetAt: at },
    { category: 'Claude', window: 'weekly', remainingPercent: 50, resetAt: at + 1000 },
  ],
})

export function ports(fetch, { quota = new QuotaManager(), allowance = null, now } = {}) {
  return {
    quota,
    client: createDecisionClient(DECISION, fetch),
    modelsFor: () => catalog,
    currentQuota: async () => ({ status: 'healthy', allowance }),
    refreshQuota: async () => ({ status: 'healthy', allowance }),
    ...(now ? { now } : {}),
  }
}
export const input = (extra = {}) => ({ ref: 'cloud/alpha', model: GEMINI[0], message: 'Individual quota reached. Resets in 158h', hostError: null, ...extra })
