// 任务转录：契约、二进制附件、JSONL 日志、截断。

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { appendFileSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { crc32 } from 'node:zlib'
import { driverCapabilities } from '@agent-mesh/contracts/driver'
import { normalizeTranscriptEvent, TRANSCRIPT_DEFAULTS } from '@agent-mesh/contracts/transcript'
import { provide } from '@agent-mesh/host'
import { S } from '@agent-mesh/kernel/a2a'
import { uid } from '@agent-mesh/kernel/crypto'
import { sanitize, truncateUtf8 } from '@agent-mesh/kernel/redact'
import { Store } from '@agent-mesh/store'
import { $transcriptCaps } from '@agent-mesh/tasks'
import { MeshNode } from '../apps/cli/lib/daemon.js'
import { serveWebConsole } from '../apps/web/lib/index.js'
import { assembleProcess, buildConversation, mergeTranscriptPage, normalizeEvent } from '../apps/web/src/model/transcript-model.js'
import { TranscriptLog } from '../packages/collab/tasks/lib/io/transcript-log.js'
import { TranscriptSink } from '../packages/collab/tasks/lib/transcript-sink.js'
import { replay } from '../scripts/inspect/replay-real.mjs'
import { displayOf } from './helpers/display.mjs'
import { FixtureDriver, fixturePlugins, node, rpc, TOKEN, tmpRoot, until } from './helpers.mjs'
import { modelMetaConfig } from './model-meta.mjs'

const redact = (...secrets) => ({ safe: (text) => sanitize(text, secrets) })

// ===== 契约、落盘与会话组装 =====
{
  // Transcript: sink, JSONL, engine and display-driven conversation assembly.

  const mapped = (event) => ({ ...event, display: displayOf(event) })

  test('sink enforces per-task quota while engine kinds always persist', () => {
    const rows = []
    const sink = new TranscriptSink({
      write: (v) => {
        rows.push(v)
        return rows.length
      },
      nowMs: () => 1000,
      caps: { ...TRANSCRIPT_DEFAULTS, maxEvents: 3 },
    })
    for (let i = 0; i < 5; i++) sink.driver(mapped({ type: 'tool/result', id: `c${i}`, data: { status: 'completed', output: 'x' } }))
    assert.ok(rows.some((r) => r.type === 'error' && r.data?.code === 'TRANSCRIPT_QUOTA'))
    const before = rows.length
    sink.system({ type: 'turn/end', data: { reason: 'done' } })
    assert.equal(rows.length, before + 1)
    assert.equal(rows.at(-1).type, 'turn/end')
    sink.dispose()
  })

  test('engine persists user_message, turn boundaries and driver transcript for a completed task', async (t) => {
    const run = async (j) => {
      j.transcript?.(mapped({ type: 'tool/call', id: 'c1', data: { tool: 'shell', input: { command: 'echo hi' } } }))
      j.transcript?.(mapped({ type: 'tool/result', id: 'c1', data: { status: 'completed', output: 'hi\n' } }))
      j.transcript?.(mapped({ type: 'assistant/message', id: 'a1', data: { content: [{ type: 'text', text: 'working on it' }] } }))
      j.transcript?.(mapped({ type: 'assistant/message', id: 'f1', data: { content: [{ type: 'text', text: 'All done.' }] } }))
      return { state: 'completed', text: 'All done.', hostFinal: true }
    }
    const mesh = await node(t, { drivers: new Map([['one', new FixtureDriver(run)]]) })
    await rpc(mesh, 'one', 'SendMessage', { message: { messageId: uid(), role: 'ROLE_USER', parts: [{ text: 'do it' }] } })
    const row = await until(() => mesh.store.tasks().find((x) => x.agent === 'one' && x.state === S.COMPLETED))
    // 转录行只进 JSONL 事实源，不再落 events 表
    assert.equal(mesh.store.events(row.id).filter((e) => e.event?.transcript !== undefined).length, 0)
    const transcript = mesh.ctx.meshEngine.transcriptForward(row.id, 0).events.map((e) => e.event)
    const types = transcript.map((x) => x.type)
    const userText = transcript.find((x) => x.type === 'user/message')?.data?.content?.[0]?.text
    assert.equal(userText, 'do it')
    assert.equal(types[0], 'user/message')
    assert.equal(transcript.find((x) => x.type === 'turn/start')?.turn, 1)
    const ends = transcript.filter((x) => x.type === 'turn/end')
    assert.equal(ends.length, 1)
    assert.equal(ends[0].data.reason, row.value.status.state)
    const toolResult = transcript.find((x) => x.type === 'tool/result')
    assert.equal(toolResult.data.output, 'hi\n')
    assert.equal(toolResult.id, 'c1')
    const toolCall = transcript.find((x) => x.type === 'tool/call')
    assert.equal(toolCall.id, 'c1')
    assert.equal(toolCall.data.tool, 'shell')
    assert.equal(toolCall.data.toolKind, undefined)
    // 驱动已发正文 → 引擎兜底不再出现；v1 commentary/final 均投影为 assistant/message
    const messages = transcript.filter((x) => x.type === 'assistant/message')
    assert.deepEqual(
      messages.map((x) => x.id),
      ['a1', 'f1'],
    )
    assert.ok(!messages.some((x) => String(x.id).startsWith('mesh:final')))
    assert.equal(types.at(-1), 'turn/end')
    // count 不含 header 且等于落盘行数
    assert.equal(mesh.ctx.meshEngine.transcriptCount(row.id), types.length)
  })

  test('engine final fallback stays silent once any assistant/message exists', async (t) => {
    const run = async (j) => {
      j.transcript?.(mapped({ type: 'assistant/message', id: 'n1', data: { content: [{ type: 'text', text: 'step by step' }] } }))
      return { state: 'completed', text: 'The answer.', hostFinal: true }
    }
    const mesh = await node(t, { drivers: new Map([['one', new FixtureDriver(run)]]) })
    await rpc(mesh, 'one', 'SendMessage', { message: { messageId: uid(), role: 'ROLE_USER', parts: [{ text: 'q' }] } })
    const row = await until(() => mesh.store.tasks().find((x) => x.agent === 'one' && x.state === S.COMPLETED))
    const transcript = mesh.ctx.meshEngine.transcriptForward(row.id, 0).events.map((e) => e.event)
    // commentary 也算已有正文 → 不再补 mesh:final；最终回答由读侧取
    // turn 内最后一条 assistant/message 推导（此处即 n1）；result.text 仍进 artifact。
    const messages = transcript.filter((x) => x.type === 'assistant/message')
    assert.deepEqual(
      messages.map((x) => x.id),
      ['n1'],
    )
    assert.equal(messages[0].data.content[0].text, 'step by step')
    assert.ok(row.value.artifacts.some((a) => a.parts?.[0]?.text === 'The answer.'))
  })

  test('transcript contract bit is optional and validated when declared', async (t) => {
    const mesh = await node(t, {})
    const driver = mesh.ctx.meshDrivers.get('one')
    assert.equal(driver.describe().transcript, undefined)
    driverCapabilities(driver) // 未声明 → 校验放行（缺省视为不支持转录）
    const original = driver.describe.bind(driver)
    driver.describe = () => ({ ...original(), transcript: 'yes' })
    assert.throws(() => driverCapabilities(driver), /Invalid Driver transcript/)
  })

  test('transcript tail read returns the latest N events oldest last, at the requested limit', async (t) => {
    const run = async (j) => {
      for (let i = 0; i < 5; i++) j.transcript?.(mapped({ type: 'tool/result', id: `c${i}`, data: { status: 'completed', output: `out ${i}` } }))
      return { state: 'completed', text: 'done', hostFinal: true }
    }
    const mesh = await node(t, { drivers: new Map([['one', new FixtureDriver(run)]]) })
    await rpc(mesh, 'one', 'SendMessage', { message: { messageId: uid(), role: 'ROLE_USER', parts: [{ text: 'go' }] } })
    const row = await until(() => mesh.store.tasks().find((x) => x.agent === 'one' && x.state === S.COMPLETED))
    // 入站 RPC 分支（mesh.task.transcript）：本地与远端 delegation 同用此路径
    const got = await mesh.ctx.meshAgentApi.rpc(row.agent, row.owner, 'mesh.task.transcript', { taskId: row.id, limit: 3 })
    assert.equal(got.events.length, 3)
    assert.equal(got.events[0].event.data.output, 'out 4') // 尾部窗口内 oldest first
    assert.equal(got.events.at(-1).event.type, 'turn/end')
  })

  test('observe transcript section streams incrementally after a cursor', async (t) => {
    const run = async (j) => {
      j.transcript?.(mapped({ type: 'assistant/message', id: 'm1', data: { content: [{ type: 'text', text: 'one' }] } }))
      return { state: 'completed', text: 'one', hostFinal: true }
    }
    const mesh = await node(t, { drivers: new Map([['one', new FixtureDriver(run)]]) })
    await rpc(mesh, 'one', 'SendMessage', { message: { messageId: uid(), role: 'ROLE_USER', parts: [{ text: 'x' }] } })
    const row = await until(() => mesh.store.tasks().find((x) => x.agent === 'one' && x.state === S.COMPLETED))
    const first = mesh.ctx.meshEngine.transcriptForward(row.id, 0)
    assert.ok(first.events.length >= 1)
    const lastSeq = first.events.at(-1).seq
    assert.ok(first.scannedTo >= lastSeq)
    assert.deepEqual(mesh.ctx.meshEngine.transcriptForward(row.id, lastSeq).events, [])
    // observe 授权面：operator 可经 observeSection 读取
    const section = await mesh.host.observation.local('transcript', { taskId: row.id, after: 0 })
    assert.equal(section.nodeId, mesh.config.nodeId)
    assert.ok(section.events.length >= 1)
  })

  test('fixture driver emits no transcript when job lacks the callback', async (t) => {
    const mesh = await node(t, {})
    await rpc(mesh, 'one', 'SendMessage', { message: { messageId: uid(), role: 'ROLE_USER', parts: [{ text: 'plain' }] } })
    const row = await until(() => mesh.store.tasks().find((x) => x.agent === 'one' && x.state === S.COMPLETED))
    const transcript = mesh.ctx.meshEngine.transcriptForward(row.id, 0).events.map((e) => e.event)
    // 无驱动转录时仍有引擎补记：user/message + turn 边界 + mesh:final 兜底（result.text）
    assert.deepEqual(
      transcript.map((x) => x.type),
      ['user/message', 'turn/start', 'assistant/message', 'turn/end'],
    )
    const fallback = transcript.find((x) => x.type === 'assistant/message')
    assert.equal(fallback.id, 'mesh:final:1')
    assert.equal(fallback.data.content[0].text, 'echo: plain')
  })
  test('truncation never splits a code point and never exceeds the cap (2/4/5-byte edges)', () => {
    const check = (text, max) => {
      const r = truncateUtf8(text, max)
      assert.ok(!r.text.includes('\uFFFD'), `replacement char leaked for ${max}`)
      assert.ok(Buffer.byteLength(r.text) <= max, `over cap for ${max}`)
      assert.equal(r.truncated, true)
      return r
    }
    assert.equal(check('中文测试', 4).text, '中') // 4 字节落在 3 字节字符中段 → 回退到码点边界
    assert.equal(check('ab中文', 3).text, 'ab') // 2 字节 ASCII + 3 字节字符边界
    assert.equal(check('中文', 5).text, '中') // 第二个 3 字节字符被整体回退
    assert.equal(check('ab', 1).text, 'a')
    assert.equal(truncateUtf8('中文', 6).truncated, false) // 恰好放下不截断
    const astral = check('a\u{1F3B5}b', 3) // 4 字节星形字符劈在中间 → 回退到 'a'
    assert.equal(astral.text, 'a')
  })

  test('deep-nested secrets are redacted or omitted, never raw beyond the depth cap', () => {
    let deep = { v: 'SECRET123' }
    for (let i = 0; i < 10; i++) deep = { wrap: deep }
    const out = normalizeTranscriptEvent(mapped({ type: 'tool/call', id: 'c', data: { tool: 't', input: deep } }), redact('SECRET123'))
    assert.ok(!JSON.stringify(out).includes('SECRET123'), 'raw secret leaked through depth cap')
    const shallow = normalizeTranscriptEvent(mapped({ type: 'tool/call', id: 'c2', data: { tool: 't', input: { v: 'SECRET123' } } }), redact('SECRET123'))
    assert.match(JSON.stringify(shallow), /\[REDACTED\]/)
  })

  test('flush throttles across maxMs: cumulative snapshots, never one row per delta', () => {
    const rows = []
    let clock = 1000
    const sink = new TranscriptSink({
      write: (v) => {
        rows.push(v)
        return rows.length
      },
      nowMs: () => clock,
      caps: { ...TRANSCRIPT_DEFAULTS, idleMs: 300, maxMs: 500 },
    })
    for (let i = 0; i < 20; i++) {
      clock += 60
      sink.driver(
        mapped({ type: 'assistant/message', id: 'm', data: { content: [{ type: 'text', text: Array.from({ length: i + 1 }, (_, n) => `d${n} `).join('') }] } }),
      )
    } // 1200ms 流
    sink.flushAll()
    const snapshots = rows.filter((r) => r.type === 'assistant/message')
    assert.ok(snapshots.length <= Math.ceil(1200 / 500) + 1, `write amplification: ${snapshots.length} rows for 20 deltas`)
    assert.equal(snapshots.at(-1).data.content[0].text, Array.from({ length: 20 }, (_, i) => `d${i} `).join('')) // 每行都是累计快照
    assert.ok(snapshots.every((r) => Buffer.byteLength(r.data.content[0].text) > 0))
    sink.dispose()
  })

  test('persistence failures never escape the sink and disable it after repeated losses', () => {
    const diag = []
    const sink = new TranscriptSink({
      write: () => {
        throw new Error('db gone')
      },
      nowMs: () => 1000,
      diagnose: (e) => diag.push(e),
    })
    // 三次连续写失败 → 诊断有记录、绝不抛出、熔断后不再尝试
    assert.doesNotThrow(() => sink.driver(mapped({ type: 'tool/result', id: 'c1', data: { status: 'completed', output: 'x' } })))
    assert.doesNotThrow(() => sink.driver(mapped({ type: 'tool/result', id: 'c2', data: { status: 'completed', output: 'x' } })))
    assert.doesNotThrow(() => sink.system({ type: 'turn/end', data: { reason: 'x' } }))
    assert.equal(sink.broken, true)
    assert.ok(diag.length >= 3)
    const diagCount = diag.length
    assert.doesNotThrow(() => sink.driver(mapped({ type: 'tool/result', id: 'c3', data: { status: 'completed', output: 'x' } })))
    assert.equal(diag.length, diagCount) // 熔断后静默丢弃
    sink.dispose()
  })

  test('quota persists across turns (per-task, not per-execution)', async (t) => {
    let calls = 0
    const run = async (j) => {
      j.transcript?.(mapped({ type: 'tool/result', id: `c${calls}`, data: { status: 'completed', output: 'o' } }))
      calls++
      return calls === 1 ? { state: 'input-required', hostFinal: true, text: 'need more' } : { state: 'completed', text: 'done', hostFinal: true }
    }
    const mesh = await node(t, { drivers: new Map([['one', new FixtureDriver(run)]]), ports: [provide($transcriptCaps, { maxEvents: 6 })] })
    await rpc(mesh, 'one', 'SendMessage', { message: { messageId: uid(), role: 'ROLE_USER', parts: [{ text: 't1' }] } })
    const row = await until(() => mesh.store.tasks().find((x) => x.agent === 'one' && x.state === S.INPUT_REQUIRED))
    await rpc(mesh, 'one', 'SendMessage', {
      message: { messageId: uid(), role: 'ROLE_USER', parts: [{ text: 't2' }], taskId: row.id, contextId: row.value.contextId },
    })
    await until(() => mesh.store.tasks().find((x) => x.agent === 'one' && x.state === S.COMPLETED))
    const transcript = mesh.ctx.meshEngine.transcriptForward(row.id, 0).events.map((e) => e.event)
    const quotaNotes = transcript.filter((x) => x.type === 'error' && x.data?.code === 'TRANSCRIPT_QUOTA')
    assert.equal(quotaNotes.length, 1) // 第二回合继续计数并触发配额
    const ends = transcript.filter((x) => x.type === 'turn/end')
    assert.equal(ends.length, 2) // 引擎 type 永远落库（回合边界成对）
    assert.ok(transcript.filter((x) => x.type === 'tool/result').length < 4) // 第二回合配额后工具事件被丢弃
  })

  test('SSE frames carry seq and event payload; unknown mesh answers with JSON error', async (t) => {
    const run = async (j) => {
      j.transcript?.(mapped({ type: 'assistant/message', id: 'f1', data: { content: [{ type: 'text', text: 'SSE ok' }] } }))
      return { state: 'completed', text: 'SSE ok', hostFinal: true }
    }
    const root = tmpRoot('mesh-sse-test-')
    const mesh = await new MeshNode(
      {
        schemaVersion: 'mesh.config/2',
        nodeId: 'node-sse',
        alias: 'sse-test',
        stateDir: join(root, 'state'),
        listen: { host: '127.0.0.1', port: 0 },
        agents: { one: { plugin: 'fake', cwd: root, hostFile: join(root, 'one-host.json') } },
        peers: { peer: { alias: 'remote', inboundSecretEnv: 'TEST_TOKEN' } },
        pollMs: 30,
        channel: { modelMeta: modelMetaConfig },
      },
      { instanceRoot: join(root, 'instance'), drivers: new Map([['one', new FixtureDriver(run)]]), env: { TEST_TOKEN: TOKEN }, plugins: fixturePlugins },
    ).start()
    t.after(async () => {
      await mesh.close()
      rmSync(root, { recursive: true, force: true })
    })
    const web = await serveWebConsole({ config: { stateDir: join(root, 'state'), nodeId: 'node-sse' }, socket: mesh.socket, port: 0, host: '127.0.0.1' })
    t.after(async () => {
      await web.close()
    })
    await rpc(mesh, 'one', 'SendMessage', { message: { messageId: uid(), role: 'ROLE_USER', parts: [{ text: 'hi' }] } })
    const row = await until(() => mesh.store.tasks().find((x) => x.agent === 'one' && x.state === S.COMPLETED))
    // 本节点 nodeId 必须可寻址（observeTargets 认本节点）
    const res = await fetch(`${web.url}api/transcript?mesh=node-sse&taskId=${row.id}`, { signal: AbortSignal.timeout(4000) })
    assert.equal(res.status, 200)
    const reader = res.body.getReader()
    let buf = ''
    const reading = (async () => {
      for (;;) {
        const chunk = await reader.read()
        if (chunk.done) return
        buf += new TextDecoder().decode(chunk.value)
        if (buf.split('event: transcript').length > 2) return
      }
    })()
    try {
      await until(() => buf.split('event: transcript').length > 2, 2000)
      await reading
    } finally {
      await reader.cancel()
    }
    const frames = [...buf.matchAll(/id: (\d+)\nevent: transcript\ndata: (.+)/g)]
    assert.ok(frames.length >= 2, 'expected replay frames')
    for (const [, seq, data] of frames) {
      const payload = JSON.parse(data)
      assert.equal(Number(seq), payload.seq) // 帧内 seq 与 id 行一致
      assert.ok(Number.isSafeInteger(payload.seq) && payload.seq > 0)
      assert.equal(payload.mesh, 'node-sse')
      assert.equal(payload.taskId, row.id)
      assert.ok(payload.event?.type) // 信封的 type 字段
    }
    // 未知 mesh → 预探针直接回 JSON 404，而非 200 空转
    const bad = await fetch(`${web.url}api/transcript?mesh=no-such-mesh&taskId=${row.id}`, { signal: AbortSignal.timeout(4000) })
    assert.equal(bad.status, 404)
    assert.ok((await bad.json()).error)
    // 未知 taskId → 404 JSON（执行节点 observe 层校验任务存在性）
    const noTask = await fetch(`${web.url}api/transcript?mesh=local&taskId=no-such-task`, { signal: AbortSignal.timeout(4000) })
    assert.equal(noTask.status, 404)
    assert.match((await noTask.json()).error, /Task not found/)
    // 任务存在但游标之后暂无转录 → 保持 200 空流（前端靠 3.5s 判无转录回退时间线）
    const maxSeq = mesh.store.cursor(row.id)
    const idle = await fetch(`${web.url}api/transcript?mesh=local&taskId=${row.id}&after=${maxSeq}`, { signal: AbortSignal.timeout(4000) })
    assert.equal(idle.status, 200)
    assert.match(idle.headers.get('content-type'), /text\/event-stream/)
    // 流不自然结束：窗口式读取 1.5s，断言只有注释心跳、没有转录帧
    const idleReader = idle.body.getReader()
    let idleBuf = ''
    const idleDeadline = Date.now() + 1500
    while (Date.now() < idleDeadline) {
      const chunk = await Promise.race([idleReader.read(), new Promise((r) => setTimeout(() => r(null), 250))])
      if (!chunk) continue
      idleBuf += new TextDecoder().decode(chunk.value)
      if (idleBuf.includes(':ok')) break
    }
    try {
      await idleReader.cancel()
    } catch {}
    assert.ok(idleBuf.includes(':ok'))
    assert.ok(!idleBuf.includes('event: transcript'))
  })

  test('contract: normalizeTranscriptEvent validates the envelope and passes core/open types', () => {
    const ok = normalizeTranscriptEvent({ type: 'assistant/message', id: 'm1', turn: 2, data: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] } })
    assert.equal(ok.type, 'assistant/message')
    assert.equal(ok.id, 'm1')
    assert.equal(ok.turn, 2)
    assert.deepEqual(ok.data.content[0], { type: 'text', text: 'hi' })
    assert.ok(Number.isFinite(ok.ts))
    // 开放 type 原样透传；data 缺省归一为 {}
    assert.equal(normalizeTranscriptEvent({ type: 'todo/write', turn: 1, data: { todos: [1, 2] } }).type, 'todo/write')
    assert.deepEqual(normalizeTranscriptEvent({ type: 'step/start', turn: 1 }).data, {})
    // id 必填型缺 id → null（调用方记诊断）；其余 type 无 id 放行
    for (const t of ['assistant/message', 'tool/call', 'tool/result']) assert.equal(normalizeTranscriptEvent({ type: t, data: {} }), null, t)
    assert.ok(normalizeTranscriptEvent({ type: 'usage', data: { inputTokens: 1 } }))
    assert.ok(normalizeTranscriptEvent({ type: 'assistant/message', id: 'm', data: {}, nativeType: 'item/completed', truncated: true }).truncated)
    // 信封字段校验：seq/ts/turn/type 出现即受约束
    for (const bad of [
      { type: 'x', seq: 0 },
      { type: 'x', seq: 1.5 },
      { type: 'x', ts: 'now' },
      { type: 'x', turn: -1 },
      { type: 'x', id: '' },
      { type: 'x', id: 'y'.repeat(257) },
      { type: '' },
      { type: 'x'.repeat(129) },
    ])
      assert.equal(normalizeTranscriptEvent({ data: {}, ...bad }), null, JSON.stringify(bad))
    assert.equal(normalizeTranscriptEvent({ data: {} }), null) // 缺 type
    assert.equal(normalizeTranscriptEvent('str'), null)
    assert.equal(normalizeTranscriptEvent({ type: 'x', data: {} }, undefined) && true, true)
  })

  test('contract: oversized data truncates to eventBytes, secrets redact, bad JSON rejected', () => {
    const big = normalizeTranscriptEvent({ type: 'tool/result', id: 'c1', data: { blob: 'x'.repeat(TRANSCRIPT_DEFAULTS.eventBytes) } })
    assert.equal(big.truncated, true)
    assert.ok(Buffer.byteLength(JSON.stringify(big)) <= TRANSCRIPT_DEFAULTS.eventBytes)
    // 字符串型 data 直接按码点截断，仍不超上限
    const str = normalizeTranscriptEvent({ type: 'assistant/message', id: 'm', data: 'y'.repeat(TRANSCRIPT_DEFAULTS.eventBytes) })
    assert.equal(str.truncated, true)
    assert.ok(Buffer.byteLength(JSON.stringify(str)) <= TRANSCRIPT_DEFAULTS.eventBytes)
    const secret = normalizeTranscriptEvent(
      { type: 'assistant/message', id: 'm', data: { content: [{ type: 'text', text: 'key is supersecretkey123 ok' }] } },
      redact('supersecretkey123'),
    )
    assert.match(JSON.stringify(secret.data), /\[REDACTED\]/)
    assert.ok(!JSON.stringify(secret).includes('supersecretkey123'))
    const cyc = {}
    cyc.self = cyc
    cyc.secret = 'supersecretkey123'
    const cycOut = normalizeTranscriptEvent({ type: 'error', data: cyc }, redact('supersecretkey123'))
    // 循环引用经深度配额替换为省略标记后可序列化，秘密仍不泄漏
    assert.ok(cycOut)
    assert.match(JSON.stringify(cycOut.data), /omitted: depth/)
    assert.ok(!JSON.stringify(cycOut).includes('supersecretkey123'))
    assert.equal(normalizeTranscriptEvent({ type: 'error', data: 10n }), null) // BigInt 不可序列化
    assert.equal(normalizeTranscriptEvent({ type: 'error', data: () => {} }), null) // 非 JSON 值
  })

  test('sink→JSONL: same-id snapshots merge to one tail row; adjacent different ids never swallow each other', (t) => {
    const root = tmpRoot()
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const log = new TranscriptLog({ stateDir: root, nodeId: 'm' })
    let clock = 1000
    const sink = new TranscriptSink({
      write: (v) => log.append('task-x', v),
      nowMs: () => clock,
      caps: { ...TRANSCRIPT_DEFAULTS, idleMs: 300, maxMs: 5000 },
      turn: 1,
    })
    for (let i = 0; i < 6; i++) {
      clock += 50
      sink.driver(
        mapped({
          type: 'assistant/message',
          id: 'm1',
          data: { content: [{ type: 'text', text: Array.from({ length: i + 1 }, (_, n) => `s${n} `).join('') }] },
        }),
      )
    }
    sink.driver(mapped({ type: 'assistant/message', id: 'm2', data: { content: [{ type: 'text', text: 'second block' }] } }))
    sink.flushAll()
    sink.dispose()
    const tail = log.tail('task-x')
    const msgs = tail.events.filter((e) => e.event.type === 'assistant/message')
    assert.equal(msgs.filter((e) => e.event.id === 'm1').length, 1) // 同 id 多快照合并为一条
    assert.equal(msgs.filter((e) => e.event.id === 'm2').length, 1) // 相邻不同 id 不互吞
    assert.equal(msgs.find((e) => e.event.id === 'm1').event.data.content[0].text, Array.from({ length: 6 }, (_, i) => `s${i} `).join(''))
    assert.ok(log.count('task-x') >= 2)
  })

  test('maxMs is a true upper bound: 6s continuous output persists <= ceil(6000/maxMs)+1 snapshots', (t) => {
    const rows = []
    let clock = 100000
    const sink = new TranscriptSink({
      write: (v) => {
        rows.push(v)
        return rows.length
      },
      nowMs: () => clock,
      caps: { ...TRANSCRIPT_DEFAULTS, idleMs: 300, maxMs: 5000 },
    })
    for (let i = 0; i < 60; i++) {
      clock += 100
      sink.driver(mapped({ type: 'assistant/message', id: 'm', data: { content: [{ type: 'text', text: 'x' }] } }))
      if (i % 3 === 0) sink.flushDue() // 模拟 idle 定时器周期性触发（流未停，不得提前落盘）
    }
    sink.flushAll()
    const snaps = rows.filter((r) => r.type === 'assistant/message')
    assert.ok(snaps.length <= Math.ceil(6000 / 5000) + 1, `bound violated: ${snaps.length} rows for 6s stream`)
    sink.dispose()
  })

  test('buildConversation: covers real A2A Message parts, failures, asks, approvals, multi-turn, and deduplication', () => {
    // P1: 真实 A2A Message 对象形态（parts: [{text}]）完成态回答取最后一条 ROLE_AGENT
    {
      const task = {
        status: { state: 'TASK_STATE_COMPLETED' },
        history: [
          { messageId: 'm1', role: 'ROLE_USER', parts: [{ text: '执行任务' }] },
          { messageId: 'm2', role: 'ROLE_AGENT', parts: [{ text: '中间回复（非最终结论）' }] },
          { messageId: 'm3', role: 'ROLE_AGENT', parts: [{ text: '最终完整报告' }] },
        ],
      }
      const conv = buildConversation({ task })
      assert.equal(conv.state, 'completed')
      assert.equal(conv.messages.length, 2)
      assert.equal(conv.messages[0].text, '执行任务')
      assert.equal(conv.messages[1].answer, '最终完整报告')
      assert.equal(conv.messages[1].error, null)
      assert.equal(conv.messages[1].partial, null)
    }

    // P1: artifacts 回退按 artifacts[].parts[].text 取
    {
      const task = {
        status: { state: 'TASK_STATE_COMPLETED' },
        history: [{ messageId: 'm1', role: 'ROLE_USER', parts: [{ text: '执行工件任务' }] }],
        artifacts: [{ name: 'reply', parts: [{ text: '工件给出的最终回答' }] }],
      }
      const conv = buildConversation({ task })
      assert.equal(conv.state, 'completed')
      assert.equal(conv.messages[1].answer, '工件给出的最终回答')
    }

    // 有 metadata.hostError 时它作 error.message、status.message 进 partial；没有时 status.message 直接作 error.message
    {
      const taskWithHostError = {
        status: {
          state: 'TASK_STATE_FAILED',
          message: { messageId: 'm-err', role: 'ROLE_AGENT', parts: [{ text: 'alpha failed: quota reached\nHost session: s-1' }] },
        },
        metadata: { failureCode: 'HOST_ERROR', hostError: 'Individual quota reached.' },
        history: [{ messageId: 'm-u', role: 'ROLE_USER', parts: [{ text: '测试宿主原话' }] }],
      }
      const conv = buildConversation({ task: taskWithHostError })
      assert.equal(conv.state, 'failed')
      assert.equal(conv.messages[1].answer, null)
      assert.equal(conv.messages[1].partial, 'alpha failed: quota reached\nHost session: s-1')
      assert.deepEqual(conv.messages[1].error, { code: 'HOST_ERROR', message: 'Individual quota reached.' })

      const taskWithoutHostError = {
        status: {
          state: 'TASK_STATE_FAILED',
          message: { messageId: 'm-err', role: 'ROLE_AGENT', parts: [{ text: 'Failed without host detail' }] },
        },
        metadata: { failureCode: 'ERR_FAIL' },
        history: [{ messageId: 'm-u', role: 'ROLE_USER', parts: [{ text: '测试无宿主原话' }] }],
      }
      const conv2 = buildConversation({ task: taskWithoutHostError })
      assert.equal(conv2.state, 'failed')
      assert.equal(conv2.messages[1].answer, null)
      assert.equal(conv2.messages[1].partial, null)
      assert.deepEqual(conv2.messages[1].error, { code: 'ERR_FAIL', message: 'Failed without host detail' })

      const taskWithoutMessage = {
        status: { state: 'TASK_STATE_FAILED' },
        metadata: { failureCode: 'ERR_FAIL' },
        history: [{ messageId: 'm-u', role: 'ROLE_USER', parts: [{ text: '测试无说明' }] }],
      }
      const conv3 = buildConversation({ task: taskWithoutMessage })
      assert.equal(conv3.messages[1].partial, null)
      assert.deepEqual(conv3.messages[1].error, { code: 'ERR_FAIL', message: null })
    }

    // 取消态（canceled）：通用短语进 error.message，非通用短语进 partial
    {
      for (const phrase of [
        'Runtime canceled by user',
        'Runtime cancelled by user',
        'The request was cancelled by the client.',
        'The request was canceled by the client.',
      ]) {
        const task = {
          status: {
            state: 'TASK_STATE_CANCELED',
            message: { messageId: 'm-can', role: 'ROLE_AGENT', parts: [{ text: phrase }] },
          },
          metadata: { failureCode: 'CANCELED' },
          history: [{ messageId: 'm-u', role: 'ROLE_USER', parts: [{ text: '测试取消通用短语' }] }],
        }
        const conv = buildConversation({ task })
        assert.equal(conv.state, 'canceled')
        assert.equal(conv.messages[1].answer, null)
        assert.equal(conv.messages[1].partial, null)
        assert.deepEqual(conv.messages[1].error, { code: 'CANCELED', message: phrase })
      }

      const taskNonGeneric = {
        status: {
          state: 'TASK_STATE_CANCELED',
          message: { messageId: 'm-can-p', role: 'ROLE_AGENT', parts: [{ text: '用户中断了下载流程' }] },
        },
        metadata: { failureCode: 'CANCELED' },
        history: [{ messageId: 'm-u', role: 'ROLE_USER', parts: [{ text: '取消测试' }] }],
      }
      const conv = buildConversation({ task: taskNonGeneric })
      assert.equal(conv.state, 'canceled')
      assert.equal(conv.messages[1].answer, null)
      assert.equal(conv.messages[1].partial, '用户中断了下载流程')
      assert.deepEqual(conv.messages[1].error, { code: 'CANCELED', message: null })
    }

    // P1: input-required 的 ask 从真实 Message 对象提取纯字符串
    {
      const task = {
        status: {
          state: 'TASK_STATE_INPUT_REQUIRED',
          message: { messageId: 'm-ask', role: 'ROLE_AGENT', parts: [{ text: '请问目标数据库端口是 5432 还是 5433？' }] },
        },
        history: [{ messageId: 'm-u', role: 'ROLE_USER', parts: [{ text: '连接数据库' }] }],
      }
      const conv = buildConversation({ task })
      assert.equal(conv.state, 'input-required')
      assert.equal(typeof conv.messages[1].ask, 'string')
      assert.equal(conv.messages[1].ask, '请问目标数据库端口是 5432 还是 5433？')
      assert.equal(conv.messages[1].answer, null)
    }

    // 历史和 status.message 也可能是纯字符串
    {
      const task = {
        status: { state: 'TASK_STATE_COMPLETED', message: 'Completed' },
        history: [
          { role: 'ROLE_USER', text: '纯字符串问题' },
          { role: 'ROLE_AGENT', text: '纯字符串回答' },
        ],
      }
      const conv = buildConversation({ task })
      assert.equal(conv.messages[0].text, '纯字符串问题')
      assert.equal(conv.messages[1].answer, '纯字符串回答')
    }

    // auth-required 的 approval
    {
      const approval = {
        message: '需要写入磁盘权限',
        resource: { tool: 'write_file', input: { Path: '/etc/hosts' } },
        risk: { level: 'high', description: '修改系统网络配置' },
      }
      const task = {
        status: { state: 'TASK_STATE_AUTH_REQUIRED' },
        metadata: { approval },
        history: [{ role: 'ROLE_USER', text: '修改配置' }],
      }
      const conv = buildConversation({ task })
      assert.equal(conv.state, 'auth-required')
      assert.deepEqual(conv.messages[1].approval, approval)
      assert.equal(conv.messages[1].answer, null)
    }

    // 多轮 caller/agent 交替与对位
    {
      const task = {
        status: { state: 'TASK_STATE_COMPLETED' },
        history: [
          { role: 'ROLE_USER', text: '第一问' },
          { role: 'ROLE_AGENT', text: '第一答' },
          { role: 'ROLE_USER', text: '第二问' },
          { role: 'ROLE_AGENT', text: '第二答' },
        ],
      }
      const process = {
        turns: [
          { n: 1, steps: [{ type: 'tool', id: 't1', kind: 'command', title: 'step1' }] },
          { n: 2, steps: [{ type: 'tool', id: 't2', kind: 'command', title: 'step2' }] },
        ],
        model: 'deepseek-v4',
        hasProcess: true,
      }
      const conv = buildConversation({ task, process })
      assert.equal(conv.messages.length, 4)
      assert.equal(conv.messages[0].role, 'caller')
      assert.equal(conv.messages[0].text, '第一问')
      assert.equal(conv.messages[1].role, 'agent')
      assert.equal(conv.messages[1].answer, '第一答')
      assert.equal(conv.messages[1].turn.n, 1)
      assert.equal(conv.messages[2].role, 'caller')
      assert.equal(conv.messages[2].text, '第二问')
      assert.equal(conv.messages[3].role, 'agent')
      assert.equal(conv.messages[3].answer, '第二答')
      assert.equal(conv.messages[3].turn.n, 2)
    }

    // 回答去重：若某轮最后若干个 text step 与该轮 answer 文本相同（trim 后相等，或 answer 以其开头），从 steps 中移除
    {
      const task = {
        status: { state: 'TASK_STATE_COMPLETED' },
        history: [
          { role: 'ROLE_USER', text: '问答' },
          { role: 'ROLE_AGENT', text: '这是最终完整的回答内容。' },
        ],
      }
      const process = {
        turns: [
          {
            n: 1,
            final: ['m2', 'm3'],
            steps: [
              { type: 'tool', id: 'c1', kind: 'command', title: 'search' },
              { type: 'text', id: 'm1', text: '过程说明：检索中' },
              { type: 'text', id: 'm2', text: '这是最终完整的回答' },
              { type: 'text', id: 'm3', text: ' 这是最终完整的回答内容。 ' },
            ],
          },
        ],
      }
      const conv = buildConversation({ task, process })
      const steps = conv.messages[1].turn.steps
      assert.equal(steps.length, 2)
      assert.equal(steps[0].id, 'c1')
      assert.equal(steps[1].id, 'm1')
      assert.equal(conv.messages[1].turn.stats.total, 2)
    }

    // 健壮性：空值与异常输入不崩溃，支持 process 传原始事件行数组
    {
      assert.equal(normalizeEvent(null), null)
      assert.equal(normalizeEvent({}), null)
      const proc = assembleProcess(null)
      assert.equal(proc.hasProcess, false)
      assert.deepEqual(proc.turns, [])
      const conv = buildConversation({})
      assert.deepEqual(conv.messages, [])
      assert.equal(conv.state, 'working')

      const taskWithRows = {
        status: { state: 'TASK_STATE_COMPLETED' },
        history: [
          { role: 'ROLE_USER', text: '查文件' },
          { role: 'ROLE_AGENT', text: '完成' },
        ],
      }
      const convFromRows = buildConversation({
        task: taskWithRows,
        process: [
          { type: 'assistant/message', id: 'a', display: { cat: 'assistant', text: 'hi', parts: [{ kind: 'text', text: 'hi' }] } },
          { type: 'tool/call', id: 't', display: { cat: 'tool-call', name: 'run_command', title: 'run_command', kind: 'command', arg: 'echo hi' } },
        ],
      })
      assert.equal(convFromRows.state, 'completed')
      assert.equal(convFromRows.messages[1].turn.steps.length, 2)
    }
  })

  test('assembleProcess: explicit turn-start adopts implicit empty turn across multiple turns (R6)', () => {
    const events = [
      // Turn 1
      { seq: 1, event: { type: 'user/message', data: { content: [{ type: 'text', text: 'Turn 1 prompt' }] } } },
      { seq: 2, event: { type: 'turn/start', turn: 1, data: { model: 'model-a' } } },
      {
        seq: 3,
        event: {
          type: 'tool/call',
          id: 'c-t1',
          data: { name: 'run_command', parameters: { CommandLine: 'npm test' } },
        },
      },
      { seq: 4, event: { type: 'tool/result', id: 'c-t1', data: { output: 'PASS' } } },
      { seq: 5, event: { type: 'turn/end', turn: 1, data: { reason: 'TASK_STATE_INPUT_REQUIRED' } } },

      // Turn 2
      { seq: 6, event: { type: 'user/message', data: { content: [{ type: 'text', text: 'Turn 2 prompt' }] } } },
      { seq: 7, event: { type: 'turn/start', turn: 2, data: { model: 'model-a' } } },
      { seq: 8, event: { type: 'assistant/message', data: { content: [{ type: 'text', text: 'Turn 2 answer text' }] } } },
      { seq: 9, event: { type: 'turn/end', turn: 2, data: { reason: 'TASK_STATE_COMPLETED' } } },
    ]

    const proc = assembleProcess(events.map((row) => ({ ...row, event: mapped(row.event) })))
    assert.equal(proc.turns.length, 2, '恰好 2 轮，无多余未承接孤立轮')

    // 轮 1 步骤归属
    assert.equal(proc.turns[0].n, 1)
    assert.equal(proc.turns[0].steps.length, 1)
    assert.equal(proc.turns[0].steps[0].type, 'tool')
    assert.equal(proc.turns[0].steps[0].kind, 'command')
    assert.equal(proc.turns[0].steps[0].title, 'run_command')
    assert.equal(proc.turns[0].steps[0].output, 'PASS')
    assert.equal(proc.turns[0].reason, 'TASK_STATE_INPUT_REQUIRED')

    // 轮 2 步骤归属
    assert.equal(proc.turns[1].n, 2)
    assert.equal(proc.turns[1].steps.length, 1)
    assert.equal(proc.turns[1].steps[0].type, 'text')
    assert.equal(proc.turns[1].steps[0].text, 'Turn 2 answer text')
    assert.equal(proc.turns[1].reason, 'TASK_STATE_COMPLETED')
  })

  test('transcript 观察段字节预算分页完整、无重复、每页小于预算（合成数据）', async (t) => {
    // 构造 110 条约 16KB 的合成事件（单行贴近 textBytes 16KB 上限），总大小 > 1.76MB 超过 1.5MB 预算
    const EVENT_COUNT = 110
    const chunkText = 'A'.repeat(16000)
    const run = async (j) => {
      for (let i = 0; i < EVENT_COUNT; i++) {
        j.transcript?.(mapped({ type: 'assistant/message', id: `msg-${i}`, data: { text: chunkText } }))
      }
      return { state: 'completed', text: 'done', hostFinal: true }
    }

    const mesh = await node(t, { drivers: new Map([['one', new FixtureDriver(run)]]) })
    await rpc(mesh, 'one', 'SendMessage', { message: { messageId: uid(), role: 'ROLE_USER', parts: [{ text: 'start' }] } })
    const row = await until(() => mesh.store.tasks().find((x) => x.agent === 'one' && x.state === S.COMPLETED))

    // 1. 验证 limit 透传
    const limited = await mesh.host.observation.local('transcript', { taskId: row.id, after: 0, limit: 5 })
    assert.equal(limited.events.length, 5, 'limit 透传生效，最多返回 5 条')

    // 2. 验证字节预算分页：按序读取所有页，断言每页体积、拼接完整性与无重复
    const pages = []
    const allEvents = []
    let after = 0
    const BUDGET = 1.5 * 1024 * 1024

    for (let p = 0; p < 20; p++) {
      const page = await mesh.host.observation.local('transcript', { taskId: row.id, after })
      assert.ok(page.events.length > 0 || page.scannedTo <= after, '正常推进或结束')
      if (!page.events.length) break

      const pageBytes = Buffer.byteLength(JSON.stringify(page), 'utf8')
      assert.ok(pageBytes < BUDGET, `每页序列化 (${pageBytes}B) 必须小于预算 (${BUDGET}B)`)

      pages.push(page)
      allEvents.push(...page.events)

      if (typeof page.scannedTo !== 'number' || page.scannedTo <= after) break
      after = page.scannedTo
    }

    // 必须触发分页（至少 2 页）
    assert.ok(pages.length >= 2, `总大小超预算，必须触发分页（实际页数: ${pages.length}）`)

    // (a) 第一页事件数严格小于总事件数（证明确实被预算截断，而非一页读完）
    assert.ok(pages[0].events.length < allEvents.length, `第一页事件数 (${pages[0].events.length}) 必须严格小于总事件数 (${allEvents.length})，证明被预算截断`)

    // 验证无重复
    const seqs = allEvents.map((e) => e.seq)
    assert.equal(new Set(seqs).size, allEvents.length, '分页拼接无重复事件 seq')

    // 验证严格单调递增
    for (let i = 1; i < seqs.length; i++) {
      assert.ok(seqs[i] > seqs[i - 1], `seq 必须单调递增: ${seqs[i]} > ${seqs[i - 1]}`)
    }

    // 验证第一页截断时 scannedTo 等于该页最后一条事件的 seq
    assert.equal(pages[0].scannedTo, pages[0].events.at(-1).seq, '截断页 scannedTo 必须等于最后一条已包含事件的 seq')

    // (b) 对 msg-0..msg-109 每个 messageId 恰好出现一次（完整且无重复）
    const receivedMsgIds = allEvents.map((e) => e.event?.id ?? e.event?.messageId).filter((id) => typeof id === 'string' && id.startsWith('msg-'))
    assert.equal(receivedMsgIds.length, EVENT_COUNT, `恰好包含 ${EVENT_COUNT} 条消息`)
    const expectedIds = Array.from({ length: EVENT_COUNT }, (_, i) => `msg-${i}`)
    assert.deepEqual(receivedMsgIds.sort(), expectedIds.sort(), 'msg-0..msg-109 每个 messageId 恰好出现一次且无遗漏')
  })

  async function recordedProcess(host, scenario) {
    const { records } = JSON.parse(readFileSync(new URL('./fixtures/real/t3/activity-' + host + '-' + scenario + '.json', import.meta.url), 'utf8'))
    const record = records.at(-1)
    return { record, rows: (await replay(record)).rows }
  }

  for (const host of ['claude', 'antigravity']) {
    test(host + ' recorded tool and waiting rows update in place after paging and cancellation', async () => {
      const { rows } = await recordedProcess(host, 'cancel')
      const end = rows.findLast((row) => row.display?.cat === 'turn-end')
      const waiting = rows.findIndex((row) => row.display?.cat === 'tool-result' && row.data.status === 'waiting')
      const prefix = rows.slice(0, waiting + 1)
      const waitId = prefix.at(-1).id
      const visible = prefix.map((event) => ({ seq: event.seq, event }))
      const first = mergeTranscriptPage([], 0, { events: visible, scannedTo: prefix.at(-1).seq })
      assert.equal(first.gap, false)
      const active = assembleProcess(first.rows).turns[0].steps.find((s) => s.id === waitId)
      assert.equal(active.status, 'running')
      assert.match(active.title, /宿主输入/)

      const missing = mergeTranscriptPage(first.rows, first.cursor, { events: [], scannedTo: first.cursor + 1 })
      assert.equal(missing.gap, true)
      assert.equal(missing.cursor, first.cursor + 1)
      const recovered = mergeTranscriptPage(first.rows, 0, { events: rows.map((event) => ({ seq: event.seq, event })), scannedTo: end.seq })
      assert.equal(recovered.gap, false)
      assert.equal(recovered.rows.length, rows.length)
      const settled = assembleProcess(recovered.rows).turns[0].steps.filter((s) => s.id === waitId)
      assert.equal(settled.length, 1)
      assert.match(settled[0].title, /已取消/)

      const missingTail = assembleProcess([...prefix, end])
      assert.equal(missingTail.turns[0].steps.find((s) => s.id === waitId).status, 'unknown')
      const noEnd = buildConversation({ task: { state: 'canceled' }, process: prefix })
      assert.equal(noEnd.messages[0].turn.steps.find((s) => s.id === waitId).status, 'unknown')
    })

    test(host + ' recorded long reply with missing turn/end is rendered once', async () => {
      const { rows } = await recordedProcess(host, 'long')
      const missingEnd = rows.filter((row) => row.display?.cat !== 'turn-end')
      const final = missingEnd.findLast((row) => row.display.final === true)
      assert.equal(final.truncated, true)
      const partial = buildConversation({ task: { state: 'completed' }, process: missingEnd }).messages[0]
      assert.equal(partial.answer, final.display.text)
      assert.equal(partial.answerTruncated, true)
      assert.equal(
        partial.turn.steps.some((s) => s.id === final.id),
        false,
      )

      const reply = final.display.text + '…'
      const task = { state: 'completed', artifacts: [{ name: 'reply', parts: [{ text: reply }] }] }
      const complete = buildConversation({ task, process: missingEnd }).messages[0]
      assert.equal(complete.answer, reply)
      assert.equal(complete.answerTruncated, false)
      assert.equal(
        complete.turn.steps.some((s) => s.id === final.id),
        false,
      )

      const terminalMissing = missingEnd.filter((row) => row !== final)
      const withoutFinal = buildConversation({ task, process: terminalMissing }).messages[0]
      assert.equal(withoutFinal.answer, reply)
      assert.ok(!withoutFinal.turn.steps.some((s) => s.type === 'text' && reply.startsWith(s.text.trim())))
    })
  }

  test('recorded tier-one reply stays visible without a second copy in the process', async () => {
    const fixture = JSON.parse(readFileSync(new URL('./fixtures/real/t3/plain-16fe3a01.json', import.meta.url), 'utf8'))
    const { rows } = await replay(fixture)
    const reply = rows.findLast((row) => row.display?.cat === 'assistant').display.text
    const task = { state: 'completed', artifacts: [{ name: 'reply', parts: [{ text: reply }] }] }
    const [agent] = buildConversation({ task, process: rows }).messages
    assert.equal(agent.answer, reply)
    assert.equal(agent.turn.steps.filter((step) => step.type === 'text').length, 0)
  })

  test('a capped recording marks the process incomplete and keeps the authoritative reply', async () => {
    const { rows } = await recordedProcess('claude', 'conversation')
    const capped = []
    const sink = new TranscriptSink({
      turn: rows.find((row) => row.type === 'turn/start').turn,
      caps: { ...TRANSCRIPT_DEFAULTS, maxEvents: 5 },
      write: (row) => capped.push({ ...row, seq: capped.length + 1 }),
    })
    try {
      for (const event of rows) {
        if (['user/message', 'turn/start', 'turn/end'].includes(event.type)) sink.system(event)
        else sink.driver({ ...event })
      }
    } finally {
      sink.dispose()
    }
    assert.ok(capped.some((row) => row.display?.code === 'TRANSCRIPT_QUOTA'))
    const final = rows.findLast((row) => row.display?.cat === 'assistant' && row.display.final === true).display.text
    const task = { state: 'completed', artifacts: [{ name: 'reply', parts: [{ text: final }] }] }
    const process = assembleProcess(capped)
    assert.equal(process.truncated, true)
    assert.ok(!process.turns.some((turn) => turn.steps.some((step) => step.code === 'TRANSCRIPT_QUOTA')))
    assert.equal(buildConversation({ task, process }).messages[0].answer, final)
  })

  test('运行中追加用户输入沿用当前轮，等待输入后的下一轮独立配对', () => {
    const caller = (text, steer = false) => ({ role: 'ROLE_USER', parts: [{ text }], ...(steer ? { metadata: { mesh: { steer } } } : {}) })
    const evt = (turn, type, cat, args = {}) => ({ turn, type, display: { cat, ...args } })
    const process = [
      evt(1, 'user/message', 'user', { text: '起始' }),
      evt(1, 'turn/start', 'turn-start'),
      evt(1, 'user/message', 'user', { text: '补充' }),
      evt(1, 'turn/end', 'turn-end'),
      evt(2, 'user/message', 'user', { text: '第二轮' }),
      evt(2, 'turn/start', 'turn-start'),
    ]
    const task = { status: { state: S.WORKING }, history: [caller('起始'), caller('补充', true), caller('第二轮')] }
    const model = buildConversation({ task, process })
    assert.deepEqual(
      model.messages.map((msg) => (msg.role === 'caller' ? msg.text : msg.turn.n)),
      ['起始', '补充', 1, '第二轮', 2],
    )
  })
}

// ===== 二进制附件 =====
{
  // Synthetic ViewImage rows based on the 2cc44491 capture documented in rework-1.
  // Payload is a real 1x1 RGBA PNG (valid IHDR/IDAT/IEND), not a mocked image string.
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg=='
  const bytes = Buffer.from(png, 'base64')
  const sha = createHash('sha256').update(bytes).digest('hex')
  const omission = { type: 'image', mimeType: 'image/png', bytes: 70, sha256: sha, omitted: true }
  const textMarker = `[omitted image/png 70 bytes sha256:${sha.slice(0, 12)}]`
  function imageResult(base64 = png) {
    return {
      type: 'tool/result',
      id: 'image',
      nativeType: 'tool_call_update',
      ts: 1,
      data: {
        status: 'completed',
        content: [{ type: 'content', content: { type: 'image', data: base64, mimeType: 'image/png' } }],
        rawOutput: { type: 'text', text: JSON.stringify([{ type: 'image_url', image_url: { url: `data:image/png;base64,${base64}` } }]) },
      },
    }
  }
  test('binary: small real PNG is omitted from both ACP content and rawOutput data URL below the cap', async () => {
    const input = imageResult(),
      before = structuredClone(input),
      row = normalizeTranscriptEvent(input)
    assert.deepEqual(row.data.content[0].content, omission)
    assert.equal(row.data.rawOutput.text, JSON.stringify([{ type: 'image_url', image_url: { url: textMarker } }]))
    assert.ok(!JSON.stringify(row).includes(png))
    assert.equal(row.truncated, undefined)
    assert.deepEqual(input, before)
    assert.deepEqual(normalizeTranscriptEvent(row), row)
  })

  test('binary: 2 MiB decoded image becomes a small event without triggering truncation', async () => {
    // A valid PNG with a large ancillary tEXt chunk inserted before IEND.
    const chunk = Buffer.alloc(2 * 1024 * 1024 - bytes.length, 0x5a)
    chunk.writeUInt32BE(chunk.length - 12, 0)
    chunk.write('tEXtComment\0', 4, 'ascii')
    chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4)
    const large = Buffer.concat([bytes.subarray(0, -12), chunk, bytes.subarray(-12)]),
      base64 = large.toString('base64')
    const row = normalizeTranscriptEvent(imageResult(base64))
    assert.equal(row.data.content[0].content.bytes, large.length)
    assert.equal(row.data.content[0].content.sha256, createHash('sha256').update(large).digest('hex'))
    assert.equal(row.truncated, undefined)
    assert.ok(Buffer.byteLength(JSON.stringify(row)) < 2048)
    assert.ok(!JSON.stringify(row).includes(base64.slice(0, 100)))
  })

  test('binary: mixed image and long text keeps truncated structure through JSONL seq assignment', (t) => {
    const input = imageResult(),
      text = 'historical file output\n' + '汉字🎵\\\"\n'.repeat(9000)
    input.data.message = { content: [{ type: 'text', text }] }
    const row = normalizeTranscriptEvent(input)
    assert.equal(row.truncated, true)
    assert.equal(typeof row.data, 'object')
    assert.deepEqual(row.data.content[0].content, omission)
    assert.ok(row.data.message.content[0].text.startsWith('historical file output\n'))
    assert.ok(row.data.message.content[0].text.endsWith('…[truncated]'))
    assert.ok(Buffer.byteLength(JSON.stringify(row)) <= TRANSCRIPT_DEFAULTS.eventBytes)
    assert.ok(!JSON.stringify(row).includes(png))
    const root = mkdtempSync(join(tmpdir(), 'mesh-test-binary-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const log = new TranscriptLog({ stateDir: root, nodeId: 'binary-test' })
    assert.ok(log.append('mixed', row))
    const disk = log.after('mixed', 0).events.map((item) => item.event)
    assert.equal(typeof disk.at(-1).data, 'object', 'adding the stored seq must not stringify data')
    assert.deepEqual(disk.at(-1).data.content[0].content, omission)
    const { display, ...native } = disk.at(-1)
    assert.ok(Buffer.byteLength(JSON.stringify(native)) <= TRANSCRIPT_DEFAULTS.eventBytes)
    const storedText = disk.at(-1).data.message.content[0].text
    assert.ok(storedText.startsWith('historical file output\n'))
    assert.ok(storedText.endsWith('…[truncated]'))
  })

  test('binary: audio, resource blobs and short inline data URLs use decoded bytes and SHA-256 without size exceptions', () => {
    const small = Buffer.from([0, 1, 2, 255]),
      base64 = small.toString('base64'),
      digest = createHash('sha256').update(small).digest('hex')
    const row = normalizeTranscriptEvent({
      type: 'x',
      ts: 1,
      data: {
        audio: { type: 'audio', data: base64, mimeType: 'audio/wav' },
        resource: { type: 'resource', resource: { blob: base64, mimeType: 'application/octet-stream', uri: 'file:///tmp/probe.bin' } },
        text: `before data:audio/wav;base64,${base64} between data:application/octet-stream;base64,${base64} after`,
        empty: { type: 'image', data: '', mimeType: 'image/png' },
      },
    })
    assert.deepEqual(row.data.audio, { type: 'audio', mimeType: 'audio/wav', bytes: 4, sha256: digest, omitted: true })
    assert.deepEqual(row.data.resource.resource, {
      mimeType: 'application/octet-stream',
      uri: 'file:///tmp/probe.bin',
      bytes: 4,
      sha256: digest,
      omitted: true,
    })
    assert.equal(
      row.data.text,
      `before [omitted audio/wav 4 bytes sha256:${digest.slice(0, 12)}] between [omitted application/octet-stream 4 bytes sha256:${digest.slice(0, 12)}] after`,
    )
    assert.equal(row.data.empty.bytes, 0)
    assert.equal(row.data.empty.omitted, true)
    assert.ok(!JSON.stringify(row).includes(base64))
    assert.equal(row.truncated, undefined)
  })

  test('binary: redaction runs before omission and display projection cannot retain embedded payloads', () => {
    const row = normalizeTranscriptEvent(
      {
        type: 'tool/result',
        id: 't',
        ts: 1,
        data: { path: 'SECRET123', image: { type: 'image', mimeType: 'image/png', data: png } },
        display: {
          cat: 'tool-result',
          status: 'done',
          output: `prefix data:image/png;base64,${png} suffix SECRET123`,
          exitCode: null,
          changes: null,
          isError: false,
        },
      },
      redact('SECRET123', png),
    )
    const redactedBytes = Buffer.from('[REDACTED]', 'base64')
    assert.equal(row.data.path, '[REDACTED]')
    assert.equal(row.data.image.bytes, redactedBytes.length)
    assert.equal(row.data.image.sha256, createHash('sha256').update(redactedBytes).digest('hex'))
    assert.ok(!JSON.stringify(row).includes(png))
    assert.ok(!JSON.stringify(row).includes('SECRET123'))
  })
}

// ===== JSONL 日志 =====
{
  // 转录 JSONL 事实源（mesh.transcript/2，3.1 S1）：append/seq/after 顺序与游标、
  // tail 去重、count 不含 header、events 表惰性迁移 golden、坏行容错与权限位。

  const ev = (type, over = {}) => ({ ts: 1, turn: 1, type, data: {}, ...over })
  const lines = (file) => readFileSync(file, 'utf8').split('\n').filter(Boolean).map(JSON.parse)

  test('append assigns seq 1..N (caller seq ignored) and after streams chronological frames', (t) => {
    const root = tmpRoot()
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const log = new TranscriptLog({ stateDir: root, nodeId: 'mesh-a' })
    assert.equal(log.append('task/1', ev('user/message', { data: { content: [{ type: 'text', text: 'hi' }] }, seq: 99 })), 1)
    assert.equal(log.append('task/1', ev('assistant/message', { id: 'm1', data: { content: [{ type: 'text', text: 'ok' }] } })), 2)
    assert.equal(log.append('task/1', ev('turn/end', { data: { reason: 'completed' } })), 3)
    const { events, scannedTo } = log.after('task/1', 0)
    assert.deepEqual(
      events.map((e) => e.seq),
      [1, 2, 3],
    )
    assert.equal(events[0].event.type, 'user/message')
    assert.equal(events[0].event.seq, 1)
    assert.equal(events[1].event.id, 'm1')
    assert.equal(scannedTo, 3)
    // 游标续读：after=2 只剩第 3 行；after 越界为空流
    assert.equal(log.after('task/1', 2).events.length, 1)
    assert.equal(log.after('task/1', 2).scannedTo, 3)
    const past = log.after('task/1', 9)
    assert.equal(past.events.length, 0)
    assert.equal(past.scannedTo, 3)
    // 文件缺失视为空
    assert.deepEqual(log.after('ghost', 0), { events: [], scannedTo: 0 })
    assert.deepEqual(log.tail('ghost'), { events: [] })
  })

  test('count excludes the header line and tracks appends', (t) => {
    const root = tmpRoot()
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const log = new TranscriptLog({ stateDir: root, nodeId: 'm' })
    log.append('t1', ev('usage', { data: { inputTokens: 1 } }))
    log.append('t1', ev('usage', { data: { inputTokens: 2 } }))
    assert.equal(log.count('t1'), 2)
    // 新实例经首扫重建计数（内存增量维护的起点）
    const again = new TranscriptLog({ stateDir: root, nodeId: 'm' })
    assert.equal(again.count('t1'), 2)
    assert.equal(lines(log.fileFor('t1'))[0].kind, 'header')
  })

  test('after does not drop frames across interleaved foreign/corrupt lines', (t) => {
    const root = tmpRoot()
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const log = new TranscriptLog({ stateDir: root, nodeId: 'm' })
    log.append('t', ev('assistant/message', { id: 'a' }))
    const file = log.fileFor('t')
    appendFileSync(file, 'this is not json\n') // 混入非转录行
    appendFileSync(file, '{"seq":77,"type":"bogus"}\n') // 手工行：seq 与物理位不再一致
    log.append('t', ev('tool/call', { id: 'c' }))
    appendFileSync(file, '{"seq":9,"type":"half') // 末尾半行
    const { events, scannedTo } = log.after('t', 0)
    assert.equal(events.length, 3) // 追加两行 + 手工行；坏行不计
    assert.deepEqual(
      events.map((e) => e.seq),
      [1, 77, 2],
    ) // 手工行以其内嵌 seq 呈现
    assert.equal(events.at(-1).event.type, 'tool/call')
    assert.ok(scannedTo >= 4) // 游标越过坏行，续读不重扫
    assert.equal(log.after('t', scannedTo).events.length, 0)
    // 尾读同样容错：半行/坏行跳过，不抛
    const tail = log.tail('t')
    assert.equal(tail.events.filter((e) => e.event.type === 'assistant/message').length, 1)
  })

  test('tail dedups same-id snapshots latest-wins, keeps adjacent ids and call/result pairs', (t) => {
    const root = tmpRoot()
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const log = new TranscriptLog({ stateDir: root, nodeId: 'm' })
    for (let i = 0; i < 5; i++) log.append('t', ev('assistant/message', { id: 'm1', data: { content: [{ type: 'text', text: `snap ${i}` }] }, ts: i }))
    log.append('t', ev('assistant/message', { id: 'm2', data: { content: [{ type: 'text', text: 'other' }] } }))
    log.append('t', ev('tool/call', { id: 'c1', data: { name: 'Bash', rawInput: { command: 'ls' } } }))
    log.append('t', ev('tool/result', { id: 'c1', data: { status: 'completed', output: 'x' } }))
    log.append('t', ev('usage', { data: { totalTokens: 9 } })) // 无 id 逐行
    const tail = log.tail('t')
    const m1 = tail.events.filter((e) => e.event.id === 'm1')
    assert.equal(m1.length, 1)
    assert.equal(m1[0].event.data.content[0].text, 'snap 4')
    const ids = tail.events.filter((e) => e.event.id).map((e) => `${e.event.type}:${e.event.id}`)
    assert.deepEqual(ids, ['assistant/message:m1', 'assistant/message:m2', 'tool/call:c1', 'tool/result:c1'])
    assert.equal(tail.events.at(-1).event.type, 'usage')
    // limit 按去重后的条数计
    assert.equal(log.tail('t', { limit: 3 }).events.length, 3)
  })

  test('taskId escapes deterministically into the file name; header keeps the original', (t) => {
    const root = tmpRoot()
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const log = new TranscriptLog({ stateDir: root, nodeId: 'mesh/id:9' })
    log.append('task/../evil', { type: 'usage', data: { x: 1 } })
    const file = log.fileFor('task/../evil')
    assert.match(file, /task_\.\._evil\.jsonl$/) // 非 [A-Za-z0-9_.-] → '_'，'.' 保留
    const head = lines(file)[0]
    assert.equal(head.taskId, 'task/../evil')
    assert.equal(head.schema, 'mesh.transcript/2')
    assert.equal(head.nodeId, 'mesh/id:9')
  })

  test('legacy-only tasks fall back to the store read path when no JSONL exists', (t) => {
    const root = tmpRoot()
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const db = new Store(join(root, 'state', 'mesh.sqlite'))
    // 不可迁移场景：log 无 store（迁移不可写目录等价路径由调用方降级）
    const detached = new TranscriptLog({ stateDir: root, nodeId: 'm' })
    assert.deepEqual(detached.tail('any'), { events: [] })
    assert.deepEqual(detached.after('any', 0), { events: [], scannedTo: 0 })
    assert.equal(detached.count('any'), 0)
    db.close()
  })

  test('transcript dirs are 0700 and files 0600', (t) => {
    const root = tmpRoot()
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const log = new TranscriptLog({ stateDir: root, nodeId: 'm' })
    log.append('t', ev('usage', { data: {} }))
    assert.equal(statSync(log.dir).mode & 0o777, 0o700)
    assert.equal(statSync(join(root, 'transcripts')).mode & 0o777, 0o700)
    assert.equal(statSync(log.fileFor('t')).mode & 0o777, 0o600)
  })
}

// ===== 截断 =====
{
  // Synthetic large payloads derived from recorded host tool rows; never real recordings.

  test('deterministic longest-leaf truncation, UTF-8, escaping, redaction and structural fallback', () => {
    const event = { type: 'tool/result', id: 't', ts: 1, data: { short: 'keep', long: 'SECRET123🎵\"\\\n'.repeat(20000), other: 'z'.repeat(40000) } }
    const opts = redact('SECRET123'),
      a = normalizeTranscriptEvent(event, opts),
      b = normalizeTranscriptEvent(event, opts)
    assert.deepEqual(a, b)
    assert.equal(a.data.short, 'keep')
    assert.equal(a.truncated, true)
    assert.ok(!JSON.stringify(a).includes('SECRET123'))
    assert.ok(!JSON.stringify(a).includes('\uFFFD'))
    assert.ok(a.data.long.endsWith('…[truncated]'))
    assert.ok(Buffer.byteLength(a.data.long) > 8192)
    assert.ok(Buffer.byteLength(JSON.stringify(a)) <= TRANSCRIPT_DEFAULTS.eventBytes)
    const many = normalizeTranscriptEvent({ type: 'x', ts: 1, data: Object.fromEntries(Array.from({ length: 64 }, (_, i) => ['k'.repeat(1000) + i, i])) })
    assert.equal(typeof many.data, 'string')
    assert.equal(many.truncated, true)
    assert.ok(Buffer.byteLength(JSON.stringify(many)) <= TRANSCRIPT_DEFAULTS.eventBytes)
  })
}
