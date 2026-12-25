// provenance: synthetic — 两个本地隔离守护，真实 IPC、HTTP；CLI 经进程内 main 调用。
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { provide } from '@agent-mesh/host'
import { connect } from '@agent-mesh/infra/ipc'
import { $assistantBrain } from '../packages/assistant/brain/lib/api.js'
import { createScriptedBrain, fakeBrainConfig } from './helpers/scripted-brain.mjs'
import { cliMain, node, operator, until } from './helpers.mjs'

test('从节点只转发 operator，主节点拒绝转发来的 host，CLI 改设置与网页走同一条命令', async (t) => {
  const main = await node(t, {
    ports: [
      provide(
        $assistantBrain,
        createScriptedBrain(async () => ({ content: '收到', toolCalls: [] })),
      ),
    ],
    config: {
      nodeId: 'main',
      alias: 'main',
      topology: { primary: 'main' },
      automation: { enabled: true, assistant: { enabled: true, brain: fakeBrainConfig() } },
    },
  })
  const edge = await node(t, {
    config: {
      nodeId: 'edge',
      alias: 'edge',
      topology: { primary: 'main' },
      peers: { main: { alias: 'main', baseUrl: main.http.url, secretEnv: 'TEST_TOKEN' } },
    },
  })
  const host = { id: 'host', agentId: 'one', deliveryMode: 'manual-inbox' }
  await assert.rejects(edge.host.command({ ...host, agentId: 'two' }, 'assistant.view', { operator: true }), { code: -32004 })
  // 独立控制台经 operator 访问助理。
  await assert.rejects(main.host.command(host, 'assistant.view'), { code: -32004 })
  await assert.rejects(edge.host.command(host, 'assistant.turn', { text: '冒用' }), { code: -32004 })
  const { turnId } = await edge.host.command(operator, 'assistant.turn', { text: '测试转发' })
  await until(async () => (await main.host.command(operator, 'assistant.view')).conversation.turns.some((x) => x.id === turnId))
  assert.equal((await edge.host.command(operator, 'assistant.view')).conversation.turns[0].input, '测试转发')
  const cli = async (...args) =>
    (await cliMain(['assistant', ...args, '--socket', main.socket, '--admin-file', join(main.config.stateDir, 'operator.json')])).stdout
  const file = join(main.config.stateDir, 'input.txt')
  // 附件经 IPC、从节点转发和 HTTP 各层上限都放得下一整块；停止与视图字段同样转发。
  const edgeClient = await connect(edge.socket, { role: 'operator', token: edge.adminToken })
  t.after(() => edgeClient.close())
  const viaEdge = (method, args) => edgeClient.request('command', { method, args })
  const chunk = Buffer.alloc(256 * 1024, 1)
  const part = await viaEdge('assistant.upload', { name: 'a.bin', size: chunk.length + 1, offset: 0, data: chunk.toString('base64') })
  const whole = await viaEdge('assistant.upload', { uploadId: part.id, offset: chunk.length, data: 'AA==' })
  assert.deepEqual(whole, { id: part.id, received: chunk.length + 1, name: 'a.bin', size: chunk.length + 1, image: false })
  const sentTurn = await viaEdge('assistant.turn', { text: '', attachments: [part.id] })
  await until(async () => (await viaEdge('assistant.view', {})).conversation.turns.some((x) => x.id === sentTurn.turnId))
  // 从节点的控制台也能取到主节点上的附件，超过一段的接着读。
  const { id: fileId } = (await viaEdge('assistant.view', {})).conversation.turns.find((x) => x.id === sentTurn.turnId).files[0]
  const big = await viaEdge('assistant.file', { turnId: sentTurn.turnId, fileId })
  assert.deepEqual(
    [big.name, big.type, big.size, Buffer.from(big.data, 'base64').length],
    ['a.bin', 'application/octet-stream', chunk.length + 1, chunk.length + 1],
  )
  assert.equal((await viaEdge('assistant.file', { turnId: sentTurn.turnId, fileId, offset: chunk.length })).data, 'AA==')
  await assert.rejects(main.host.command(host, 'assistant.file', { turnId: sentTurn.turnId, fileId }), { code: -32004 })
  assert.deepEqual(await viaEdge('assistant.turn.stop', { turnId: sentTurn.turnId }), { stopped: false })
  assert.equal((await viaEdge('assistant.view', {})).voiceAvailable, false)
  await assert.rejects(viaEdge('assistant.voice.open', {}), { code: -32004 })
  await assert.rejects(main.host.command(host, 'assistant.voice.open', {}), { code: -32004 })
  for (const key of ['persona', 'rules']) {
    const fallback = await cli(key, 'show')
    writeFileSync(file, key)
    await cli(key, 'set', '--input', file)
    assert.equal(await cli(key, 'show'), key)
    await cli(key, 'reset')
    await cli(key, 'reset')
    assert.equal(await cli(key, 'show'), fallback)
    assert.ok(fallback.length > 20)
  }
  assert.ok(JSON.parse(await cli('try', '--text', '你好')).turnId)
})
