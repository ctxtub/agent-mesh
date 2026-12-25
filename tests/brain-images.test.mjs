import assert from 'node:assert/strict'
import { existsSync, readdirSync, rmSync, truncateSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { DshBrain } from '../packages/assistant/brain/lib/engine.js'
import { fakeGemini } from './fixtures/fake-gemini.mjs'
import { fakeLlm } from './fixtures/fake-llm.mjs'
import { png } from './helpers/png.mjs'
import { tmpRoot } from './helpers.mjs'

const KEY = 'test-key-0123456789'
async function setup(t, script, { model = {}, serve = fakeLlm, turnTimeoutMs = 20000 } = {}) {
  const dir = tmpRoot()
  const llm = await serve(script)
  t.after(() => llm.close())
  const errors = []
  const open = async (overrides = {}) => {
    const brain = new DshBrain({
      ctx: new Context(),
      root: join(dir, 'sessions'),
      imageRoot: join(dir, 'images'),
      signal: new AbortController().signal,
      apiKey: () => KEY,
      report: (e) => errors.push(e.message),
      config: {
        model: {
          ...{ provider: 'mesh', api: 'openai-completions', baseUrl: llm.baseUrl, id: 'm1', reasoning: false, images: true },
          ...{ contextWindow: 100000, maxTokens: 4000, apiKey: 'env:K' },
          ...model,
          ...overrides,
        },
        thinking: 'off',
        turnTimeoutMs,
      },
    })
    await brain.ready
    t.after(() => brain.dispose())
    return brain
  }
  let shade = 0
  const image = (name = `${shade}.png`, data = png([shade++ * 9, 40, 90])) => {
    const path = join(dir, name)
    writeFileSync(path, data)
    return path
  }
  const stored = () =>
    existsSync(join(dir, 'images', 'attachments'))
      ? readdirSync(join(dir, 'images', 'attachments'), { recursive: true, withFileTypes: true }).filter((f) => f.isFile())
      : []
  return { dir, llm, errors, open, image, stored, brain: await open() }
}
const turn = (brain, input, extra = {}) => brain.turn({ system: '你是助理', input, tools: [], signal: new AbortController().signal, ...extra })
const pictures = (request) => request.messages.flatMap((m) => (Array.isArray(m.content) ? m.content.filter((c) => c.type === 'image_url') : []))
const words = (request) => request.messages.map((m) => (typeof m.content === 'string' ? m.content : m.content.map((c) => c.text ?? '').join('\n'))).join('\n')

test('图片真的发给模型；追问和重启后还看得到，后台轮次看不到', async (t) => {
  const f = await setup(t, () => ({ text: '是红的' }))
  const path = f.image('om_1-红.png')
  assert.equal(await turn(f.brain, `这是什么颜色\n[图片] ${path}`, { images: [path] }), '是红的')
  const [sent] = pictures(f.llm.requests[0])
  assert.match(sent.image_url.url, /^data:image\/\w+;base64,/)
  assert.match(words(f.llm.requests[0]), /om_1-红\.png/)
  assert.doesNotMatch(words(f.llm.requests[0]), /imageNotice/)

  await turn(f.brain, '边上那个呢')
  assert.deepEqual(pictures(f.llm.requests.at(-1)), [sent])
  await turn(f.brain, '后台整理', { background: true })
  assert.equal(pictures(f.llm.requests.at(-1)).length, 0)

  await f.brain.dispose()
  rmSync(path)
  const again = await f.open()
  await turn(again, '再看一眼')
  assert.deepEqual(pictures(f.llm.requests.at(-1)), [sent])
  assert.equal(f.stored().length, 1)
  assert.deepEqual(f.errors, [])
})

test('看不了的图片只给路径并写明原因，其余照看，整轮不失败', async (t) => {
  const f = await setup(t, () => ({ text: '好' }))
  const good = f.image()
  const heic = f.image('a.heic', Buffer.from('\0\0\0\x18ftypheic'))
  const broken = f.image('b.png', png().subarray(0, 40))
  const huge = f.image('c.png')
  truncateSync(huge, 31 * 1024 * 1024)
  const gone = join(f.dir, '没有.png')
  assert.equal(await turn(f.brain, '看看', { images: [heic, broken, good, huge, gone] }), '好')
  const text = words(f.llm.requests[0])
  assert.equal(pictures(f.llm.requests[0]).length, 1)
  assert.ok(text.includes(`${heic}：格式不支持`))
  assert.ok(text.includes(`${broken}：读不出来`))
  assert.ok(text.includes(`${huge}：图片太大`))
  assert.ok(text.includes(`${gone}：读不出来`))
  assert.ok(!text.includes(`${good}：`))
  assert.deepEqual(f.errors, ['图片没能交给模型：INVALID_IMAGE', '图片没能交给模型：ENOENT'])
  assert.match(text, /照实告诉用户/)
})

test('配置写明模型不看图：不发图片，写明原因；以前发过的图也不再发', async (t) => {
  const f = await setup(t, () => ({ text: '好' }))
  const path = f.image()
  await turn(f.brain, '一', { images: [path] })
  await f.brain.dispose()
  const blind = await f.open({ images: false })
  await turn(blind, '二', { images: [f.image()] })
  assert.equal(pictures(f.llm.requests.at(-1)).length, 0)
  assert.match(words(f.llm.requests.at(-1)), /1\.png：当前模型不能看图/)
  await blind.dispose()
  await turn(await f.open(), '三')
  assert.equal(pictures(f.llm.requests.at(-1)).length, 1)
})

test('接口拒收图片：去掉图片重试并告诉模型没看到，之后的轮次不再失败', async (t) => {
  const f = await setup(t, (req) => (pictures(req).length ? { status: 400, message: 'this model does not support image input' } : { text: '没看到图' }))
  assert.equal(await turn(f.brain, '看看', { images: [f.image()] }), '没看到图')
  assert.equal(f.llm.requests.length, 2)
  assert.match(words(f.llm.requests[1]), /模型接口没有收下刚发来的图片/)
  assert.match(f.errors.join('\n'), /已去掉图片重试/)
  assert.equal(await turn(f.brain, '那算了'), '没看到图')
  assert.equal(f.llm.requests.length, 3)
  assert.equal(f.stored().length, 0)
})

test('只有新图被拒时，以前的图照旧看得到；和图片无关的失败不动图片', async (t) => {
  let limit = Infinity
  let status
  const f = await setup(t, (req) =>
    status ? { status, message: 'no such key' } : pictures(req).length > limit ? { status: 400, message: 'bad request' } : { text: '好' },
  )
  await turn(f.brain, '一', { images: [f.image()] })
  limit = 1
  await turn(f.brain, '二', { images: [f.image()] })
  assert.equal(pictures(f.llm.requests.at(-1)).length, 1)
  status = 401
  await assert.rejects(turn(f.brain, '三'), /no such key/)
  status = undefined
  await turn(f.brain, '四')
  assert.equal(pictures(f.llm.requests.at(-1)).length, 1)
})

test('存下的图片丢了：这一轮照样答完，刚发的图还看得到', async (t) => {
  const f = await setup(t, () => ({ text: '好' }))
  await turn(f.brain, '一', { images: [f.image()] })
  rmSync(join(f.dir, 'images'), { recursive: true })
  assert.equal(await turn(f.brain, '和这张比呢', { images: [f.image()] }), '好')
  assert.equal(pictures(f.llm.requests.at(-1)).length, 1)
  assert.match(words(f.llm.requests.at(-1)), /以前发来的图片现在读不到了/)
})

test('一轮最多九张；请求放不下时省略最早的，本轮的都在，省略掉的文件随即删掉', async (t) => {
  const f = await setup(t, () => ({ text: '好' }))
  for (const n of [4, 4, 4]) await turn(f.brain, '看', { images: Array.from({ length: n }, () => f.image()) })
  assert.equal(pictures(f.llm.requests.at(-1)).length, 12)
  await turn(f.brain, '再看', { images: Array.from({ length: 10 }, () => f.image()) })
  assert.equal(pictures(f.llm.requests.at(-1)).length, 9)
  assert.match(words(f.llm.requests.at(-1)), /21\.png：一次最多看 9 张/)
  assert.equal(f.stored().length, 9)
})

test('换新会话时接上历史里最近的图，旧会话的图片删掉', async (t) => {
  let overflow = false
  const f = await setup(t, () => (overflow ? { status: 400, message: 'maximum context length exceeded' } : { text: '好' }))
  const [old, recent] = [f.image(), f.image()]
  await turn(f.brain, '一', { images: [old] })
  await turn(f.brain, '二', { images: [recent] })
  overflow = true
  await assert.rejects(turn(f.brain, '三'))
  overflow = false
  await turn(f.brain, '四', { recoveryHistory: '<history>旧对话</history>', recoveryImages: [recent, join(f.dir, '早删了.png')] })
  assert.equal(pictures(f.llm.requests.at(-1)).length, 1)
  assert.match(words(f.llm.requests.at(-1)), /旧对话[\s\S]*对话记录里最近一次发来的图片/)
  assert.doesNotMatch(words(f.llm.requests.at(-1)), /imageNotice/)
  assert.equal(f.stored().length, 1)
})

test('压缩掉的对话里的图片随后删掉', async (t) => {
  const f = await setup(t, () => ({ text: '好' }))
  await turn(f.brain, `一${'很长的话'.repeat(4000)}`, { images: [f.image()] })
  for (let i = 0; i < 3; i++) await turn(f.brain, `第 ${i} 句${'很长的话'.repeat(3000)}`)
  assert.equal(f.stored().length, 1)
  assert.equal(await f.brain.compact(), true)
  assert.equal(f.stored().length, 0)
  assert.equal(await turn(f.brain, '还在吗'), '好')
})

const gemini = { serve: fakeGemini, model: { api: 'google-generative-ai' } }
const inline = (request) => request.contents.flatMap((c) => c.parts.filter((p) => p.inlineData))
const said = (request) => request.contents.flatMap((c) => c.parts.map((p) => p.text ?? '')).join('\n')

for (const [name, blocked] of [
  ['finishReason 是 SAFETY', { finish: 'SAFETY' }],
  ['finishReason 是 IMAGE_SAFETY，已经说了半句', { text: '这是', finish: 'IMAGE_SAFETY' }],
  ['promptFeedback 拦下', { block: 'PROHIBITED_CONTENT' }],
])
  test(`Gemini 拦下图片（${name}）：照实告诉模型，之后发文字和重启都正常`, async (t) => {
    const f = await setup(t, (req) => (inline(req).length ? blocked : { text: '好' }), gemini)
    const path = f.image()
    assert.equal(await turn(f.brain, '看看', { images: [path] }), '好')
    assert.equal(f.llm.requests.length, 2)
    assert.match(said(f.llm.requests[1]), /刚发来的图片被模型的内容审核拦下了/)
    assert.deepEqual(f.errors, ['带图片的请求没有成功，已去掉图片重试：PI_AI_ERROR（内容审核）'])
    assert.equal(await turn(f.brain, '那算了'), '好')
    await f.brain.dispose()
    assert.equal(await turn(await f.open(), '还在吗'), '好')
    assert.equal(f.llm.requests.length, 4)
    assert.equal(f.stored().length, 0)
  })

test('去掉图片还是被内容审核拦下：给出能告诉用户的原因，图片不留在会话里', async (t) => {
  let block = true
  const f = await setup(t, () => (block ? { finish: 'SAFETY' } : { text: '好' }), gemini)
  await assert.rejects(turn(f.brain, '看看', { images: [f.image()] }), { explain: /^模型的内容审核拦下了这条消息.*图片已从对话里去掉/ })
  await assert.rejects(turn(f.brain, '说说'), { explain: '模型的内容审核拦下了这条消息，没有给出回答。可以换个说法再试。' })
  block = false
  assert.equal(await turn(f.brain, '那算了'), '好')
  assert.equal(inline(f.llm.requests.at(-1)).length, 0)
})

test('调用工具之后才被拦下，图片同样去掉，工具不重做', async (t) => {
  let runs = 0
  const f = await setup(t, (req, n) => (n === 1 ? { tool: 'note', args: {} } : inline(req).length ? { finish: 'SAFETY' } : { text: '好' }), gemini)
  const note = { name: 'note', description: '记下', parameters: { type: 'object', properties: {} }, run: async () => ({ ok: ++runs }) }
  assert.equal(await turn(f.brain, '看看', { images: [f.image()], tools: [note] }), '好')
  assert.equal(runs, 1)
  assert.equal(await turn(f.brain, '再说'), '好')
  assert.equal(inline(f.llm.requests.at(-1)).length, 0)
})

test('接口报 500 又没提图片：重试用尽后去掉图片，之后的轮次和重启都正常', async (t) => {
  const f = await setup(t, (req) => (pictures(req).length ? { status: 500, message: 'internal error' } : { text: '好' }))
  assert.equal(await turn(f.brain, '看看', { images: [f.image()] }), '好')
  assert.equal(f.llm.requests.length, 5)
  assert.equal(await turn(f.brain, '那算了'), '好')
  await f.brain.dispose()
  assert.equal(await turn(await f.open(), '还在吗'), '好')
  assert.equal(f.llm.requests.length, 7)
})

test('图片超过接口的大小上限，被当成上下文溢出：去掉图片接着答，不换会话', async (t) => {
  const f = await setup(t, (req) =>
    pictures(req).length ? { status: 400, message: 'Request payload size exceeds the limit of 20971520 bytes.' } : { text: '好' },
  )
  await turn(f.brain, '一')
  assert.equal(await turn(f.brain, '看看', { images: [f.image()] }), '好')
  assert.equal(await turn(f.brain, '那算了'), '好')
  assert.equal(f.brain.status().rotations, undefined)
  await f.brain.dispose()
  assert.equal(await turn(await f.open(), '还在吗'), '好')
  assert.equal(pictures(f.llm.requests.at(-1)).length, 0)
})

test('带着新图超时：图片去掉并告诉用户，以前答过的图还在', async (t) => {
  let hang = false
  const f = await setup(t, () => (hang ? { hang: true } : { text: '好' }), { turnTimeoutMs: 1500 })
  await turn(f.brain, '一', { images: [f.image()] })
  hang = true
  await assert.rejects(turn(f.brain, '二', { images: [f.image()] }), { message: '助理大脑响应超时', explain: /图片已从对话里去掉，要看请重新发一次/ })
  hang = false
  await turn(f.brain, '三')
  assert.equal(pictures(f.llm.requests.at(-1)).length, 1)
})

test('密钥、限流和用户停止与图片无关：新图留着，下一轮还看得到', async (t) => {
  let step = { status: 401, message: 'no such key' }
  const f = await setup(t, () => step)
  await assert.rejects(turn(f.brain, '一', { images: [f.image()] }), { message: /no such key/, explain: undefined })
  step = { status: 429, message: 'insufficient_quota' }
  await assert.rejects(turn(f.brain, '二', { images: [f.image()] }), { explain: undefined })
  step = { hang: true }
  const stop = new AbortController()
  const stopped = turn(f.brain, '三', { images: [f.image()], signal: stop.signal, onPartial: () => stop.abort() })
  await assert.rejects(stopped, { explain: undefined })
  step = { text: '好' }
  await turn(f.brain, '四')
  assert.equal(pictures(f.llm.requests.at(-1)).length, 3)
  assert.deepEqual(f.errors, [])
})
