/** 插件自己登记：不经清单、直接挂到上下文上也能用，卸载后登记随之撤销。 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { definePlugin } from '@agent-mesh/host'
import shell from '@agent-mesh/shell'
import tasks from '@agent-mesh/tasks'
import { hostFixture } from './helpers.mjs'

const operator = { id: 'operator', operator: true }

test('单独挂载和卸载一个插件，命令、节点方法、观察段和服务随之出现和消失', async (t) => {
  const { host } = await hostFixture(t, { capabilities: [tasks] })
  const sessions = () => host.command(operator, 'shell.sessions')
  const absent = async () => {
    await assert.rejects(sessions(), /Unknown Mesh command/)
    await assert.rejects(host.nodeRpc('peer', 'mesh.shell.kill'), /Not found/)
    await assert.rejects(host.observation.local('shell'), /Unknown observe section/)
    assert.equal(host.ctx.get('meshShell'), undefined)
  }
  await absent()

  for (let round = 0; round < 2; round++) {
    const fiber = host.ctx.plugin(shell)
    await fiber.await()
    assert.deepEqual(await sessions(), { sessions: [] })
    assert.deepEqual(await host.observation.local('shell'), { sessions: [], audit: [] })
    await assert.rejects(host.nodeRpc('peer', 'mesh.shell.kill'), (error) => !/Not found/.test(error.message))
    assert.ok(host.ctx.get('meshShell'))

    await fiber.dispose()
    await absent()
  }
})

test('命令重名时挂载失败，已有的登记不受影响', async (t) => {
  const { host } = await hostFixture(t, { capabilities: [tasks, shell] })
  const clash = definePlugin({ name: 'mesh-clash', commands: { 'clash.one': { run: () => 1 }, 'shell.sessions': { run: () => 'stolen' } } })
  await assert.rejects(async () => host.ctx.plugin(clash).await(), /Duplicate command: shell\.sessions \(mesh-shell, mesh-clash\)/)
  assert.deepEqual(await host.command(operator, 'shell.sessions'), { sessions: [] })
  await assert.rejects(host.command(operator, 'clash.one'), /Unknown Mesh command/)
})

test('启动失败时抛出插件的原始错误', async (t) => {
  const broken = definePlugin({
    name: 'mesh-broken',
    apply: (ctx) =>
      void ctx.on('mesh/start', () => {
        throw new Error('start failed')
      }),
  })
  const { host } = await hostFixture(t, { capabilities: [tasks], extra: [broken] })
  await assert.rejects(host.start(), { message: 'start failed' })
})
