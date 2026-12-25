// provenance: synthetic — 调度器测试夹具（假 Decisions 端点与调度器装配），
// 供 tests/dispatch-scheduler.test.mjs 与宿主专属调度用例共用。
import { AutoScheduler, createDecisionClient } from '../../packages/collab/dispatch/lib/scheduler.js'

export const DECISION = { endpoint: 'https://jev.example/decisions', model: 'typesafe/jev-1.14', apiKey: 'test-key', timeoutMs: 1000 }

// 假 Decisions 端点：记录每次请求；pick(name, question) 返回该题的选择（choice 选项名 / score 档位）。
export function fakeJev(pick = () => undefined) {
  const calls = []
  const fetch = async (url, init) => {
    const body = JSON.parse(init.body)
    calls.push({ url, headers: init.headers, body })
    const answers = {}
    for (const [name, q] of Object.entries(body.questions)) {
      const choice = pick(name, q, body) ?? (q.type === 'score' ? 1 : Object.keys(q.criteria)[0])
      if (q.type === 'score')
        answers[name] = {
          type: 'score',
          score: choice,
          probabilities: { 0: choice === 0 ? 0.8 : 0.1, 1: choice === 1 ? 0.8 : 0.1, 2: choice === 2 ? 0.8 : 0.1 },
        }
      else {
        const keys = Object.keys(q.criteria)
        const probabilities = Object.fromEntries(keys.map((k) => [k, k === choice ? 0.7 : 0.3 / Math.max(1, keys.length - 1)]))
        answers[name] = { type: 'choice', choice, confidence: 0.7, probabilities }
      }
    }
    return { ok: true, status: 200, text: async () => JSON.stringify({ answers, model: 'typesafe/jev-1.14', usage: { total_tokens: 10 } }) }
  }
  return { fetch, calls }
}

export const model = (id, extra = {}) => ({ id, modelKey: id, default: false, quotaScope: null, ...extra })

export function schedulerFixture({
  fetch,
  policy = {},
  policyVersion = null,
  agents = {},
  models = {},
  quotas = {},
  cooldowns = {},
  stats = {},
  skills = {},
  store,
} = {}) {
  const records = new Map()
  const s = new AutoScheduler({
    policy: () => ({ policy, version: policyVersion }),
    client: createDecisionClient(DECISION, fetch),
    store: store ?? { put: (_b, k, v) => records.set(k, structuredClone(v)), get: (_b, k) => records.get(k) },
    agentsInfo: (refs) => Object.fromEntries(refs.map((r) => [r, agents[r] ?? { online: true, modelSelection: true }])),
    skillsFor: async (ref) => skills[ref] ?? [],
    platformFor: (ref) => (ref.startsWith('mac/') ? 'darwin' : 'linux'),
    quotaFor: async (ref) => quotas[ref] ?? { status: 'unknown' },
    modelsFor: (ref) => models[ref] ?? [],
    cooldownFor: (ref, m) => cooldowns[m ? `${ref}/${m}` : ref] ?? null,
    stats7d: (ref) => stats[ref] ?? null,
  })
  return { s, records }
}
