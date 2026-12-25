// 最小回环演示：两台隔离的节点，主节点存技能并派一个任务，从节点上的执行者读技能后完成。
// 不调模型，不用真实凭据，不装服务。
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { sleep } from '@agent-mesh/kernel/crypto'
import { FixtureDriver, link, node, operator, until } from '../tests/helpers.mjs'

let source, target
try {
  source = await node(null, {
    config: {
      nodeId: 'demo-mac',
      alias: 'mac',
      topology: { primary: 'mac' },
    },
  })

  target = await node(null, {
    config: {
      nodeId: 'demo-cloud',
      alias: 'cloud',
      peers: { 'demo-mac': { alias: 'mac', baseUrl: source.http.url, secretEnv: 'TEST_TOKEN' } },
      topology: { primary: 'mac' },
    },
    drivers: new Map([
      [
        'one',
        new FixtureDriver(async (j) => {
          // 执行者经自己的 Mesh 工具读技能，请求由从节点转给主节点。
          const skillRef = /[a-z0-9-]+:skl_[a-z0-9-]+/.exec(j.text)?.[0]
          const skill = skillRef ? await j.call('skill.read', { ref: skillRef }) : null
          await sleep(80)
          return {
            state: 'completed',
            text: `fixture review finished with skill: ${skill?.skillMd?.trim() ?? 'none'} / context: ${j.text}`,
          }
        }),
      ],
    ]),
  })

  link(source, 'cloud', target)
  link(target, 'mac', source)

  const skill = await source.host.command(operator, 'skill.update', {
    name: 'fixture-review-skill',
    description: '演示技能',
    text: '完成评审时必须在回复中包含暗号 FIXTURE-SKILL-OK。',
  })
  console.log(JSON.stringify({ stage: 'skill-ready', skillRef: skill.ref }))

  const result = await source.host.command(operator, 'task.send', {
    to: 'cloud/one',
    text: `先读取技能 ${skill.ref} 并严格按技能执行，评审约束：保持最小实现。`,
    waitMs: 0,
  })
  console.log(JSON.stringify({ stage: 'submitted', disposition: result.disposition }))

  await until(() => source.store.all('inbox').length === 1)
  const final = await source.host.command(operator, 'task.get', { ref: result.taskRef })
  const text = final.task.artifacts?.[0]?.parts[0].text ?? ''
  console.log(JSON.stringify({ stage: 'result', disposition: final.disposition, text }))
  assert.equal(final.disposition, 'completed')
  assert.match(text, /FIXTURE-SKILL-OK/)
} finally {
  for (const n of [source, target].filter(Boolean)) {
    await n.close()
    rmSync(n.test.directory, { recursive: true, force: true })
  }
}
