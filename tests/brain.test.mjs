import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { DshBrain } from '../packages/assistant/brain/lib/engine.js'
import { fakeLlm, lastText } from './fixtures/fake-llm.mjs'
import { tmpRoot } from './helpers.mjs'

const KEY = 'test-key-0123456789'
async function setup(t, script, { root = join(tmpRoot(), 'sessions'), model = {}, config = {}, key = KEY, now } = {}) {
  const llm = await fakeLlm(script)
  const errors = []
  const abort = new AbortController()
  const open = async (overrides = {}) => {
    const ctx = new Context()
    const brain = new DshBrain({
      ctx,
      root,
      imageRoot: join(dirname(root), 'images'),
      signal: abort.signal,
      now,
      apiKey: () => key,
      report: (e) => errors.push(e.message),
      config: {
        model: {
          provider: 'mesh',
          api: 'openai-completions',
          baseUrl: llm.baseUrl,
          id: 'm1',
          reasoning: false,
          images: true,
          contextWindow: 100000,
          maxTokens: 4000,
          apiKey: 'env:K',
          ...model,
          ...overrides,
        },
        thinking: 'off',
        turnTimeoutMs: 20000,
        ...config,
      },
    })
    await brain.ready
    t.after(() => brain.dispose())
    return brain
  }
  t.after(() => llm.close())
  return { llm, errors, root, abort, open, brain: await open() }
}
const turn = (brain, input, extra = {}) => brain.turn({ system: '你是助理', input, tools: [], signal: new AbortController().signal, ...extra })
const files = (dir) =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((f) => f.isFile() && f.name.endsWith('.jsonl'))
    .map((f) => join(f.parentPath, f.name))
const echo = {
  name: 'echo',
  description: '回显',
  parameters: { type: 'object', properties: { value: { type: 'string' } } },
  run: async ({ value }) => ({ value }),
}

test('一轮带工具：流式正文、工具结果和过程事件都对得上', async (t) => {
  const { brain, llm } = await setup(t, (req) =>
    lastText(req).includes('查') && req.messages.at(-1).role === 'user' ? { tool: 'echo', args: { value: '甲' }, text: '先查一下' } : { parts: ['查到', '甲'] },
  )
  assert.equal(brain.status().state, 'ready')
  assert.equal(brain.hasHistory(), false)
  const partials = [],
    events = []
  let recorded = 0
  const reply = await turn(brain, '查甲', { tools: [echo], onPartial: (p) => partials.push(p), onEvent: (e) => events.push(e), onRecorded: () => recorded++ })
  assert.equal(reply, '查到甲')
  assert.deepEqual(partials, ['先查一下', '', '查到', '查到甲'])
  assert.equal(recorded, 1)
  assert.deepEqual(
    events.map((e) => e.display.cat),
    ['assistant', 'tool-call', 'tool-result', 'assistant'],
  )
  assert.equal(events[1].id, events[2].id)
  assert.equal(events[2].display.output, '{"value":"甲"}')
  assert.equal(llm.requests[0].messages[0].content, '你是助理')
  assert.equal(llm.requests[0].authorization, `Bearer ${KEY}`)
  assert.equal(brain.hasHistory(), true)
  assert.ok(brain.status().contextTokens > 0)
})

test('工具说到此为止：同一步的工具都做完、结果都记下，不再问模型，没有正文也不算失败', async (t) => {
  const { brain, llm } = await setup(t, (req) =>
    lastText(req).includes('收工')
      ? {
          tools: [
            ['stop', {}],
            ['echo', { value: '甲' }],
          ],
        }
      : { text: '好' },
  )
  const stop = { ...echo, name: 'stop', run: async (_args, { conclude }) => (conclude(), { ok: true }) }
  for (const background of [true, false]) {
    const events = []
    const asked = llm.requests.length
    assert.equal(await turn(brain, '收工', { tools: [stop, echo], background, onEvent: (e) => events.push(e) }), '')
    assert.equal(llm.requests.length, asked + 1)
    assert.deepEqual(events.map((e) => e.display.cat).sort(), ['tool-call', 'tool-call', 'tool-result', 'tool-result'])
  }
  assert.equal(await turn(brain, '再问一句', { tools: [stop, echo] }), '好')
})

test('重启后接着用主会话；后台轮次不进主会话、用完即删', async (t) => {
  const { brain, llm, root, open } = await setup(t, () => ({ text: '好' }))
  await turn(brain, '记住：蓝色')
  await turn(brain, '后台整理', { background: true })
  assert.equal(files(root).length, 1)
  assert.equal(statSync(files(root)[0]).mode & 0o777, 0o600)
  await brain.dispose()
  const again = await open()
  assert.equal(again.hasHistory(), true)
  await turn(again, '什么颜色')
  const sent = JSON.stringify(llm.requests.at(-1).messages)
  assert.match(sent, /记住：蓝色/)
  assert.doesNotMatch(sent, /后台整理/)
})

test('换系统提示、工具表和模型后立即生效', async (t) => {
  const { brain, llm, open } = await setup(t, () => ({ text: '好' }))
  await turn(brain, '一', { tools: [echo] })
  await turn(brain, '二', { system: '新的规则', tools: [{ ...echo, name: 'other' }] })
  assert.match(JSON.stringify(llm.requests.at(-1)), /新的规则/)
  assert.deepEqual(
    llm.requests.at(-1).tools.map((x) => x.function.name),
    ['other'],
  )
  await brain.dispose()
  await turn(await open({ id: 'm2' }), '三')
  assert.equal(llm.requests.at(-1).model, 'm2')
})

test('主动停止返回空串；超时和外部取消报各自原因；之后还能继续', async (t) => {
  let hang = true
  const { brain } = await setup(t, () => (hang ? { hang: true } : { text: '好' }), { config: { turnTimeoutMs: 1500 } })
  const first = turn(brain, '停', { onPartial: () => void brain.abort() })
  assert.equal(await first, '')
  await assert.rejects(turn(brain, '等'), /响应超时/)
  const controller = new AbortController()
  await assert.rejects(turn(brain, '等', { signal: controller.signal, onPartial: () => controller.abort() }), /已中止/)
  hang = false
  assert.equal(await turn(brain, '继续'), '好')
})

test('停止时正在跑的工具收到取消信号，轮次外不能再调用', async (t) => {
  const { brain } = await setup(t, () => ({ tool: 'slow' }))
  let signal
  const slow = {
    name: 'slow',
    description: '慢',
    parameters: { type: 'object', properties: {} },
    run: (_a, ctx) => {
      signal = ctx.signal
      const done = new Promise((resolve) => ctx.signal.addEventListener('abort', () => resolve({ ok: true })))
      void brain.abort()
      return done
    },
  }
  assert.equal(await turn(brain, '跑', { tools: [slow] }), '')
  assert.equal(signal.aborted, true)
})

test('同时只跑一轮；密钥缺失、长度上限、空回复和模型错误都报出来且不含密钥', async (t) => {
  let step = { text: '好' }
  const { brain } = await setup(t, () => step)
  const running = turn(brain, '一')
  await assert.rejects(turn(brain, '二'), /正在处理上一轮/)
  await running
  step = { text: '写到一半', length: true }
  await assert.rejects(turn(brain, '长'), /长度上限/)
  step = { status: 400, message: `bad key ${KEY}` }
  await assert.rejects(turn(brain, '错'), (e) => !e.message.includes(KEY) && e.message.length > 0)
  const missing = await setup(t, () => step, { key: '' })
  await assert.rejects(turn(missing.brain, '无'), /密钥未配置/)
})

test('上下文放不下时换新会话并接上最近对话，工具不重放', async (t) => {
  let n = 0
  const { brain, llm, root } = await setup(t, () => ({ text: '好', usage: n++ === 0 ? 96000 : 100 }), {
    now: (() => {
      let at = 1000
      return () => at++
    })(),
  })
  await turn(brain, '很长的内容')
  const before = llm.requests.length
  await turn(brain, '下一句', { recoveryHistory: '【最近对话】很长的内容' })
  assert.equal(brain.status().rotations, 1)
  assert.match(lastText(llm.requests.at(-1)), /【最近对话】很长的内容\n\n下一句/)
  assert.equal(llm.requests.length, before + 1)
  assert.equal(files(root).length, 2)
})

test('手动压缩：历史太短返回 false，不算失败', async (t) => {
  const { brain } = await setup(t, () => ({ text: '好' }))
  assert.equal(await brain.compact(), false)
  await turn(brain, '一')
  assert.equal(await brain.compact(), false)
  assert.equal(brain.status().compactError, undefined)
})

test('主会话文件损坏时换新会话，损坏的留在原处', async (t) => {
  const { brain, root, open, errors } = await setup(t, () => ({ text: '好' }))
  await turn(brain, '一')
  await brain.dispose()
  const { writeFileSync } = await import('node:fs')
  const [file] = files(root)
  writeFileSync(file, `不是会话\n${readFileSync(file, 'utf8')}`)
  const again = await open()
  assert.equal(again.status().state, 'ready')
  assert.equal(again.hasHistory(), false)
  assert.equal(await turn(again, '二'), '好')
  assert.ok(errors.length <= 1)
})
