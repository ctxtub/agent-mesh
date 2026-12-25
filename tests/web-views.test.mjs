// 控制台视图层：作用域、移动端布局。

import assert from 'node:assert/strict'
import test from 'node:test'
import { MOBILE_QUERY, masterDetailListHash, masterDetailPane } from '../apps/web/src/lib/mobile-layout.js'

// ===== web-scope =====
{
  const meshes = [
    { ok: true, local: true, nodeId: 'mac-primary', alias: 'mac' },
    { ok: true, nodeId: 'cloud-primary', alias: 'cloud' },
    { ok: true, nodeId: 'laptop-primary', alias: 'laptop' },
  ]

  test('节点范围：all 不过滤；local 与 nodeId 都解析到同一节点的全部写法', async () => {
    const { scopeKeys, inScope } = await import('../apps/web/src/model/scope.js')
    assert.equal(scopeKeys(meshes, 'all'), null)
    const local = scopeKeys(meshes, 'local')
    for (const k of ['local', 'mac-primary', 'mac']) assert.ok(local.has(k), k)
    assert.ok(inScope(local, 'mac'))
    assert.ok(!inScope(local, 'laptop-primary'))
    assert.ok(inScope(scopeKeys(meshes, 'laptop-primary'), 'laptop'))
  })

  test('技能：只留装在该节点 Agent 上的技能', async () => {
    const { scopeKeys, skillInScope } = await import('../apps/web/src/model/scope.js')
    const row = {
      distributions: [
        { targetAgentId: 'cloud/alpha', targetNodeId: 'cloud-primary' },
        { targetAgentId: 'laptop/dsh', targetNodeId: 'laptop-primary' },
      ],
    }
    assert.ok(skillInScope(scopeKeys(meshes, 'laptop-primary'), row))
    assert.ok(!skillInScope(scopeKeys(meshes, 'local'), row))
    assert.ok(skillInScope(null, { distributions: [] }))
  })

  test('远程执行：只留在该节点上执行的会话（由它发起、在别处执行的归目标节点）', async () => {
    const { scopeKeys, sessionInScope } = await import('../apps/web/src/model/scope.js')
    const mac = scopeKeys(meshes, 'local')
    assert.ok(sessionInScope(mac, { fromNode: 'cloud', node: 'mac-primary' }))
    assert.ok(sessionInScope(mac, { fromNode: 'mac', from: 'mac/codex', node: 'mac-primary' }))
    assert.ok(!sessionInScope(mac, { fromNode: 'mac', from: 'mac/codex', node: 'laptop-primary' }))
    assert.ok(sessionInScope(null, { node: 'laptop-primary' }))
  })

  test('技能变更：只留下发/撤下到该节点 Agent 的变更，写入节点不算', async () => {
    const { scopeKeys, changeInScope } = await import('../apps/web/src/model/scope.js')
    const mac = scopeKeys(meshes, 'local')
    assert.ok(changeInScope(mac, { mesh: 'cloud-primary', results: [{ agent: 'mac/codex' }] }))
    assert.ok(!changeInScope(mac, { mesh: 'cloud-primary', results: [{ agent: 'laptop/dsh' }] }))
    assert.ok(!changeInScope(mac, { mesh: 'local', results: [{ agent: 'cloud/alpha' }] }))
    assert.ok(!changeInScope(mac, { mesh: 'local', results: [] }))
  })

  test('任务：单节点查询带该节点的 nodeId 作 targetNode；全部不带；节点列表未到返回 null', async () => {
    const { taskTargetNode } = await import('../apps/web/src/model/scope.js')
    assert.equal(taskTargetNode(meshes, 'all'), undefined)
    assert.equal(taskTargetNode(meshes, 'local'), 'mac-primary')
    assert.equal(taskTargetNode(meshes, 'cloud-primary'), 'cloud-primary')
    assert.equal(taskTargetNode([], 'cloud-primary'), null)
  })

  test('技能计数与技能页同口径：读全部后只计装在该节点上的，全失败或空结果返回 null 而不是 0', async () => {
    const { scopedSkillCount } = await import('../apps/web/src/app/nav-counts.js')
    const items = [
      { name: 'a', version: '1', distributions: [{ targetAgentId: 'mac/codex', targetNodeId: 'mac-primary', status: 'synced' }] },
      { name: 'b', version: '1', distributions: [{ targetAgentId: 'cloud/alpha', targetNodeId: 'cloud-primary', status: 'synced' }] },
      { name: 'c', version: '1', distributions: [] },
    ]
    const all = meshes.map((m) => ({ ...m, result: { items } }))
    assert.equal(scopedSkillCount(all, 'all'), 3)
    assert.equal(scopedSkillCount(all, 'local'), 1)
    assert.equal(scopedSkillCount(all, 'cloud-primary'), 1)
    assert.equal(scopedSkillCount(all, 'laptop-primary'), 0)
    assert.equal(scopedSkillCount([], 'all'), null)
    assert.equal(scopedSkillCount(null, 'all'), null)
    assert.equal(scopedSkillCount([{ ok: false, nodeId: 'laptop-primary', error: '观察失败' }], 'all'), null)
  })

  test('会话列表的节点名用别名，不显示控制台内部取值 local', async () => {
    const { mergeConversations } = await import('../apps/web/src/model/conversation-model.js')
    const convs = mergeConversations([], [{ mesh: 'local', alias: 'mac', nodeId: 'mac-primary', items: [{ id: 't1', agent: 'coder', state: 'completed' }] }])
    assert.equal(convs[0].to.node, 'mac')
    assert.equal(convs[0].received.mesh, 'local')
  })
}

// ===== web-mobile-layout =====
{
  test('mobile layout uses the strict 768px media query', () => {
    assert.equal(MOBILE_QUERY, '(width < 768px)')
  })

  test('mobile master-detail requires an explicit selection', () => {
    assert.equal(masterDetailPane(false, ''), 'both')
    assert.equal(masterDetailPane(false, 'example'), 'both')
    assert.equal(masterDetailPane(true, ''), 'list')
    assert.equal(masterDetailPane(true, 'example'), 'detail')
  })

  test('back targets preserve task filters and remove skill detail parameters', () => {
    assert.equal(masterDetailListHash('#/tasks/laptop%2Fcodex?q=mesh'), '#/tasks?q=mesh')
    assert.equal(masterDetailListHash('#/tasks/example'), '#/tasks')
    assert.equal(masterDetailListHash('#/skills?skill=mesh&tab=files'), '#/skills')
    assert.equal(masterDetailListHash('#/skills?skill=mesh&tab=files&extra=1'), '#/skills?extra=1')
    assert.equal(masterDetailListHash('#/overview'), '#/overview')
  })
}
