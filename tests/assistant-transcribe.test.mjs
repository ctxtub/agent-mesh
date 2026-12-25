// provenance: synthetic — 假转写接口。响应形状取自 2026-12-25 用合成语音对 whisper-1 的一次真实调用：
// 正常说话 no_speech_prob 0.04，三秒静音 0.70 且编出一句话。
import assert from 'node:assert/strict'
import test from 'node:test'
import { transcriber, transcriptionSection } from '../packages/assistant/assistant/lib/io/transcribe.js'
import { validateAutomation } from './config.mjs'

const KEY = 'synthetic-transcription-key'
const CONFIG = { apiKey: 'env:SPEECH', baseUrl: 'https://speech.invalid/v1', model: 'whisper-1' }
const audio = { data: Buffer.from('OggS'), name: 'voice.ogg', type: 'audio/ogg' }
const answer = (text, ...probs) => Response.json({ text, segments: probs.map((no_speech_prob) => ({ text, no_speech_prob })) })
const run = (fetch, { env = { SPEECH: KEY }, signal = new AbortController().signal } = {}) => transcriber(CONFIG, { env, signal, fetch })(audio)

test('按 OpenAI 兼容接口上传音频，返回去掉首尾空白的文字', async () => {
  let seen
  assert.equal(await run(async (url, init) => ((seen = { url, ...init }), answer(' 你好 ', 0.04))), '你好')
  assert.equal(seen.url, 'https://speech.invalid/v1/audio/transcriptions')
  assert.equal(seen.headers.authorization, `Bearer ${KEY}`)
  const { file, ...fields } = Object.fromEntries(seen.body)
  assert.deepEqual(fields, { model: 'whisper-1', language: 'zh', response_format: 'verbose_json' })
  assert.deepEqual([file.name, file.type, await file.text()], ['voice.ogg', 'audio/ogg', 'OggS'])
})

test('每一段都没人说话才算空；没有给概率时照收', async () => {
  assert.equal(await run(async () => answer('请不吝点赞', 0.7)), '')
  assert.equal(await run(async () => answer('前半没声后半有', 0.9, 0.1)), '前半没声后半有')
  assert.equal(await run(async () => Response.json({ text: '只有文字' })), '只有文字')
})

test('出错时说明原因、不带密钥、不重试；取消后不再请求', async () => {
  let calls = 0
  const count = (response) => async () => (calls++, response())
  await assert.rejects(run(count(() => new Response(`bad ${KEY}`, { status: 401 }))), (e) => /HTTP 401/.test(e.message) && !e.message.includes(KEY))
  await assert.rejects(run(count(() => Response.json({ error: 'x' }))), /没有返回文字/)
  assert.equal(calls, 2)
  await assert.rejects(
    run(
      count(() => answer('x')),
      { env: {} },
    ),
    /密钥不可用/,
  )
  await assert.rejects(
    run(
      async (_url, { signal }) => {
        calls++
        signal.throwIfAborted()
      },
      { signal: AbortSignal.abort(new Error('closing')) },
    ),
    /closing/,
  )
  assert.equal(calls, 3)
})

test('报错里只有状态码和固定说法，不带接口返回的内容', async () => {
  const said = '合同金额三万'
  for (const [respond, expected] of [
    [() => new Response(said), '语音转写接口没有返回文字'],
    [() => new Response(`{"text":"${said}`), '语音转写接口没有返回文字'],
    [() => Response.json([said]), '语音转写接口没有返回文字'],
    [() => new Response(said, { status: 500 }), '语音转写接口 HTTP 500'],
    [
      () => {
        throw Error(said)
      },
      '语音转写接口连接失败',
    ],
  ])
    await assert.rejects(
      run(async () => respond()),
      { message: expected },
    )
})

test('超时后再问一次，两次都没回应才算失败', async (t) => {
  // 超时信号不保持进程运行，测试里留一个定时器。
  const alive = setInterval(() => {}, 1000)
  t.after(() => clearInterval(alive))
  const real = AbortSignal.timeout
  t.mock.method(AbortSignal, 'timeout', () => real.call(AbortSignal, 5))
  const hang = (_url, { signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)))
  let calls = 0
  assert.equal(await run((...args) => (++calls === 1 ? hang(...args) : answer('第二次'))), '第二次')
  calls = 0
  await assert.rejects(
    run((...args) => (calls++, hang(...args))),
    /没有回应，问了 2 次/,
  )
  assert.equal(calls, 2)
})

test('配置：密钥只收引用，地址必填且须是 https，模型缺省 whisper-1', () => {
  const parse = (transcription) => validateAutomation({ enabled: true, assistant: { transcription } }, { role: 'primary' }).assistant.transcription
  assert.deepEqual(parse({ apiKey: 'env:SPEECH', baseUrl: 'https://speech.invalid/v1' }), {
    apiKey: 'env:SPEECH',
    baseUrl: 'https://speech.invalid/v1',
    model: 'whisper-1',
  })
  assert.equal(parse({ apiKey: 'envfile:/tmp/a.env#K', baseUrl: 'https://speech.invalid/v1/' }).baseUrl, 'https://speech.invalid/v1')
  for (const input of [
    null,
    {},
    { apiKey: 'env:SPEECH' },
    { apiKey: 'plain-secret', baseUrl: 'https://speech.invalid' },
    { apiKey: 'env:SPEECH', baseUrl: 'http://speech.invalid' },
    { apiKey: 'env:SPEECH', baseUrl: 'https://speech.invalid', model: '' },
    { apiKey: 'env:SPEECH', baseUrl: 'https://speech.invalid', extra: 1 },
  ])
    assert.throws(
      () => parse(input),
      (e) => e.code === -32602 && !e.message.includes('plain-secret'),
    )
  assert.deepEqual(transcriptionSection.secrets({ apiKey: 'env:SPEECH' }), [{ field: 'apiKey', value: 'env:SPEECH' }])
})

test('主动回复先推哪个渠道：只能写配置了的渠道', () => {
  const wechat = { enabled: true, baseUrl: 'https://example.invalid', accountId: 'a', ownerUserId: 'owner', token: 'env:T' }
  const parse = (assistant) => validateAutomation({ enabled: true, assistant }, { role: 'primary' }).assistant
  assert.equal(parse({ push: 'wechat', channels: { wechat } }).push, 'wechat')
  assert.equal('push' in parse({ channels: { wechat } }), false)
  for (const assistant of [{ push: 'wechat' }, { push: 'feishu', channels: { wechat } }, { push: 1, channels: { wechat } }, { push: '', channels: { wechat } }])
    assert.throws(() => parse(assistant), /automation\.assistant\.push must name a channel/)
})
