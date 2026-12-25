// provenance: synthetic — 移植 DSH 的脚本化语音用例，使用假时钟、假上游与隔离状态。
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  audioChunk,
  buildSetup,
  functionResponse,
  IN_MIME,
  LIVE_WS_URI,
  liveUrl,
  makeRedactor,
  parseServerFrame,
  textInput,
  toLiveDeclarations,
  wireModel,
} from '../../../packages/channel/voice-gemini/lib/wire.js'

describe('live-wire 上行报文', () => {
  it('buildSetup 带齐字段，且不含会被 1007 关闭的字段', () => {
    const tools = toLiveDeclarations([{ name: 'work_create', description: '派活', parameters: { type: 'object', properties: { title: { type: 'string' } } } }])
    const { setup } = buildSetup({ model: 'gemini-live-1', voice: 'Aoede', instructions: '你好', silenceMs: 1500, tools })
    assert.equal(setup.model, 'models/gemini-live-1')
    assert.deepEqual(setup.generationConfig.responseModalities, ['AUDIO'])
    assert.equal(setup.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName, 'Aoede')
    assert.equal(setup.systemInstruction.parts[0].text, '你好')
    assert.deepEqual(setup.inputAudioTranscription, {})
    assert.deepEqual(setup.outputAudioTranscription, {})
    assert.deepEqual(setup.sessionResumption, {})
    assert.deepEqual(setup.contextWindowCompression, { slidingWindow: {} })
    assert.deepEqual(setup.realtimeInputConfig.automaticActivityDetection, { silenceDurationMs: 1500, prefixPaddingMs: 300 })
    assert.equal(setup.tools.length, 1)
    assert.equal(setup.tools[0].functionDeclarations.length, 1)
    assert.equal('toolConfig' in setup, false)
    assert.equal('behavior' in setup.tools[0], false)
    const json = JSON.stringify(setup)
    assert.doesNotMatch(json, /sensitivity/i)
    assert.equal(json.includes('"TEXT"'), false)
  })

  it('wireModel 只加一次 models/ 前缀', () => {
    assert.equal(wireModel('m'), 'models/m')
    assert.equal(wireModel('models/m'), 'models/m')
  })

  it('没有工具时 setup 不带 tools', () => {
    assert.equal('tools' in buildSetup({ model: 'm', voice: 'v', instructions: 'x', silenceMs: 1 }).setup, false)
  })

  it('工具声明从主会话的工具定义转来：NON_BLOCKING、类型大写、保留 enum / required / items，丢掉不认的字段', () => {
    const decls = toLiveDeclarations([
      {
        name: 'schedule_edit',
        description: '改定时',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: { type: 'string', description: '任务号' },
            action: { type: 'string', enum: ['update', 'delete'] },
            days: { type: 'array', items: { type: 'integer' } },
            active: { type: 'boolean', default: true },
          },
          required: ['id'],
        },
      },
      { name: 'work_list', description: '清单', parameters: { type: 'object', properties: {} } },
    ])
    assert.deepEqual(decls, [
      {
        name: 'schedule_edit',
        behavior: 'NON_BLOCKING',
        description: '改定时',
        parameters: {
          type: 'OBJECT',
          properties: {
            id: { type: 'STRING', description: '任务号' },
            action: { type: 'STRING', enum: ['update', 'delete'] },
            days: { type: 'ARRAY', items: { type: 'INTEGER' } },
            active: { type: 'BOOLEAN' },
          },
          required: ['id'],
        },
      },
      { name: 'work_list', behavior: 'NON_BLOCKING', description: '清单' },
    ])
  })

  it('Hindsight 工具声明保留可空联合与映射参数的 JSON Schema', () => {
    const parameters = {
      type: 'object',
      properties: {
        content: { type: 'string' },
        tags: { anyOf: [{ type: 'array', items: { type: 'string' } }, { type: 'null' }] },
        metadata: { anyOf: [{ type: 'object', additionalProperties: { type: 'string' } }, { type: 'null' }] },
      },
      required: ['content'],
    }
    const tools = toLiveDeclarations([{ name: 'mcp__hindsight__retain', description: '记住', parameters }])
    const { setup } = buildSetup({ model: 'gemini-live-1', voice: 'Aoede', tools })
    assert.deepEqual(setup.tools[0].functionDeclarations, [
      {
        name: 'mcp__hindsight__retain',
        description: '记住',
        behavior: 'NON_BLOCKING',
        parametersJsonSchema: parameters,
      },
    ])
  })

  it('音频、文本、工具应答帧的形状；工具结果等模型说完再说，不必特意说的只让它知道', () => {
    assert.deepEqual(audioChunk('QUJD'), { realtimeInput: { audio: { mimeType: IN_MIME, data: 'QUJD' } } })
    assert.deepEqual(textInput('hi'), { realtimeInput: { text: 'hi' } })
    assert.equal('turnComplete' in textInput('hi').realtimeInput, false)
    assert.deepEqual(functionResponse('c1', 'work_create', '好'), {
      toolResponse: { functionResponses: [{ id: 'c1', response: { result: '好' }, scheduling: 'WHEN_IDLE', name: 'work_create' }] },
    })
    assert.equal(functionResponse('c1', 'work_create', '好', true).toolResponse.functionResponses[0].scheduling, 'SILENT')
  })

  it('key 只出现在 URL 里', () => {
    assert.equal(liveUrl('K-123456'), `${LIVE_WS_URI}?key=K-123456`)
  })
})

describe('live-wire 下行解析', () => {
  it('把一帧拆成浏览器帧和内部帧', () => {
    assert.deepEqual(parseServerFrame({ setupComplete: {} }), [{ type: 'setup_complete' }])
    assert.deepEqual(
      parseServerFrame({
        serverContent: {
          // 开口前的一两个全零采样不算声音
          modelTurn: {
            parts: [{ inlineData: { data: 'AAAAAA==' } }, { inlineData: { data: 'AAABAAIAAwA=', mimeType: 'audio/pcm;rate=24000' } }, { text: '忽略' }],
          },
          interrupted: true,
          turnComplete: true,
        },
        inputTranscription: { text: '你好' },
        outputTranscription: { text: '在的' },
      }),
      [
        { type: 'interrupted' },
        { type: 'audio', data: 'AAABAAIAAwA=' },
        { type: 'in_text', text: '你好' },
        { type: 'out_text', text: '在的' },
        { type: 'turn_complete' },
      ],
    )
    assert.deepEqual(
      parseServerFrame({
        toolCall: {
          functionCalls: [
            { id: 'x', name: 'work_create', args: { title: 't' } },
            { id: 'y', name: 'work_list' },
          ],
        },
      }),
      [
        {
          type: 'tool_call',
          calls: [
            { id: 'x', name: 'work_create', args: { title: 't' } },
            { id: 'y', name: 'work_list', args: {} },
          ],
        },
      ],
    )
    assert.deepEqual(parseServerFrame({ toolCallCancellation: { ids: ['x'] } }), [{ type: 'tool_cancelled', ids: ['x'] }])
    assert.deepEqual(parseServerFrame({ goAway: { timeLeft: '10s' } }), [{ type: 'go_away', timeLeft: '10s' }])
    assert.deepEqual(parseServerFrame({ voiceActivity: { type: 'ACTIVITY_START', audioOffset: '1.2s' } }), [{ type: 'user_talking' }])
    assert.deepEqual(parseServerFrame({ voiceActivity: { type: 'ACTIVITY_END', audioOffset: '3.4s' } }), [{ type: 'user_done' }])
    assert.deepEqual(parseServerFrame({ error: { message: 'boom', code: 400 } }), [{ type: 'error', message: 'boom', code: 400 }])
  })

  it('转写放在 serverContent 里也认；垃圾输入不抛错、不认识的字段丢弃', () => {
    assert.deepEqual(parseServerFrame({ serverContent: { outputTranscription: { text: 'x' } } }), [{ type: 'out_text', text: 'x' }])
    assert.deepEqual(parseServerFrame(null), [])
    assert.deepEqual(parseServerFrame('str'), [])
    assert.deepEqual(parseServerFrame({ usageMetadata: { totalTokenCount: 1 }, sessionResumptionUpdate: {} }), [])
  })
})

describe('makeRedactor', () => {
  it('把 key 换成 ***，太短的忽略，多个 secret 都换', () => {
    const redact = makeRedactor('AIzaSyKEY-0001', 'short', 'SECOND-secret')
    assert.equal(redact('connect wss://x?key=AIzaSyKEY-0001 failed; SECOND-secret'), 'connect wss://x?key=*** failed; ***')
    assert.equal(redact('short stays'), 'short stays')
    assert.equal(makeRedactor()('anything'), 'anything')
    assert.equal(redact(undefined), '')
  })
})
