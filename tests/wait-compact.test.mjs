import assert from 'node:assert/strict'
import test from 'node:test'
import { TOOLS, validateToolArgs } from '@agent-mesh/contracts/commands'
import { S } from '@agent-mesh/kernel/a2a'
import { MeshError } from '@agent-mesh/kernel/errors'
import { parse } from '../apps/cli/lib/args.js'
import { waitTask } from '../packages/collab/delegation/lib/commands.js'
import { compactEnvelope } from '../packages/collab/delegation/lib/envelope.js'
import { FixtureDriver, hostFixture, node, operator } from './helpers.mjs'

test('契约边界：三处契约上限放宽到 600000（600000 通过，600001 拒绝）', () => {
  const taskSend = TOOLS.find((t) => t.name === 'agent_mesh_task_send')
  const taskInput = TOOLS.find((t) => t.name === 'agent_mesh_task_input')
  const taskWait = TOOLS.find((t) => t.name === 'agent_mesh_task_wait')

  assert.ok(taskSend && taskInput && taskWait)

  const checkBound = (prop, val) => Number.isInteger(val) && val >= prop.minimum && val <= prop.maximum

  // 1. task_send.waitMs（契约 JSON Schema 边界：600000 通过，600001 拒绝）
  assert.equal(checkBound(taskSend.inputSchema.properties.waitMs, 600000), true)
  assert.equal(checkBound(taskSend.inputSchema.properties.waitMs, 600001), false)
  assert.equal(taskSend.inputSchema.properties.waitMs.maximum, 600000)

  // 2. task_input.waitMs（契约 JSON Schema 边界：600000 通过，600001 拒绝）
  assert.equal(checkBound(taskInput.inputSchema.properties.waitMs, 600000), true)
  assert.equal(checkBound(taskInput.inputSchema.properties.waitMs, 600001), false)
  assert.equal(taskInput.inputSchema.properties.waitMs.maximum, 600000)

  // 3. task_wait.timeoutMs（契约 JSON Schema 边界：600000 通过，600001 拒绝）
  assert.equal(checkBound(taskWait.inputSchema.properties.timeoutMs, 600000), true)
  assert.equal(checkBound(taskWait.inputSchema.properties.timeoutMs, 600001), false)
  assert.equal(taskWait.inputSchema.properties.timeoutMs.maximum, 600000)

  // 4. compact 参数在 task_get 与 task_wait 允许布尔值
  const taskGet = TOOLS.find((t) => t.name === 'agent_mesh_task_get')
  assert.ok(taskGet)
  assert.equal(taskGet.inputSchema.properties.compact.type, 'boolean')
  assert.equal(taskWait.inputSchema.properties.compact.type, 'boolean')
  assert.doesNotThrow(() => validateToolArgs(taskGet, { ref: 'task:1', compact: true }))
  assert.doesNotThrow(() => validateToolArgs(taskGet, { ref: 'task:1', compact: false }))
  assert.doesNotThrow(() => validateToolArgs(taskWait, { ref: 'task:1', compact: true }))
  assert.throws(
    () => validateToolArgs(taskGet, { ref: 'task:1', unknownKey: true }),
    (e) => /Unknown argument/.test(e.message),
  )
})

const outOfRange = (e) => e instanceof MeshError && e.code === -32602 && /0\.\.600000/.test(e.message)

test('task.send 与 task.input 的 waitMs：600000 通过、600001 拒绝', async (t) => {
  const mesh = await node(t, { drivers: new Map([['one', new FixtureDriver(async () => ({ state: 'input-required', text: '还要什么？' }))]]) })
  const send = (waitMs) => mesh.host.command(operator, 'task.send', { to: 'test/one', text: 'hi', waitMs })
  await assert.rejects(send(600001), outOfRange)
  assert.deepEqual(mesh.store.all('delegations'), [], '越界时不留下委派记录')
  const sent = await send(600000)
  assert.equal(sent.disposition, 'input-required')
  await assert.rejects(mesh.host.command(operator, 'task.input', { ref: sent.delegationRef, text: 'more', waitMs: 600001 }), outOfRange)
})

test('task.wait 的 timeoutMs：600000 通过、600001 拒绝', async (t) => {
  const { host, ctx } = await hostFixture(t)
  t.mock.method(ctx.meshDelegations, 'get', async () => ({ disposition: 'completed' }))
  const res = await host.command(operator, 'task.wait', { ref: 'task:1', timeoutMs: 600000 })
  assert.equal(res.disposition, 'completed')
  await assert.rejects(host.command(operator, 'task.wait', { ref: 'task:1', timeoutMs: 600001 }), outOfRange)
})

test('task.wait 取消本次轮询并中断正在读取的快照', async (t) => {
  const { host, ctx } = await hostFixture(t)
  const controller = new AbortController()
  const started = Promise.withResolvers()
  t.mock.method(ctx.meshDelegations, 'get', (_scope, _ref, refresh, signal) => {
    assert.equal(refresh, true)
    return new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      started.resolve()
    })
  })
  const result = host.command({ id: 'scope1' }, 'task.wait', { ref: 'task:1' }, controller.signal)
  await started.promise
  controller.abort()
  await assert.rejects(result, { reason: 'CANCELLED' })
  assert.equal(host.signal.aborted, false)
})

test('task.wait 退避机制：前 30 秒 1 秒间隔，之后 5 秒间隔，到期按 deadline 返回', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000000 })
  try {
    const delays = []
    const start = 1000000
    const deadline = start + 45000
    let lastTime = Date.now()
    const delegations = {
      get: async () => {
        const now = Date.now()
        if (now > start) {
          delays.push({ ms: now - lastTime, elapsed: lastTime - start })
        }
        lastTime = now
        if (now < deadline) {
          const step = now - start < 30000 ? 1000 : 5000
          const waitMs = Math.min(step, deadline - now)
          setImmediate(() => {
            t.mock.timers.tick(waitMs)
          })
        }
        return {
          disposition: 'pending',
          delegationRef: 'delegation:1',
          task: { id: 't1', status: { state: S.WORKING } },
        }
      },
    }

    const scope = { id: 'scope1', operator: true }
    // 超时时间设为 45000（45 秒）：前 30 秒应走 30 次 1000ms 间隔，之后走 3 次 5000ms 间隔到达 45 秒
    const res = await waitTask(delegations, scope, { ref: 'task:1', timeoutMs: 45000, compact: true }, new AbortController().signal)

    assert.equal(res.disposition, 'pending')
    assert.ok(res.task)
    // 验证 compact 生效：无 history 与 artifacts
    assert.equal(res.task.history, undefined)
    assert.equal(res.task.artifacts, undefined)

    // 验证延迟序列：前 30 次均为 1000ms，其后均为 5000ms
    assert.equal(delays.length, 33)
    for (let i = 0; i < 30; i++) {
      assert.equal(delays[i].ms, 1000, `第 ${i + 1} 次间隔应为 1000ms`)
      assert.ok(delays[i].elapsed < 30000, `第 ${i + 1} 次休眠时距开始应小于 30s`)
    }
    for (let i = 30; i < 33; i++) {
      assert.equal(delays[i].ms, 5000, `第 ${i + 1} 次间隔应为 5000ms`)
      assert.ok(delays[i].elapsed >= 30000, `第 ${i + 1} 次休眠时距开始应 >= 30s`)
    }

    // 最终时间恰好到达 1000000 + 45000
    assert.equal(Date.now(), 1045000)
  } finally {
    t.mock.timers.reset()
  }
})

test('compactEnvelope：精简结构、history/artifacts 移除、status.message 截断与 truncated 标记、approval/failureCode 保留', () => {
  const longText = 'x'.repeat(2500)
  const sampleEnvelope = {
    schemaVersion: 'mesh.command/2',
    disposition: 'auth-required',
    delegationRef: 'delegation:123',
    taskRef: 'task:123',
    source: { nodeId: 'node-a', agentId: 'agent-1' },
    target: { nodeId: 'node-b', agentId: 'agent-2' },
    conversation: 'conv-1',
    message: {
      messageId: 'final-msg-1',
      role: 'ROLE_AGENT',
      parts: [{ text: 'final response message' }],
    },
    delivery: { mode: 'manual-inbox', status: 'auth-paused' },
    progress: { lastActivityAt: 123456789, lastActivityKind: 'event', silentForMs: 100 },
    task: {
      id: 'task-native-1',
      contextId: 'ctx-1',
      status: {
        state: S.INPUT_REQUIRED,
        timestamp: 999999999,
        message: {
          role: 'ROLE_AGENT',
          parts: [{ text: longText }],
        },
      },
      metadata: {
        failureCode: 'ERR_AUTH_TIMEOUT',
        approval: { id: 'appr-1', tool: 'write_file' },
        internalCost: 0.42,
        tokensUsed: 12000,
        extraTrace: 'should be removed',
      },
      history: [
        { role: 'ROLE_USER', parts: [{ text: 'initial prompt that is very long' }] },
        { role: 'ROLE_AGENT', parts: [{ text: 'intermediate thinking' }] },
      ],
      artifacts: [
        { artifactId: 'art-1', parts: [{ text: 'file contents 1' }] },
        { artifactId: 'art-2', parts: [{ text: 'file contents 2' }] },
      ],
    },
  }

  const compacted = compactEnvelope(sampleEnvelope)

  // 1. 顶层 message 保留，其它顶层字段完整保留
  assert.equal(compacted.schemaVersion, 'mesh.command/2')
  assert.equal(compacted.disposition, 'auth-required')
  assert.equal(compacted.delegationRef, 'delegation:123')
  assert.equal(compacted.taskRef, 'task:123')
  assert.deepEqual(compacted.source, sampleEnvelope.source)
  assert.deepEqual(compacted.message, sampleEnvelope.message)
  assert.deepEqual(compacted.delivery, sampleEnvelope.delivery)
  assert.deepEqual(compacted.progress, sampleEnvelope.progress)

  // 2. task 替换为精简形态
  const cTask = compacted.task
  assert.equal(cTask.id, 'task-native-1')
  assert.equal(cTask.contextId, 'ctx-1')
  assert.equal(cTask.status.state, S.INPUT_REQUIRED)
  assert.equal(cTask.status.timestamp, 999999999)

  // 3. history 与 artifacts 彻底移除
  assert.equal(cTask.history, undefined)
  assert.equal(cTask.artifacts, undefined)

  // 4. status.message 截断到 2000 字符加 …，附 truncated: true
  assert.equal(cTask.status.message.text.length, 2001) // 2000 个 'x' + '…'
  assert.equal(cTask.status.message.text, 'x'.repeat(2000) + '…')
  assert.equal(cTask.status.message.truncated, true)

  // 5. metadata 仅保留 failureCode 与 approval
  assert.deepEqual(cTask.metadata, {
    failureCode: 'ERR_AUTH_TIMEOUT',
    approval: { id: 'appr-1', tool: 'write_file' },
  })
  assert.equal(cTask.metadata.internalCost, undefined)
  assert.equal(cTask.metadata.tokensUsed, undefined)

  // 6. 短文本 status.message：不截断且 truncated 为 false
  const shortEnvelope = {
    ...sampleEnvelope,
    task: {
      ...sampleEnvelope.task,
      status: {
        state: S.WORKING,
        timestamp: 100,
        message: { parts: [{ text: 'short status text' }] },
      },
      metadata: {},
    },
  }
  const compactShort = compactEnvelope(shortEnvelope)
  assert.equal(compactShort.task.status.message.text, 'short status text')
  assert.equal(compactShort.task.status.message.truncated, false)
  assert.equal(compactShort.task.metadata, undefined)

  // 7. 无 task 时的稳健性
  assert.equal(compactEnvelope({ disposition: 'uncertain', task: null }).task, null)
})

test('CLI parse 支持 --compact，task.get 缺省返回完整结果', async (t) => {
  const p1 = parse(['task', 'wait', 'task:abc', '--compact', '--timeout', '120s'])
  assert.equal(p1.flags.compact, true)
  assert.equal(p1.flags.timeout, '120s')

  const p2 = parse(['task', 'get', 'task:abc', '--compact'])
  assert.equal(p2.flags.compact, true)

  const p3 = parse(['task', 'get', 'task:abc'])
  assert.equal(p3.flags.compact, undefined)

  const envelope = {
    disposition: 'completed',
    task: {
      id: 't1',
      contextId: 'c1',
      status: { state: S.COMPLETED },
      history: [{ text: 'should remain when compact is false' }],
    },
  }
  const { host, ctx } = await hostFixture(t)
  t.mock.method(ctx.meshDelegations, 'get', async () => envelope)
  assert.deepEqual(await host.command(operator, 'task.get', { ref: 'task:1' }), envelope)
  const compacted = await host.command(operator, 'task.get', { ref: 'task:1', compact: true })
  assert.equal(compacted.task.history, undefined)
  assert.equal(compacted.task.id, 't1')
})

test('compactEnvelope：最终回复保留为 task.reply（reply 制品优先，缺失回退最后一条 ROLE_AGENT，超长截断）', () => {
  const env = (task) => ({
    disposition: 'completed',
    message: null,
    task: { id: 't', contextId: 'c', status: { state: 'TASK_STATE_COMPLETED', message: { parts: [{ text: 'Completed' }] } }, ...task },
  })
  const a = compactEnvelope(
    env({
      artifacts: [
        { name: 'other', parts: [{ text: 'x' }] },
        { name: 'reply', parts: [{ text: 'FINAL_OK' }] },
      ],
      history: [{ role: 'ROLE_AGENT', parts: [{ text: 'old' }] }],
    }),
  )
  assert.deepEqual(a.task.reply, { text: 'FINAL_OK', truncated: false })
  assert.equal(a.task.artifacts, undefined)
  assert.equal(a.task.history, undefined)
  const b = compactEnvelope(
    env({
      history: [
        { role: 'ROLE_USER', parts: [{ text: 'q' }] },
        { role: 'ROLE_AGENT', parts: [{ text: 'A1' }] },
        { role: 'ROLE_AGENT', parts: [{ text: 'A2' }] },
        { role: 'ROLE_USER', parts: [{ text: 'q2' }] },
      ],
    }),
  )
  assert.equal(b.task.reply.text, 'A2')
  const c = compactEnvelope(env({ artifacts: [{ name: 'reply', parts: [{ text: 'z'.repeat(20005) }] }] }))
  assert.equal(c.task.reply.truncated, true)
  assert.equal(c.task.reply.text.length, 20001)
  assert.equal(compactEnvelope(env({})).task.reply, undefined)
})

test('compactEnvelope：compact 回复兜底（无 reply 制品且无 ROLE_AGENT 时，唯一未命名制品兜底；多个未命名时不猜；reply 命名制品优先）', () => {
  const env = (task) => ({
    disposition: 'completed',
    message: null,
    task: { id: 't', contextId: 'c', status: { state: 'TASK_STATE_COMPLETED', message: { parts: [{ text: 'Completed' }] } }, ...task },
  })

  // 1. 唯一未命名制品取到
  const singleUnnamed = compactEnvelope(
    env({
      artifacts: [{ parts: [{ text: 'UNNAMED_ONLY' }] }],
    }),
  )
  assert.deepEqual(singleUnnamed.task.reply, { text: 'UNNAMED_ONLY', truncated: false })

  // 2. 多个未命名制品时不取
  const multipleUnnamed = compactEnvelope(
    env({
      artifacts: [{ parts: [{ text: 'UNNAMED_1' }] }, { parts: [{ text: 'UNNAMED_2' }] }],
    }),
  )
  assert.equal(multipleUnnamed.task.reply, undefined)

  // 3. 已有 reply 命名制品时仍优先命名制品
  const namedAndUnnamed = compactEnvelope(
    env({
      artifacts: [{ name: 'reply', parts: [{ text: 'NAMED_REPLY' }] }, { parts: [{ text: 'UNNAMED_IGNORE' }] }],
    }),
  )
  assert.deepEqual(namedAndUnnamed.task.reply, { text: 'NAMED_REPLY', truncated: false })
})
