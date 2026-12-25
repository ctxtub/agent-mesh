// 控制台模型层：变更、调度、执行、MCP、分页、设置、技能、模型目录、任务力度。

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { SERVICE_TIERS as DAEMON_TIERS, modelName } from '@agent-mesh/kernel/model-id'
import { mcpBadge } from '../apps/web/src/app/nav-counts.js'
import { parseShortcut } from '../apps/web/src/app/shortcuts.js'
import { agentSettings } from '../apps/web/src/features/agents/settings-model.js'
import { callFailure, callOutcome, callPage, callParams, callTool, hasCalls } from '../apps/web/src/features/library/mcp-calls-model.js'
import { buildChanges, filterChanges, skillNameOf } from '../apps/web/src/features/records/changes-model.js'
import { buildHistory, buildLive, commandGist, failedOnly, foldRepeats, party, reasonText, settledOnly } from '../apps/web/src/features/records/exec-model.js'
import { fmtTime } from '../apps/web/src/lib/format.js'
import { clampPage, pageCount, pageItems, readPager, slicePage, totalText, writePager } from '../apps/web/src/lib/pager-model.js'
import { statusOf } from '../apps/web/src/lib/status.js'
import { agentsRouteHash, readAgentsRoute } from '../apps/web/src/model/agents-route.js'
import { taskEffortLabel } from '../apps/web/src/model/conversation-model.js'
import {
  activeCooldowns,
  candidateGroups,
  confidenceOf,
  cooldownView,
  difficultyBars,
  dispatchEvidence,
  dispatchFailureReason,
  dispatchRows,
  failureJudgementOf,
  judgementText,
  meshPages,
  modelRows,
  nextOffsetOf,
  policyLayers,
  policyVersionLine,
  policyView,
  resultOf,
  schedulerView,
  selectedOf,
  sharedPolicy,
  taskHref,
  usageSummary,
} from '../apps/web/src/model/dispatch-model.js'
import {
  agentInstalls,
  agentOwners,
  groupOwnersByNode,
  installationOwners,
  installedCount,
  libraryRows,
  parseOrigin,
  sortLibraryRows,
  versionRows,
} from '../apps/web/src/model/library-model.js'
import { mcpsRoute, skillsRoute } from '../apps/web/src/model/library-route.js'
import { hasMissingEnv, mcpRows, paramsOf, shellLine, splitEnvRefs } from '../apps/web/src/model/mcp-model.js'
import {
  agentModelCount,
  agentQuotaForModel,
  groupModelCatalog,
  hasCallerModelCatalog,
  mergeModelCatalog,
  modelCatalogStatus,
  modelIdName,
  SERVICE_TIERS,
  sortedAgentPills,
} from '../apps/web/src/model/model-catalog.js'
import { mergeAgentRows } from '../apps/web/src/model/overview-model.js'
import { groupFiles, isPreviewable, isSensitiveFile, splitFrontmatter } from '../apps/web/src/model/skill-model.js'

// ===== web-changes-model =====
{
  // 夹具取自真实观察段形状（精简）；_node 为合并行所属节点
  let seq = 1
  const T0 = 1_794_676_500_000
  const row = (node, at, op, ref, event) => ({ seq: seq++, at: T0 + at, ref, op, event, _node: node, _mesh: node, _key: `${node}:${seq}` })
  const S = 1000
  const MIN = 60 * S
  const dist = (node, at, name, agent, version = '3.22.0') =>
    row(node, at, 'distribute', `cloud-primary:skl_${name}`, {
      name,
      version,
      targetNodeId: node,
      targetAgentId: agent,
      targetPath: `/x/${agent}/${name}`,
      status: 'synced',
    })

  test('不是变更的记录被忽略', () => {
    assert.deepEqual(buildChanges([row('mac', 0, 'read', 'cloud-primary:skl_a', { op: 'list' })]), [])
  })

  test('技能名取 event.name，缺省从 ref 的 skl_ 之后取', () => {
    assert.equal(skillNameOf({ ref: 'cloud-primary:skl_synthetic-skill', event: {} }), 'synthetic-skill')
    assert.equal(skillNameOf({ ref: 'cloud-primary:skl_old', event: { name: 'new' } }), 'new')
  })

  test('更新并入跨节点下发：版本取下发记录，写出 Agent 数和节点数，操作者是管理员', () => {
    const rows = [
      row('cloud', 0, 'overwrite', 'cloud-primary:skl_agent-mesh', { files: 1, bytes: 39327, origin: { nodeId: 'cloud-primary' } }),
      dist('cloud', 200, 'agent-mesh', 'cloud/dsh'),
      dist('cloud', 300, 'agent-mesh', 'cloud/claude'),
      dist('laptop', 70 * S, 'agent-mesh', 'laptop/codex'),
      dist('mac', 4 * MIN, 'agent-mesh', 'mac/codex'),
      dist('mac', 4 * MIN + 1, 'agent-mesh', 'mac/codex'), // 同一 Agent 重复只算一个
      dist('mac', 4 * MIN + 2, 'agent-mesh', 'mac/*'), // 节点副本不算 Agent
    ]
    const out = buildChanges(rows)
    assert.equal(out.length, 1)
    const [e] = out
    assert.equal(e.text, '到 v3.22.0 · 1 个文件 38.4 KB · 已下发到 4 个 Agent、3 个节点')
    assert.equal(e.operator, null)
    assert.equal(e.category, 'write')
    assert.deepEqual(
      e.results.map(({ node, agent }) => `${node}/${agent}`),
      ['cloud/dsh', 'cloud/claude', 'laptop/codex', 'mac/codex', 'mac/节点副本'],
    )
    assert.deepEqual([e.results[0].path, e.results[0].folder], ['/x/cloud/dsh/agent-mesh', '/x/cloud/dsh'])
    assert.equal(e.mesh, 'cloud')
  })

  test('节点副本写成「节点副本」；只有节点副本时按节点计数', () => {
    const rows = [
      row('cloud', 0, 'delete', 'cloud-primary:skl_n', { name: 'n' }),
      row('cloud', 100, 'undistribute', 'cloud-primary:skl_n', { name: 'n', targetAgentId: 'cloud/*', targetPath: '/n', reason: 'deleted' }),
      dist('cloud', 60 * MIN, 'solo', 'cloud/*', '1.2.0'),
    ]
    assert.deepEqual(
      buildChanges(rows).map((e) => e.text),
      ['到 cloud/节点副本 · v1.2.0', '已从 1 个节点撤下'],
    )
  })

  test('超过 5 分钟的下发自成一条；其它技能的下发不并入', () => {
    const rows = [
      row('cloud', 0, 'overwrite', 'cloud-primary:skl_a', { files: 2, bytes: 10 }),
      dist('laptop', 5 * MIN + 1000, 'a', 'laptop/codex'),
      dist('laptop', 10 * S, 'b', 'laptop/codex'),
    ]
    const out = buildChanges(rows)
    assert.equal(out.length, 3)
    assert.equal(out.find((e) => e.skill === 'a' && e.kind === 'update').text, '2 个文件 10 B')
    assert.equal(out.filter((e) => e.category === 'distribute').length, 2)
  })

  test('新建带操作者 Agent；孤立下发与撤下', () => {
    const rows = [
      row('cloud', 0, 'create', 'cloud-primary:skl_cron-x', { files: 8, bytes: 3828, origin: { agentId: 'cloud/dsh', localAgentId: 'dsh' } }),
      row('laptop', 2 * 60 * MIN, 'distribute', 'cloud-primary:skl_bua-cua', {
        name: 'bua-cua',
        version: '1.1.0',
        targetAgentId: 'laptop/codex',
        targetPath: '/p',
        status: 'synced',
      }),
      row('cloud', 3 * 60 * MIN, 'undistribute', 'cloud-primary:skl_old', {
        name: 'old',
        targetAgentId: 'cloud/dsh',
        targetPath: '/q',
        reason: 'scope-mismatch',
        status: 'removed',
      }),
    ]
    const out = buildChanges(rows)
    assert.equal(out[0].text, '从 cloud/dsh：范围不再匹配')
    assert.equal(out[1].text, '到 laptop/codex · v1.1.0')
    assert.equal(out[2].text, '8 个文件 3.7 KB')
    assert.deepEqual(out[2].operator, { agentId: 'cloud/dsh' })
  })

  test('删除并入撤下，写出从几个 Agent 和节点撤下；回滚带版本', () => {
    const rows = [
      row('cloud', 0, 'delete', 'cloud-primary:skl_w', { name: 'w' }),
      row('cloud', 100, 'undistribute', 'cloud-primary:skl_w', { name: 'w', targetAgentId: 'cloud/dsh', targetPath: '/a', reason: 'deleted' }),
      row('mac', 61 * S, 'undistribute', 'cloud-primary:skl_w', { name: 'w', targetAgentId: 'mac/codex', targetPath: '/b', reason: 'deleted' }),
      row('cloud', 10 * MIN, 'rollback', 'cloud-primary:skl_r', { name: 'r', fromVersion: '2', version: '1.0.0', origin: { agentId: 'laptop/codex' } }),
    ]
    const out = buildChanges(rows)
    const del = out.find((e) => e.kind === 'delete')
    assert.equal(del.text, '已从 2 个 Agent、2 个节点撤下')
    assert.equal(del.category, 'delete')
    assert.equal(out.find((e) => e.kind === 'rollback').text, '到 v1.0.0')
    assert.equal(out.length, 2)
  })

  test('过滤：动作类别', () => {
    const rows = [
      row('cloud', 0, 'overwrite', 'cloud-primary:skl_alpha', { files: 1, bytes: 1 }),
      row('cloud', MIN * 20, 'delete', 'cloud-primary:skl_beta', { name: 'beta' }),
      dist('laptop', MIN * 40, 'gamma', 'laptop/codex'),
    ]
    const all = buildChanges(rows)
    assert.deepEqual(
      filterChanges(all, { category: 'write' }).map((e) => e.skill),
      ['alpha'],
    )
    assert.deepEqual(
      filterChanges(all, { category: 'delete' }).map((e) => e.skill),
      ['beta'],
    )
    assert.deepEqual(
      filterChanges(all, { category: 'distribute' }).map((e) => e.skill),
      ['gamma'],
    )
    assert.equal(filterChanges(all, {}).length, 3)
  })

  test('schedulerView：调度摘要取字段', () => {
    assert.equal(schedulerView(null), null)
    assert.equal(schedulerView({ reason: '无节点与 Agent' }), null)
    assert.deepEqual(
      schedulerView({ id: 'd1', node: 'laptop', agent: 'codex', model: 'gpt-6-sol', difficulty: 1, reason: '难度 中等（0.71）；设备 laptop（0.80）' }),
      { target: 'laptop/codex', model: 'gpt-6-sol', label: '智能调度', reason: '难度 中等（0.71）；设备 laptop（0.80）' },
    )
    assert.equal(schedulerView({ node: 'cloud', agent: 'alpha', model: null, reason: '' }).model, '')
  })

  test('连续更新折叠：同技能同操作者间隔 ≤30 分钟折成一行，其它技能穿插不打断', () => {
    const op = { agentId: 'cloud/dsh' }
    const up = (at, skill, ver) => [
      row('cloud', at, 'overwrite', `cloud-primary:skl_${skill}`, { files: 3, bytes: 1024, origin: op }),
      dist('cloud', at + 100, skill, 'cloud/claude', ver),
    ]
    const rows = [
      ...up(0, 'bua', '1.0.1'),
      ...up(10 * MIN, 'bua', '1.0.2'),
      ...up(15 * MIN, 'other', '2.0.0'),
      ...up(25 * MIN, 'bua', '1.0.3'),
      ...up(80 * MIN, 'bua', '1.0.4'),
    ]
    const out = buildChanges(rows)
    const bua = out.filter((e) => e.skill === 'bua')
    assert.equal(bua.length, 2)
    assert.equal(bua[0].text, '到 v1.0.4 · 3 个文件 1.0 KB · 已下发到 1 个 Agent、1 个节点')
    assert.equal(bua[1].text, '到 v1.0.3 · 3 个文件 1.0 KB · 已下发到 1 个 Agent、1 个节点 · 连续更新 3 次')
    assert.deepEqual(
      bua[1].members.map((m) => m.version),
      ['1.0.3', '1.0.2', '1.0.1'],
    )
  })

  test('连续更新折叠：操作者不同或中间有删除则不折', () => {
    const mk = (at, agentId) => row('cloud', at, 'overwrite', 'cloud-primary:skl_z', { files: 1, bytes: 1, origin: agentId ? { agentId } : {} })
    assert.equal(buildChanges([mk(0, 'a/x'), mk(MIN, 'b/y'), mk(2 * MIN, 'a/x')]).length, 3)
    const del = row('cloud', 2 * MIN, 'delete', 'cloud-primary:skl_z', { name: 'z' })
    assert.equal(buildChanges([mk(0), mk(MIN), del, mk(3 * MIN)]).length, 3)
  })
}

// ===== web-dispatch-model =====
{
  // 夹具按调度记录与 observe dispatch 段的附加字段构造
  const T0 = 1_794_852_540_000
  const MIN = 60_000
  const ok = (over = {}) => ({
    id: 'd1',
    at: T0,
    origin: { node: 'cloud', agent: 'claude' },
    task: '分析一下 laptop 上的构建失败\n第二行',
    auto: null,
    candidates: ['laptop/codex', 'laptop/relay', 'mac/codex', 'cloud/alpha'],
    filtered: [{ ref: 'cloud/alpha', reason: '冷却中（剩 300 秒；宿主或机器异常（第 1 次））' }],
    difficulty: { level: 1, probabilities: { 0: 0.2, 1: 0.71, 2: 0.09 } },
    node: { chosen: 'laptop', confidence: 0.8, probabilities: { laptop: 0.8, mac: 0.2 } },
    agent: { chosen: 'laptop/codex', confidence: 0.84, probabilities: { 'laptop/codex': 0.84, 'laptop/relay': 0.16 } },
    model: { chosen: 'gpt-6.1-sol', confidence: 0.62, probabilities: { 'gpt-6.1-sol': 0.62, 'gpt-6-sol': 0.3, 'gpt-5-mini': 0.08 }, truncated: false },
    selected: { node: 'laptop', agent: 'codex', model: 'gpt-6.1-sol' },
    decision: { model: 'typesafe/jev-1.14', usage: [{ total_tokens: 100, cost: 0.001 }, { input_tokens: 50, output_tokens: 5 }, null] },
    reason: '难度 中等（0.71）；设备 laptop（0.80）；Agent codex（0.84）；模型 gpt-6.1-sol（0.62）',
    error: null,
    failedStep: null,
    delegationId: 'g1',
    nodeId: 'cloud-primary',
    delegation: { ref: 'delegation:g1', disposition: 'completed', taskId: 't1' },
    ...over,
  })
  const failed = (over = {}) =>
    ok({
      id: 'd2',
      difficulty: null,
      node: null,
      agent: null,
      model: null,
      selected: null,
      reason: null,
      error: 'HTTP 401: {"error":"invalid key"}',
      failedStep: 'node',
      delegationId: null,
      delegation: null,
      decision: { model: 'typesafe/jev-1.14', usage: [] },
      ...over,
    })

  test('dispatchRows：多节点合并倒序，同节点同 id 去重，带 _mesh/_key', () => {
    const rows = dispatchRows([
      { mesh: 'local', items: [ok({ id: 'a', at: T0 }), ok({ id: 'b', at: T0 - MIN })] },
      { mesh: 'mac-primary', items: [ok({ id: 'a', at: T0 + MIN })] },
      { mesh: 'local', items: [ok({ id: 'b', at: T0 - MIN })] }, // 续拉页与首页重叠
    ])
    assert.deepEqual(
      rows.map((r) => r._key),
      ['mac-primary:a', 'local:a', 'local:b'],
    )
    assert.equal(rows[0]._mesh, 'mac-primary')
  })

  test('meshPages：只取成功节点，控制台取值本地为 local', () => {
    const pages = meshPages([
      { ok: true, local: true, nodeId: 'cloud-primary', result: { items: [ok()] } },
      { ok: false, nodeId: 'mac-primary', error: 'x' },
    ])
    assert.deepEqual(
      pages.map((p) => p.mesh),
      ['local'],
    )
  })

  test('resultOf：委派现读结果归并为四档，没有委派即未派出', () => {
    assert.equal(resultOf(ok()), 'completed')
    assert.equal(resultOf(ok({ delegation: { disposition: 'input-required' } })), 'pending')
    assert.equal(resultOf(ok({ delegation: { disposition: 'pending' } })), 'pending')
    assert.equal(resultOf(ok({ delegation: { disposition: 'failed' } })), 'failed')
    assert.equal(resultOf(failed()), 'undispatched')
    assert.equal(resultOf(ok({ delegation: null })), null, '委派记录已不在：结果未知')
    for (const [k, label] of [
      ['completed', '已完成'],
      ['pending', '进行中'],
      ['failed', '已失败'],
      ['undispatched', '未派出'],
    ])
      assert.equal(statusOf('dispatch', k).label, label)
  })

  test('预演记录：选出了目标记为仅预演，不当作未派出，也没有失败原因；没选出目标才是未派出', () => {
    // 预演记录没有 delegationId / delegation（形状同 ok() 去掉委派）
    const dry = ok({ dryRun: true, delegationId: null, delegation: null })
    assert.equal(resultOf(dry), 'dryrun')
    assert.equal(dispatchFailureReason(dry), null)
    assert.deepEqual(selectedOf(dry), { node: 'laptop', agent: 'codex', model: 'gpt-6.1-sol' })
    assert.equal(confidenceOf(dry).value, 0.62)
    assert.equal(statusOf('dispatch', 'dryrun').label, '仅预演')
    assert.equal(statusOf('dispatch', 'dryrun').tone, statusOf('dispatch', 'canceled').tone, '中性色调')
    const dryFailed = failed({ dryRun: true })
    assert.equal(resultOf(dryFailed), 'undispatched')
    assert.equal(dispatchFailureReason(dryFailed), 'HTTP 401: {"error":"invalid key"}')
    const dryNone = failed({ dryRun: true, error: null, failedStep: null })
    assert.equal(resultOf(dryNone), 'undispatched')
    assert.equal(dispatchFailureReason(dryNone), '未选出可用目标')
    assert.equal(resultOf(ok({ dryRun: true, error: 'x', delegationId: null, delegation: null })), 'undispatched', '有错误原话仍算未派出')
  })

  test('confidenceOf：取三步中最低的选中概率；跳过模型步只看两步；失败记录为 null', () => {
    assert.deepEqual(confidenceOf(ok()), {
      value: 0.62,
      steps: [
        ['设备', 0.8],
        ['Agent', 0.84],
        ['模型', 0.62],
      ],
    })
    assert.equal(confidenceOf(ok({ model: { chosen: null, skipped: 'caller' } })).value, 0.8)
    assert.equal(confidenceOf(failed()), null)
  })

  test('selectedOf / taskHref：未派出没有选中项与任务链接', () => {
    assert.deepEqual(selectedOf(ok()), { node: 'laptop', agent: 'codex', model: 'gpt-6.1-sol' })
    assert.equal(selectedOf(failed()), null)
    assert.equal(taskHref(ok()), '#/tasks/delegation%3Ag1')
    assert.equal(taskHref(failed()), null)
  })

  test('nextOffsetOf：有 nextOffset（含字节预算截断）才续拉', () => {
    assert.equal(nextOffsetOf({ items: [], nextOffset: 200 }), 200)
    assert.equal(nextOffsetOf({ items: [], nextOffset: 3, truncated: { reason: 'byte-budget' } }), 3)
    assert.equal(nextOffsetOf({ items: [] }), null)
    assert.equal(nextOffsetOf(undefined), null)
  })

  test('candidateGroups：按设备分组、设备按概率降序；选中高亮；被过滤的带原因排在组尾；全被过滤的设备排最后', () => {
    const g = candidateGroups(ok())
    assert.deepEqual(
      g.map((x) => [x.node, x.p, x.chosen]),
      [
        ['laptop', 0.8, true],
        ['mac', 0.2, false],
        ['cloud', null, false],
      ],
    )
    assert.deepEqual(
      g[0].agents.map((a) => [a.agent, a.p, a.chosen]),
      [
        ['codex', 0.84, true],
        ['relay', 0.16, false],
      ],
    )
    assert.equal(g[1].agents[0].p, null, '未选中设备上的 Agent 没进入第二步')
    assert.match(g[2].agents[0].filtered, /^冷却中/)
    // 候选全被过滤（第一步之前就失败）
    const f = candidateGroups(failed({ candidates: ['laptop/codex'], filtered: [{ ref: 'laptop/codex', reason: '离线' }], failedStep: 'filter' }))
    assert.deepEqual(f, [
      { node: 'laptop', p: null, chosen: false, agents: [{ ref: 'laptop/codex', node: 'laptop', agent: 'codex', p: null, chosen: false, filtered: '离线' }] },
    ])
  })

  test('modelRows：按概率降序、选中项一定在；跳过第三步给出原因', () => {
    const m = modelRows(ok())
    assert.deepEqual(
      m.rows.map((x) => [x.model, x.chosen]),
      [
        ['gpt-6.1-sol', true],
        ['gpt-6-sol', false],
        ['gpt-5-mini', false],
      ],
    )
    // 选中项不在前 20 时补到第一行
    const low = modelRows(ok({ model: { chosen: 'tiny', confidence: 0.01, probabilities: { big: 0.9 } } }))
    assert.deepEqual(
      low.rows.map((x) => x.model),
      ['tiny', 'big'],
    )
    assert.equal(modelRows(ok({ model: { chosen: null, skipped: 'caller' } })).skipped, '调用方已指定模型')
    assert.equal(modelRows(ok({ model: { chosen: null, skipped: 'unsupported' } })).skipped, '该 Agent 不支持选模型，用默认模型')
    assert.deepEqual(modelRows(failed()), { rows: [], skipped: null })
  })

  test('difficultyBars：三档概率与选中档', () => {
    assert.deepEqual(difficultyBars(ok()), [
      { level: 0, label: '简单', p: 0.2, chosen: false },
      { level: 1, label: '中等', p: 0.71, chosen: true },
      { level: 2, label: '困难', p: 0.09, chosen: false },
    ])
    assert.equal(difficultyBars(failed()), null)
  })

  test('usageSummary：各步 token 累加（total 缺失时用 prompt+completion），费用只计有值的', () => {
    assert.deepEqual(usageSummary(ok()), { model: 'typesafe/jev-1.14', calls: 3, tokens: 155, cost: 0.001 })
    assert.deepEqual(usageSummary(failed()), { model: 'typesafe/jev-1.14', calls: 0, tokens: null, cost: null })
  })

  test('policyView：key 只看 hasKey；空规则与空白偏好去掉；三层转为条目', () => {
    const p = policyView({
      decision: { configured: true, endpoint: 'https://openrouter.ai/api/alpha/decisions', model: 'typesafe/jev-1.14', timeoutMs: 15000, hasKey: true },
      rules: ['规则 A', '  ', 3],
      preference: '  ',
      nodes: { laptop: { info: '开发机', preference: '编码优先' } },
      agents: { 'laptop/codex': { info: 'Codex' } },
      models: {},
      exclude: ['mac/codex'],
      cooldownSeconds: 240,
    })
    assert.equal(p.configured, true)
    assert.equal(p.hasKey, true)
    assert.deepEqual(p.rules, ['规则 A'])
    assert.equal(p.preference, '')
    assert.deepEqual(p.nodes, [{ key: 'laptop', info: '开发机', preference: '编码优先' }])
    assert.deepEqual(p.agents, [{ key: 'laptop/codex', info: 'Codex', preference: '', shared: false, inheritsInfo: false, inheritsPreference: false }])
    assert.deepEqual(p.models, [])
    assert.deepEqual(p.exclude, ['mac/codex'])
    assert.equal(p.cooldownSeconds, 240)
    const none = policyView({ decision: { configured: false, hasKey: false } })
    assert.deepEqual([none.configured, none.hasKey, none.model, none.rules, none.cooldownSeconds], [false, false, null, [], null])
  })

  test('policyView：*/agentId 共用行排最前，精确键只覆盖部分字段时标记沿用共用条目', () => {
    // 形状取自真实策略：三台 coder 说明相同，cloud/codex 只有偏好与说明与共用条目不同。
    const buddy = { info: '示例助手 经 T3 的 ACP 实例接单，积分制，国产多家模型', preference: '日常任务首选；内容审核较严，敏感话题避开。' }
    const p = policyView({
      agents: {
        'cloud/codex': { preference: '编码任务排在 laptop/codex 之后（VPS 内存小）。' },
        'laptop/coder': { info: 'laptop 的 T3 桌面 App ACP 实例' },
        '*/coder': { ...buddy, autoModels: ['kimi-k3.1-pro'] },
        'mac/coder': { autoModels: ['glm-5.4'] },
        '*/codex': { info: 'OpenAI Codex 经 T3 接单', preference: '擅长编码实施与代码评审' },
        'cloud/dsh': { info: 'cloud 上的 DSH', preference: 'cloud 这台机器的兜底' },
      },
    })
    assert.deepEqual(
      p.agents.map((a) => [a.key, a.shared]),
      [
        ['*/coder', true],
        ['*/codex', true],
        ['cloud/codex', false],
        ['laptop/coder', false],
        ['mac/coder', false],
        ['cloud/dsh', false],
      ],
    )
    const row = (key) => p.agents.find((a) => a.key === key)
    // 共用行本身不沿用任何东西，保留原文。
    assert.deepEqual(row('*/coder'), { key: '*/coder', ...buddy, shared: true, inheritsInfo: false, inheritsPreference: false })
    // 只覆盖 info：偏好沿用共用条目；两项都没写：信息和偏好都沿用。
    assert.deepEqual([row('laptop/coder').inheritsInfo, row('laptop/coder').inheritsPreference], [false, true])
    assert.deepEqual([row('mac/coder').inheritsInfo, row('mac/coder').inheritsPreference], [true, true])
    // 只覆盖偏好：信息沿用。没有对应共用条目的精确键（cloud/dsh）永不沿用，原文照旧。
    assert.deepEqual([row('cloud/codex').inheritsInfo, row('cloud/codex').inheritsPreference], [true, false])
    assert.deepEqual([row('cloud/dsh').inheritsInfo, row('cloud/dsh').inheritsPreference, row('cloud/dsh').info], [false, false, 'cloud 上的 DSH'])
    // 共用条目没写的字段，精确键没写也不算沿用。
    const bare = policyView({ agents: { '*/x': { info: 'only info' }, 'n/x': {} } }).agents.find((a) => a.key === 'n/x')
    assert.deepEqual([bare.inheritsInfo, bare.inheritsPreference], [true, false])
  })

  test('policyVersionLine：只写更新时间、版本进 title，未设置/未同步与缓存过期口径', () => {
    const now = Date.parse('2026-06-01T12:00:00Z')
    assert.deepEqual(policyVersionLine({ version: 3, updatedAt: '2026-06-01T10:00:00Z', source: 'primary' }, now), {
      text: fmtTime('2026-06-01T10:00:00Z'),
      title: '第 3 版',
      stale: false,
    })
    assert.ok(!policyVersionLine({ version: 3, updatedAt: '2026-06-01T10:00:00Z', source: 'primary' }, now).text.includes('版'))
    assert.deepEqual(policyVersionLine({ version: 0, updatedAt: null, source: 'primary' }, now), { text: '未设置', title: '', stale: false })
    assert.deepEqual(policyVersionLine({ version: null, updatedAt: null, source: 'cache', syncedAt: null }, now), { text: '未同步', title: '', stale: false })
    // 缓存 3 分钟内同步过：不过期；超过 3 分钟：离线口径追加数据截至
    const fresh = policyVersionLine({ version: 3, updatedAt: '2026-05-31T10:00:00Z', source: 'cache', syncedAt: '2026-06-01T11:59:00Z' }, now)
    assert.equal(fresh.stale, false)
    const stale = policyVersionLine({ version: 3, updatedAt: '2026-05-31T10:00:00Z', source: 'cache', syncedAt: '2026-06-01T11:00:00Z' }, now)
    assert.equal(stale.stale, true)
    assert.equal(stale.text, `${fmtTime('2026-05-31T10:00:00Z')} · 离线 · 数据截至 ${fmtTime('2026-06-01T11:00:00Z')}`)
    assert.equal(stale.title, '第 3 版')
  })

  test('policyLayers：设备策略、Agent 策略、模型说明依次排列，没有内容的不出', () => {
    const live = policyView({ nodes: { cloud: { info: 'c' } }, agents: { 'cloud/dsh': { info: 'd' } }, models: {} })
    assert.deepEqual(
      policyLayers(live).map((l) => [l.key, l.title, l.rows.length]),
      [
        ['nodes', '设备策略', 1],
        ['agents', 'Agent 策略', 1],
      ],
    )
    const withModels = policyView({ nodes: { cloud: { info: 'c' } }, agents: { 'cloud/dsh': { info: 'd' } }, models: { 'gpt-': { info: 'm' } } })
    assert.deepEqual(
      policyLayers(withModels).map((l) => l.title),
      ['设备策略', 'Agent 策略', '模型说明'],
    )
    assert.deepEqual(policyLayers(policyView({})), [])
  })

  test('cooldownView：字段缺失、空数组、全部到期都为 null', () => {
    assert.equal(cooldownView({ status: 'ready' }, T0), null)
    assert.equal(cooldownView({ cooldowns: [] }, T0), null)
    assert.equal(cooldownView({ cooldowns: [{ scope: 'agent', kind: 'transient', until: T0 - 1 }] }, T0), null)
    assert.deepEqual(activeCooldowns('bad', T0), [])
  })

  test('cooldownView：整个 Agent 冷却 →「冷却中 · 剩 N 分」，取最晚到期；悬停逐条说明', () => {
    const v = cooldownView(
      {
        cooldowns: [
          {
            scope: 'model',
            models: ['gemini-4-argon-high', 'gemini-4-argon-low'],
            kind: 'quota',
            until: T0 + 3 * 86400_000,
            reason: '额度用尽：Gemini Models weekly',
          },
          { scope: 'agent', kind: 'host_fault', until: T0 + 12 * MIN + 30_000, reason: '宿主或机器异常（第 2 次）' },
          { scope: 'agent', kind: 'rate_limit', until: T0 + 4 * MIN },
        ],
      },
      new Date(T0),
    )
    assert.equal(v.scope, 'agent')
    assert.equal(v.label, '冷却中 · 剩 12 分')
    assert.equal(v.tip.length, 3)
    assert.match(v.tip[0], /^整个 Agent · 限流 · 至 /, '整个 Agent 的排前、按到期先后')
    assert.match(v.tip[1], /^整个 Agent · 宿主或机器异常（第 2 次） · 至 /)
    assert.match(v.tip[2], /^gemini-4-argon-high、gemini-4-argon-low · 额度用尽：Gemini Models weekly · 至 /)
    assert.equal(statusOf('cooldown', v.scope).tone, 'warn')
  })

  test('cooldownView：只冷却部分模型 →「部分模型冷却」，列出模型', () => {
    const v = cooldownView({ cooldowns: [{ scope: 'model', models: ['m1', '["gateway","m2"]'], kind: 'transient', until: T0 + 5 * MIN }] }, T0)
    assert.equal(v.scope, 'model')
    assert.equal(v.label, '部分模型冷却')
    assert.match(v.tip[0], /^m1、m2 · 临时问题 · 至 /)
  })

  test('失败判定写成一句话：原因，冷却的范围和到期时间（本地时区）', () => {
    const until = new Date(2026, 10, 21, 12, 32).getTime()
    const base = { cause: 'quota', confidence: 0.99, probabilities: {}, model: 'gemini-4-argon-high', judgedAt: T0 }
    assert.match(judgementText({ ...base, cooldown: { scope: 'model', models: ['a', 'b'], until } }), /^额度用尽，2 个模型冷却到 (2026-)?11-21 12:32$/)
    assert.match(judgementText({ ...base, cooldown: { scope: 'model', models: ['gemini-4-argon-high'], until } }), /，gemini-4-argon-high 冷却到 /)
    assert.match(judgementText({ ...base, cooldown: { scope: 'model', models: ['["gateway","m2"]'], until } }), /，m2 冷却到 /)
    assert.match(judgementText({ ...base, cause: 'host_fault', cooldown: { scope: 'agent', until } }), /^宿主或机器异常，整个 Agent 冷却到 /)
    assert.equal(judgementText({ ...base, cause: 'false_alarm', confidence: 0.7, cooldown: null }), '其实已做完')
    assert.equal(judgementText(null), null)
    assert.equal(judgementText({}), null)
  })

  test('failureJudgementOf：从任务 metadata 取，依次回退', () => {
    const j = { cause: 'task' }
    assert.equal(failureJudgementOf({ metadata: {} }, { metadata: { failureJudgement: j } }), j)
    assert.equal(failureJudgementOf(undefined, null, { metadata: {} }), null)
  })

  test('快捷键 g d 进调度', () => {
    assert.equal(parseShortcut({ key: 'd' }, { prefixAt: 100, now: 200 }).action, 'route:dispatch')
  })

  test('调度卡片优先显示未派出原话，其次显示停止步骤', () => {
    assert.equal(dispatchFailureReason({ error: 'no candidates', failedStep: 'filter' }), 'no candidates')
    assert.equal(dispatchFailureReason({ failedStep: 'model' }), '选模型时停止')
    assert.equal(dispatchFailureReason({}), '未选出可用目标')
    assert.equal(dispatchFailureReason({ delegation: { disposition: 'completed' } }), null)
    assert.equal(dispatchFailureReason({ delegationId: 'old' }), null)
  })

  test('调度卡片与任务卡片对齐：标题在上、来源→目标与状态在第二行、次要信息在第三行', () => {
    const source = readFileSync(new URL('../apps/web/src/features/records/Dispatch.jsx', import.meta.url), 'utf8')
    const cards = source.slice(source.indexOf('function RecordCards('), source.indexOf('function RecordsTable('))
    assert.match(cards, /firstLine\(r\.task\)[\s\S]*fmtRelative\(r\.at\)/)
    assert.match(cards, /<Origin r=\{r\} \/>[\s\S]*<ArrowRight[\s\S]*<Status domain="dispatch" value=\{result\} \/>/)
    assert.match(cards, /\{failure \? \(\s*<span className="record-card-line [^"]+">\{failure\}<\/span>/)
    assert.equal(resultOf({ error: 'Jev unavailable' }), 'undispatched')
  })

  test('dispatchEvidence：没有依据时写未记录，有依据时展示策略版本、过滤依据与委派判定', () => {
    assert.deepEqual(dispatchEvidence({}), { policy: '未记录', reused: false, filtering: [], failure: null })
    const deadline = Date.UTC(2026, 10, 26, 12, 49, 41)
    const evidence = dispatchEvidence({
      policyVersion: 3,
      reuse: { at: deadline, policyVersion: 3 },
      modelFiltering: [
        {
          ref: 'cloud/one',
          live: true,
          total: 7,
          dropped: [
            { id: 'a', reason: 'not_allowed' },
            { id: 'b', reason: 'excluded' },
            { id: 'c', reason: 'cooldown', until: deadline },
            { id: '["gateway","d"]', reason: 'quota', resetAt: deadline },
            { id: '["gateway","e"]', reason: 'not_allowed' },
          ],
        },
      ],
      delegation: { failureJudgement: { cause: 'quota', confidence: 0.9, cooldown: { scope: 'model', models: ['a'], until: deadline, source: 'host_error' } } },
    })
    assert.equal(evidence.policy, '第 3 版')
    assert.equal(evidence.reused, true)
    const [group] = evidence.filtering
    assert.deepEqual([group.node, group.agent, group.live, group.omitted], ['cloud', 'one', true, 2])
    assert.deepEqual(
      group.reasons.map(({ note, models }) => [note.split(' · ')[0], models]),
      [
        ['不在自动选型名单', ['a', 'e']],
        ['策略排除', ['b']],
        ['冷却中', ['c']],
        ['额度窗口已耗尽', ['d']],
      ],
    )
    assert.match(group.reasons[2].note, /至/)
    assert.match(group.reasons[3].note, /重置于/)
    assert.match(evidence.failure, /^额度用尽，a 冷却到 /)
  })
}

// ===== web-exec-model =====
{
  const L = 'lease-285ea51e-070c-4266-b23c-e87bdcdd58cc'
  const mesh = (nodeId, audit, sessions = []) => ({ nodeId, ok: true, result: { audit, sessions } })
  const op = 'cloud-primary/@operator'
  const at = (time) => `2026-11-14T${time}.000Z`

  // 取自真实观察数据（精简）：cloud 发起、laptop 为目标，同一条连接上的两条命令，一条失败一条成功
  const cloud = mesh('cloud-primary', [
    {
      at: at('17:21:47'),
      event: 'certify',
      direction: 'out',
      sessionId: L,
      from: op,
      target: { nodeId: 'laptop-primary', unixUser: 'dev', mode: 'exec-lease' },
    },
    {
      at: '2026-11-14T17:22:01.191Z',
      event: 'exec-finished',
      direction: 'out',
      sessionId: `${L}~8`,
      leaseId: L,
      seq: 8,
      from: op,
      target: { nodeId: 'laptop-primary', unixUser: 'dev', mode: 'exec' },
      command: 'cat dist/build-info.json',
      remoteExitCode: 0,
      exitReason: 'exited',
      bytesOut: 105,
      bytesErr: 0,
      startedAt: '2026-11-14T17:22:00.570Z',
      endedAt: '2026-11-14T17:22:01.191Z',
      durationMs: 621,
      timings: { keygenMs: 0, certifyMs: 0, masterMs: 0, sshMs: 621, totalMs: 639, reused: true },
      reused: true,
    },
    {
      at: '2026-11-14T17:21:50.000Z',
      event: 'exec-finished',
      direction: 'out',
      sessionId: `${L}~4`,
      leaseId: L,
      seq: 4,
      from: op,
      target: { nodeId: 'laptop-primary', unixUser: 'dev', mode: 'exec' },
      command: 'false',
      remoteExitCode: 1,
      exitReason: 'exited',
      startedAt: '2026-11-14T17:21:49.775Z',
      endedAt: '2026-11-14T17:21:50.000Z',
      durationMs: 225,
    },
    { at: at('17:22:02'), event: 'lease-end', direction: 'out', sessionId: L, from: op, reason: 'idle', exitReason: 'idle', execCount: 2 },
  ])
  const laptop = mesh('laptop-primary', [
    {
      at: '2026-11-14T17:21:47.444Z',
      event: 'certify',
      direction: 'in',
      sessionId: L,
      from: op,
      remoteAddress: '100.1.2.3',
      unixUser: 'dev',
      target: { nodeId: 'laptop-primary', unixUser: 'dev', mode: 'exec-lease' },
    },
    // 目标端偶发重复记录
    ...['17:21:52', '17:21:57'].map((time) => ({
      at: at(time),
      event: 'exec-requested',
      direction: 'in',
      sessionId: `${L}~4`,
      leaseId: L,
      seq: 4,
      from: op,
      unixUser: 'dev',
      startedAt: '2026-11-14T17:21:49.775Z',
      command: 'false',
    })),
    {
      at: '2026-11-14T17:22:01.230Z',
      event: 'exec-finished',
      direction: 'in',
      sessionId: `${L}~8`,
      leaseId: L,
      seq: 8,
      from: op,
      unixUser: 'dev',
      exitReason: 'exited',
      remoteExitCode: 0,
      bytesOut: 105,
      bytesErr: 0,
      startedAt: '2026-11-14T17:22:00.236Z',
      endedAt: '2026-11-14T17:22:00.254Z',
      durationMs: 18,
      command: 'cat dist/build-info.json',
    },
  ])
  /** 一条执行完的命令，发起端记的。 */
  const ran = (id, time, command, over = {}) => ({
    at: at(time),
    event: 'exec-finished',
    direction: 'out',
    sessionId: id,
    from: 'cloud-primary/dsh',
    target: { nodeId: 'mac-primary', unixUser: 'u', mode: 'exec' },
    command,
    remoteExitCode: 0,
    exitReason: 'exited',
    startedAt: at(time),
    endedAt: at(time),
    durationMs: 30,
    ...over,
  })
  const cardsOf = (...events) => buildHistory([mesh('cloud-primary', events)])

  test('发起方拆成节点和名字，认出运维', () => {
    assert.deepEqual(party('cloud-primary/@operator'), { node: 'cloud-primary', agent: '@operator', operator: true })
    assert.deepEqual(party('cloud-primary/dsh'), { node: 'cloud-primary', agent: 'dsh', operator: false })
    assert.deepEqual(party(undefined), { node: '', agent: '', operator: false })
  })

  test('两端的记录按命令合并，字段互补，最近的在前', () => {
    const cards = buildHistory([cloud, laptop])
    assert.equal(cards.length, 1)
    const [card] = cards
    assert.deepEqual([card.operator, card.fromNode, card.node, card.unixUser, card.actions.length], [true, 'cloud-primary', 'laptop-primary', 'dev', 2])
    const [ok, failed] = card.actions
    assert.deepEqual([failed.command, failed.status, failed.errorCode, failed.reasonText], ['false', 'failed', 1, ''])
    // 耗时取目标端的，不含网络往返；耗时分解只有发起端有
    assert.deepEqual([ok.status, ok.errorCode, ok.reasonText, ok.durationMs], ['ok', null, '', 18])
    assert.equal(ok.timings.reused, true)
    // 来源地址从签发记录里补
    assert.equal(ok.remoteAddress, '100.1.2.3')
    assert.equal(card.lastAt, ok.endedAt)
  })

  test('只有一端的记录照常展示，缺的字段为空', () => {
    const [[ok, pending]] = buildHistory([laptop]).map((s) => s.actions)
    assert.deepEqual([pending.command, pending.status, pending.errorCode, pending.endedAt], ['false', 'unknown', null, null])
    assert.deepEqual([ok.status, ok.durationMs, ok.timings], ['ok', 18, null])
    const [onlyOut] = buildHistory([cloud])
    assert.deepEqual([onlyOut.node, onlyOut.actions[0].remoteAddress, onlyOut.actions[0].durationMs], ['laptop-primary', '', 621])
  })

  test('命令写成真正做事的那一行', () => {
    for (const [command, gist] of [
      ['git status', 'git status'],
      ['cd /srv/app && git status', 'git status'],
      ['cd /srv/app; export A=1 B="x y"; npm test', 'npm test'],
      ["# 看看 it's ok\ncd /srv/app\ngit log --oneline", 'git log --oneline'],
      ['NODE_ENV=test node run.mjs', 'node run.mjs'],
      ['OUT=$(date +%s)\nnode run.mjs "$OUT"', 'node run.mjs "$OUT"'],
      ['X=$(date); Y=2\nls -la', 'ls -la'],
      ['set -e; mkdir -p out && cp a out/', 'cp a out/'],
      // 引号和括号里的分隔符不算；后面还有别的行时带省略号
      ['cd /tmp && python3 - <<EOF\nprint(1)\nEOF', 'python3 - <<EOF …'],
      ['echo "a; b && c"; grep -n "x; y" f', 'grep -n "x; y" f'],
      ['(cd a && ls); pwd', '(cd a && ls); pwd'],
      // 交给 shell 执行的写里面那条
      ["bash -lc 'cd /srv && make'", 'make'],
      ['/bin/zsh -lc "uptime"', 'uptime'],
      [`sh -c 'echo '"'"'x'"'"''`, `sh -c 'echo '"'"'x'"'"''`],
      // 整条都是准备动作
      ['cd /srv/app', 'cd /srv/app'],
      ['sleep 5\necho done', 'sleep 5 …'],
      ['echoes --all', 'echoes --all'],
      ['', ''],
      [null, ''],
    ])
      assert.equal(commandGist(command), gist)
    const [card] = cardsOf(ran('lease-a~1', '10:00:00', 'cd /srv && make'), ran('lease-a~2', '10:00:05', ''))
    assert.deepEqual(
      card.actions.map((a) => a.title),
      ['执行命令', 'make'],
    )
  })

  test('还登记着的命令没有结束记录时是进行中', () => {
    const requested = (id, command) => ({
      at: at('17:21:50'),
      event: 'exec-requested',
      direction: 'in',
      sessionId: id,
      from: op,
      unixUser: 'dev',
      command,
      startedAt: at('17:21:50'),
    })
    const events = [requested(`${L}~4`, 'sleep 60'), requested('shl-1', 'sleep 9')]
    const statusOf = (...ids) =>
      Object.fromEntries(
        buildHistory([
          mesh(
            'laptop-primary',
            events,
            ids.map((sessionId) => ({ sessionId, direction: 'in', from: op, mode: 'exec' })),
          ),
        ])
          .flatMap((s) => s.actions)
          .map((a) => [a.command, a.status]),
      )
    assert.deepEqual(statusOf(`${L}~4`), { 'sleep 60': 'running', 'sleep 9': 'unknown' })
    // 连接还在，但命令已经不在登记里
    assert.deepEqual(statusOf(L), { 'sleep 60': 'unknown', 'sleep 9': 'unknown' })
  })

  test('命令自己报错：错误码说得清原因的写成人话，说不清的只留错误码', () => {
    for (const [code, text] of [
      [1, ''],
      [2, ''],
      [124, '执行超时'],
      [126, '无法执行'],
      [127, '找不到命令'],
      [130, '被中断'],
      [137, '被强制终止'],
      [143, '被终止'],
    ]) {
      const [a] = cardsOf(ran('lease-a~1', '10:00:00', 'x', { remoteExitCode: code }))[0].actions
      assert.deepEqual([a.status, a.errorCode, a.reasonText], ['failed', code, text])
    }
    // 有更准的原因时用它
    const [cut] = cardsOf(ran('lease-a~1', '10:00:00', 'x', { remoteExitCode: 143, exitReason: 'timeout' }))[0].actions
    assert.deepEqual([cut.errorCode, cut.reasonText], [143, '执行超时'])
  })

  test('不是自己退出的命令写明怎么结束的，发起端记的原因优先', () => {
    const kill = (id, exitReason, startedAt) => ({
      at: at('10:00:09'),
      event: 'kill',
      direction: 'in',
      sessionId: id,
      from: 'cloud-primary/dsh',
      exitReason,
      startedAt,
    })
    const [a] = cardsOf(ran('lease-a~1', '10:00:00', 'sleep 99', { remoteExitCode: null, exitReason: 'timeout' }), kill('lease-a~1', 'timeout'))[0].actions
    assert.deepEqual([a.status, a.errorCode, a.reasonText], ['failed', null, '执行超时'])
    for (const [reason, text] of [
      ['disconnected', '连接中断'],
      ['killed', '被终止'],
      ['canceled', '已取消'],
      ['signaled', '被系统终止'],
    ])
      assert.equal(cardsOf(ran('lease-a~1', '10:00:00', 'x', { remoteExitCode: null, exitReason: reason }))[0].actions[0].reasonText, text)
    // 本机命令只有目标端的记录；被终止时没有结束记录
    const local = { from: 'cloud-primary/dsh', unixUser: 'root', direction: 'in', sessionId: 'shl-1' }
    const [card] = cardsOf(
      { ...local, at: at('10:00:05'), event: 'exec-requested', command: 'sleep 99', startedAt: at('10:00:00') },
      { ...kill('shl-1', 'killed-by-operator', at('10:00:00')), endedAt: at('10:00:09') },
    )
    assert.deepEqual([card.node, card.unixUser], ['cloud-primary', 'root'])
    const [b] = card.actions
    assert.deepEqual([b.command, b.status, b.reasonText, b.durationMs, b.timings], ['sleep 99', 'failed', '手动终止', 9000, null])
  })

  test('文件传输并入对应动作，不展示背后的命令', () => {
    const transfer = (over) => ({
      at: at('17:30:00'),
      event: 'transfer',
      from: op,
      node: 'laptop-primary',
      outcome: 'ok',
      startedAt: at('17:29:59'),
      endedAt: at('17:30:00'),
      durationMs: 1005,
      ...over,
    })
    const target = { nodeId: 'laptop-primary', unixUser: 'dev', mode: 'exec' }
    const cards = cardsOf(
      ran(`${L}~2`, '17:29:59', 'cat > /tmp/a.tmp && mv /tmp/a.tmp /tmp/a.txt', { from: op, target }),
      transfer({ transferId: 't1', direction: 'push', remotePath: '/tmp/a.txt', localPath: '/root/a.txt', bytes: 2048, sessionId: `${L}~2` }),
      transfer({ transferId: 't2', direction: 'pull', remotePath: '/var/log/x.log', bytes: 0, outcome: 'failed', error: 'No such file', sessionId: null }),
      transfer({ transferId: 't3', direction: 'pull', remotePath: '/var/log/y.log', outcome: 'aborted', sessionId: null }),
    )
    const byKey = Object.fromEntries(cards.flatMap((s) => s.actions).map((a) => [a.key, a]))
    const pushed = byKey[`${L}~2`]
    assert.deepEqual([pushed.type, pushed.command, pushed.status, pushed.unixUser], ['transfer', undefined, 'ok', 'dev'])
    assert.equal(pushed.title, '上传 a.txt')
    assert.deepEqual(pushed.transfer, { dir: 'push', folder: '/tmp', remotePath: '/tmp/a.txt', localPath: '/root/a.txt', bytes: 2048 })
    assert.equal(byKey['transfer:t2'].title, '下载 x.log')
    assert.deepEqual(byKey['transfer:t2'].transfer, { dir: 'pull', folder: '/var/log', remotePath: '/var/log/x.log', localPath: '', bytes: 0 })
    assert.deepEqual(
      [byKey['transfer:t2'].node, byKey['transfer:t2'].status, byKey['transfer:t2'].reasonText],
      ['laptop-primary', 'failed', '文件或目录不存在'],
    )
    assert.equal(byKey['transfer:t3'].reasonText, '已取消')
  })

  test('传文件失败的原因写成日常说法，原话留在详情里', () => {
    const failed = (error) => {
      const event = {
        at: at('10:00:00'),
        event: 'transfer',
        transferId: 't1',
        direction: 'pull',
        from: op,
        node: 'laptop-primary',
        remotePath: '/a/b',
        outcome: 'failed',
        error,
      }
      const [a] = cardsOf(event)[0].actions
      return [a.reasonText, a.error]
    }
    for (const [error, text] of [
      ['Remote transfer failed with exit code 1: cat: /a/b: No such file or directory', '文件或目录不存在'],
      ['Remote transfer failed with exit code 1: zsh:1: permission denied: /a/b', '没有读写权限'],
      ['Remote transfer failed with exit code 70: cat: write error: No space left on device', '磁盘空间不够'],
      ['Local file must be a regular file', '不是一个文件'],
      ['Peer mac-primary is unreachable (UND_ERR_CONNECT_TIMEOUT); last seen 2026-11-12T16:19:11.904Z (2m ago)', '目标节点连不上'],
      ['Shell session limit reached', '会话数已达上限'],
      ['Target is not allowlisted', '没有授权'],
      ['Remote transfer failed with disconnected', '连接中断'],
      ['Transfer size mismatch: expected 3, got 2', '没有传完整'],
      ['something else', '传输失败'],
    ])
      assert.deepEqual(failed(error), [text, error])
    // 取消和超时，原话没有更多内容
    assert.deepEqual(failed('Transfer timed out'), ['传输超时', null])
    assert.deepEqual(failed(undefined), ['传输失败', null])
  })

  test('终端是一次操作；没连上的终端和连接写明原因', () => {
    const pty = { sessionId: 'shl-p', from: op, unixUser: 'dev' }
    const certify = { ...pty, at: at('09:00:00'), event: 'certify', direction: 'in', target: { mode: 'pty' } }
    const start = { ...pty, at: at('09:00:05'), event: 'session-start', direction: 'in', startedAt: at('09:00:02') }
    const end = { ...pty, at: at('09:10:05'), event: 'session-end', direction: 'in', exitReason: 'exited', exitCode: 3, endedAt: at('09:10:02') }
    const only = (events, sessions) => buildHistory([mesh('laptop-primary', events, sessions)])[0].actions[0]
    const closed = only([certify, start, end])
    assert.deepEqual([closed.type, closed.title, closed.status, closed.durationMs], ['terminal', '打开终端', 'ok', 600000])
    assert.equal(only([certify, start], [{ ...pty, mode: 'pty', direction: 'in' }]).status, 'running')
    const expired = only([certify, { ...pty, at: at('09:05:00'), event: 'expired', direction: 'in', exitReason: 'never-connected' }])
    assert.deepEqual([expired.status, expired.reasonText], ['failed', '一直没有连上'])

    const lease = { sessionId: 'lease-f', from: op, direction: 'out' }
    const failed = cardsOf(
      { ...lease, at: at('09:00:00'), event: 'certify', target: { nodeId: 'mac-primary', unixUser: 'u', mode: 'exec-lease' } },
      { ...lease, at: at('09:00:20'), event: 'lease-end', exitReason: 'master-failed', error: 'Connection timed out' },
      { ...lease, at: at('09:00:21'), event: 'aborted', target: { nodeId: 'mac-primary' }, exitReason: 'handshake-failed' },
    )
    assert.equal(failed.length, 1)
    assert.equal(failed[0].actions.length, 1)
    const [a] = failed[0].actions
    assert.deepEqual(
      [a.title, a.status, a.reasonText, a.error, a.durationMs, a.node],
      ['建立连接', 'failed', '登录失败', 'Connection timed out', 20000, 'mac-primary'],
    )
    // 正常签发、正常断开的连接自己不占一行
    assert.deepEqual(cardsOf({ ...lease, at: at('09:00:00'), event: 'certify' }, { ...lease, at: at('09:30:00'), event: 'lease-end', exitReason: 'idle' }), [])
  })

  test('被拒绝的请求：两端各记一条的合并成一次，原因代码两种写法都认', () => {
    const deny = { event: 'deny', from: 'cloud-primary/dsh', target: { nodeId: 'mac-primary', mode: 'exec' } }
    const cards = buildHistory([
      mesh('cloud-primary', [
        { ...deny, at: '2026-11-14T18:00:00.000Z', direction: 'out', reason: 'NOT_GRANTED', error: 'Shell access is not granted' },
        { ...deny, at: '2026-11-14T18:00:03.000Z', direction: 'out', reason: 'peer-unreachable' },
      ]),
      mesh('mac-primary', [
        { ...deny, at: '2026-11-14T18:00:00.300Z', direction: 'in', reason: 'not-granted' },
        { ...deny, at: '2026-11-14T18:00:02.000Z', direction: 'in', reason: 'not-granted' },
        { at: '2026-11-14T18:05:00.000Z', event: 'deny', direction: 'in', reason: 'unknown-session', from: 'cloud-primary/dsh', sessionId: 'shl-zz' },
        { at: '2026-11-14T18:06:00.000Z', event: 'deny', direction: 'in', reason: 'session-unregistered', sessionId: 'hand-made', remoteAddress: '100.1.2.3' },
      ]),
    ])
    const rows = cards.flatMap((s) => s.actions).map((a) => [a.title, a.status, a.reasonText, a.node, a.from])
    assert.deepEqual(rows, [
      ['请求登录', 'denied', '证书没有登记', 'mac-primary', ''],
      ['请求终止会话', 'denied', '会话不存在', 'mac-primary', 'cloud-primary/dsh'],
      ['请求执行命令', 'denied', '目标节点连不上', 'mac-primary', 'cloud-primary/dsh'],
      ['请求执行命令', 'denied', '没有授权', 'mac-primary', 'cloud-primary/dsh'],
      ['请求执行命令', 'denied', '没有授权', 'mac-primary', 'cloud-primary/dsh'],
    ])
    assert.equal(reasonText('MAX_SESSIONS'), '会话数已达上限')
    assert.equal(reasonText('something-new'), 'something-new')
  })

  test('同一发起方对同一目标、相隔不超过五分钟的放一张卡，不看用了哪条连接', () => {
    const cards = cardsOf(
      ran('lease-a~1', '10:00:00', 'one'),
      ran('lease-b~1', '10:04:00', 'two', { startedAt: at('10:04:00'), endedAt: at('10:08:00') }),
      ran('lease-a~2', '10:12:59', 'three'),
      ran('lease-a~3', '10:18:00', 'four'),
      ran('lease-c~1', '10:01:30', 'other caller', { from: 'cloud-primary/coder' }),
      ran('lease-d~1', '10:01:00', 'other target', { target: { nodeId: 'laptop-primary', unixUser: 'dev' } }),
    )
    assert.deepEqual(
      cards.map((s) => s.actions.map((a) => a.command)),
      [['four'], ['three', 'two', 'one'], ['other caller'], ['other target']],
    )
    assert.deepEqual([cards[1].startedAt, cards[1].lastAt], [at('10:00:00'), at('10:12:59')])
  })

  test('只看失败：留下失败和被拦下的操作，没有的卡不出现', () => {
    const cards = cardsOf(ran('shl-1', '10:00:00', 'ok'), ran('shl-2', '10:01:00', 'bad', { remoteExitCode: 2 }), ran('shl-3', '12:00:00', 'ok'), {
      at: at('13:00:00'),
      event: 'deny',
      direction: 'out',
      from: op,
      reason: 'NOT_GRANTED',
      target: { nodeId: 'mac-primary', mode: 'exec' },
    })
    assert.deepEqual(
      failedOnly(cards).map((s) => s.actions.map((a) => a.command ?? a.title)),
      [['请求执行命令'], ['bad']],
    )
  })

  test('正在进行：两端登记的合并，同一发起方到同一目标放一张卡，空闲的连接不算', () => {
    const out = { direction: 'out', from: op, target: 'laptop-primary', unixUser: 'dev' }
    const inn = { ...out, direction: 'in' }
    const live = buildLive([
      mesh(
        'cloud-primary',
        [],
        [
          { ...out, sessionId: L, mode: 'exec-lease', status: 'leased', startedAt: at('01:00:00') },
          { ...out, sessionId: `${L}~1`, mode: 'exec', startedAt: at('01:00:02') },
          { ...out, sessionId: `${L}~2`, mode: 'exec', startedAt: at('01:00:01') },
          { ...out, sessionId: 'shl-t', mode: 'pty', startedAt: at('01:00:03') },
          {
            direction: 'in',
            from: 'cloud-primary/dsh',
            target: 'cloud-primary',
            unixUser: 'root',
            sessionId: 'shl-l',
            mode: 'exec',
            startedAt: at('01:00:04'),
          },
          { ...out, target: 'mac-primary', sessionId: 'lease-idle', mode: 'exec-lease', status: 'leased', startedAt: at('01:00:00') },
        ],
      ),
      mesh(
        'laptop-primary',
        [],
        [
          { ...inn, sessionId: L, mode: 'exec-lease', status: 'leased', startedAt: at('01:00:00') },
          { ...inn, sessionId: `${L}~1`, mode: 'exec', startedAt: at('01:00:02') },
        ],
      ),
      { nodeId: 'mac-primary', ok: false, error: 'x' },
    ])
    assert.deepEqual(
      live.map(({ from, node, unixUser, commands, terminals, startedAt }) => ({ from, node, unixUser, commands, terminals, startedAt })),
      [
        { from: 'cloud-primary/dsh', node: 'cloud-primary', unixUser: 'root', commands: 1, terminals: 0, startedAt: at('01:00:04') },
        { from: op, node: 'laptop-primary', unixUser: 'dev', commands: 2, terminals: 1, startedAt: at('01:00:01') },
      ],
    )
    assert.deepEqual(buildLive([]), [])
  })

  test('正在进行的命令列在最上面那张卡里，历史卡片只留已经结束的', () => {
    const local = { direction: 'in', from: op, target: { nodeId: 'cloud-primary', mode: 'exec' }, unixUser: 'root' }
    const requested = (id, command, time) => ({ ...local, sessionId: id, at: at(time), event: 'exec-requested', command, startedAt: at(time) })
    const finished = { ...local, sessionId: 'shl-1', at: at('10:00:02'), event: 'exec-finished', command: 'npm ci', remoteExitCode: 0, exitReason: 'exited' }
    const nodes = [
      mesh(
        'cloud-primary',
        [requested('shl-1', 'npm ci', '10:00:01'), finished, requested('shl-2', 'npm test', '10:00:03')],
        [{ direction: 'in', from: op, target: 'cloud-primary', unixUser: 'root', sessionId: 'shl-2', mode: 'exec', startedAt: at('10:00:03') }],
      ),
    ]
    const cards = buildHistory(nodes)
    const [live] = buildLive(nodes, cards)
    assert.deepEqual([live.commands, live.actions.map((a) => [a.title, a.status])], [1, [['npm test', 'running']]])
    assert.deepEqual(
      settledOnly(cards).map((s) => s.actions.map((a) => a.title)),
      [['npm ci']],
    )
    // 节点断线后，断线前登记的会话不算还在进行
    const offline = nodes.map((m) => ({ ...m, sync: { online: false } }))
    assert.deepEqual(buildLive(offline, buildHistory(offline)), [])
    assert.deepEqual(
      buildHistory(offline).map((s) => s.actions.map((a) => [a.title, a.status])),
      [
        [
          ['npm test', 'unknown'],
          ['npm ci', 'ok'],
        ],
      ],
    )
  })

  test('相邻的卡命令相同又全部成功时折成一张；失败、换人或命令不同都断开', () => {
    const cards = cardsOf(
      ran('shl-1', '10:00:00', 'adb devices'),
      ran('shl-2', '11:00:00', 'adb devices'),
      ran('shl-3', '12:00:00', 'adb devices', { remoteExitCode: 1 }),
      ran('shl-4', '13:00:00', 'adb devices'),
      ran('shl-5', '14:00:00', 'adb devices'),
      ran('shl-6', '15:00:00', 'adb devices', { from: op }),
      ran('shl-7', '16:00:00', 'adb devices'),
      ran('shl-8', '17:00:00', 'uptime'),
    )
    const folded = foldRepeats(cards)
    assert.deepEqual(
      folded.map((s) => s.runs.map((r) => r.key)),
      [['shl-8'], ['shl-7'], ['shl-6'], ['shl-5', 'shl-4'], ['shl-3'], ['shl-2', 'shl-1']],
    )
    assert.equal(folded[3].actions[0].key, 'shl-5')
  })
}

// ===== web-mcp-calls-model =====
{
  test('调用标签只适用认证转发，工具和结果显示中文', () => {
    for (const auth of ['env', 'oauth']) assert.ok(hasCalls({ transport: 'http', auth }))
    for (const mcp of [
      { transport: 'http', auth: 'none' },
      { builtin: true, transport: 'stdio' },
    ])
      assert.ok(!hasCalls(mcp))
    assert.equal(callTool({ method: 'initialize' }), '初始化')
    assert.equal(callTool({ method: 'tools/list' }), '列出工具')
    assert.equal(callTool({ method: 'ping' }), 'ping')
    assert.equal(callTool({ method: 'tools/call', tool: 'lookup' }), 'lookup')
    assert.deepEqual(callOutcome({ outcome: 'ok' }), { value: 'ok' })
    assert.deepEqual(callOutcome({ outcome: 'denied' }), { value: 'denied' })
    assert.deepEqual(callOutcome({ outcome: 'tool-error' }), { value: 'failed', label: '工具报错' })
    assert.deepEqual(callOutcome({ outcome: 'rpc-error', reason: 'rpc-error', errorCode: -123 }), { value: 'failed', label: 'JSON-RPC 错误 -123' })
    assert.deepEqual(callOutcome({ outcome: 'failed', reason: 'http-error', httpStatus: 503 }), { value: 'failed', label: '上游 HTTP 错误 503' })
  })

  test('没有成功的调用写全原因，成功的为空', () => {
    assert.equal(callFailure({ outcome: 'ok', httpStatus: 200 }), '')
    assert.equal(callFailure({ outcome: 'rpc-error', reason: 'rpc-error', errorCode: -123, httpStatus: 200 }), 'JSON-RPC 错误 · 错误码 -123 · HTTP 200')
    assert.equal(callFailure({ outcome: 'failed', reason: 'http-error', httpStatus: 503 }), '上游 HTTP 错误 · HTTP 503')
    assert.equal(callFailure({ outcome: 'tool-error' }), '工具报错')
    assert.equal(callFailure({ outcome: 'failed', reason: 'something-new' }), '没有记下原因')
  })

  test('组合筛选、页码换算和末页回退', () => {
    assert.deepEqual(callParams('demo'), { name: 'demo', days: 7, method: 'tools/call', offset: 0, limit: 50 })
    assert.deepEqual(callParams('demo', { agent: 'a/b', tool: 'lookup', days: 30, failed: true, all: true, page: 3, size: 20 }), {
      name: 'demo',
      agent: 'a/b',
      tool: 'lookup',
      days: 30,
      method: 'all',
      outcome: 'failed-only',
      offset: 40,
      limit: 20,
    })
    assert.equal(callPage(3, 51, 50), 2)
    assert.equal(callPage(2, 0, 50), 1)
  })
}

// ===== web-mcp-model =====
{
  test('MCP 模型与技能页共用一致、待同步和本地已修改状态', () => {
    const distributions = [
      { targetAgentId: 'mac/codex', version: '2.0.0', status: 'synced' },
      { targetAgentId: 'mac/claude', version: '1.0.0', status: 'synced' },
      { targetAgentId: 'cloud/coder', version: '1.0.0', status: 'drifted' },
      { targetAgentId: 'cloud/dsh', status: 'skipped-unmanaged' },
      { targetAgentId: 'cloud/*', version: '2.0.0', status: 'synced' },
    ]
    const item = { name: 'sample', description: 'Example', transport: 'http', version: '2.0.0', distributions }
    const [row] = mcpRows([{ ok: true, local: true, result: { items: [item] } }], 'all')
    assert.deepEqual(
      agentOwners(installationOwners(row)).map(({ key, state }) => [key, state]),
      [
        ['mac/codex', 'ok'],
        ['mac/claude', 'outdated'],
        ['cloud/coder', 'drifted'],
      ],
    )
    assert.deepEqual(installationOwners(row), installationOwners(item))
  })

  test('MCP 列表内置的在最前，其余按更新时间', () => {
    const updatedAt = '2026-01-01T00:00:00Z'
    const items = [
      { name: 'zen', updatedAt },
      { name: 'acme', updatedAt: '2026-01-02T00:00:00Z' },
      { name: 'agent_mesh', builtin: true },
    ]
    const rows = mcpRows([{ ok: true, local: true, result: { items } }], 'all')
    assert.deepEqual(
      rows.map(({ name }) => name),
      ['agent_mesh', 'acme', 'zen'],
    )
  })

  test('工具参数优先显示必填项，并整理联合类型、数组和枚举', () => {
    const rows = paramsOf({
      inputSchema: {
        required: ['query', 'format'],
        properties: {
          flags: { type: 'array', items: { type: 'boolean' } },
          query: { type: ['string', 'null'], description: '查询内容' },
          format: { enum: ['short', 'long'] },
          limit: { anyOf: [{ type: 'integer' }, { type: 'string' }] },
        },
      },
    })
    assert.deepEqual(rows, [
      { name: 'query', type: 'string | null', required: true, description: '查询内容' },
      { name: 'format', type: 'short | long', required: true, description: '' },
      { name: 'flags', type: 'boolean[]', required: false, description: '' },
      { name: 'limit', type: 'integer | string', required: false, description: '' },
    ])
    assert.deepEqual(paramsOf({}), [])
  })

  test('连接定义按引用拆分，检查缺失变量并保留可复制的命令', () => {
    const parts = splitEnvRefs('pre${A}${B}post')
    assert.deepEqual(parts, [
      { text: 'pre', offset: 0 },
      { key: 'A', offset: 3 },
      { key: 'B', offset: 7 },
      { text: 'post', offset: 11 },
    ])
    assert.equal(hasMissingEnv(parts, ['A']), true)
    assert.equal(hasMissingEnv(parts, ['A', 'B']), false)
    assert.equal(hasMissingEnv(splitEnvRefs('literal')), false)
    assert.equal(shellLine('node', ["it's an arg", '', '${A}']), "node 'it'\\''s an arg' '' '${A}'")
  })

  test('技能页和 MCP 页的地址：名称要转义，不认识的标签回到第一个', () => {
    const read = (route, hash) => route.read(new URLSearchParams(hash.split('?')[1]))
    for (const [route, path, tabs] of [
      [skillsRoute, '#/skills?skill=', ['doc', 'files', 'versions', 'dist']],
      [mcpsRoute, '#/mcps?mcp=', ['tools', 'conn', 'versions', 'dist', 'calls']],
    ]) {
      assert.equal(route.href(), path.split('?')[0])
      assert.deepEqual(route.read(new URLSearchParams()), { name: '', tab: tabs[0] })
      for (const tab of tabs) {
        assert.equal(route.href('a&b', tab), `${path}a%26b&tab=${tab}`)
        assert.deepEqual(read(route, route.href('a&b', tab)), { name: 'a&b', tab })
      }
      assert.equal(route.href('x', 'zzz'), `${path}x&tab=${tabs[0]}`)
      assert.deepEqual(read(route, `${path}x&tab=zzz`), { name: 'x', tab: tabs[0] })
    }
  })

  test('分批升级时内置项在所选范围内只出现一次，保留各节点的安装版本', () => {
    const builtin = (version, targetAgentId) => ({
      name: 'agent_mesh',
      builtin: true,
      version,
      distributions: [{ targetAgentId, version, status: 'synced' }],
    })
    const meshes = [
      { ok: true, local: true, nodeId: 'cloud', result: { items: [builtin('4.16.0', 'cloud/codex')] } },
      { ok: true, nodeId: 'mac', result: { items: [builtin('4.15.2', 'mac/claude')] } },
    ]
    const rows = mcpRows(meshes, 'all')
    assert.equal(rows.length, 1)
    assert.equal(rows[0].version, '4.16.0')
    assert.deepEqual(
      installationOwners(rows[0]).map(({ key, state }) => [key, state]),
      [
        ['mac/claude', 'outdated'],
        ['cloud/codex', 'ok'],
      ],
    )
    assert.equal(mcpRows(meshes, 'mac')[0].version, '4.15.2')
  })

  test('MCP 徽标与列表使用同一节点范围，合并内置版本和重复的第三方条目', () => {
    const item = (name, version, targetAgentId, builtin = false) => ({
      name,
      version,
      builtin,
      distributions: [{ targetAgentId, version, status: 'synced' }],
    })
    const shared = item('hindsight', '1.1.0', 'cloud/codex')
    const meshes = [
      { ok: true, nodeId: 'cloud-primary', local: true, result: { items: [item('agent_mesh', '4.18.1', 'cloud/codex', true), shared] } },
      { ok: true, nodeId: 'mac-primary', result: { items: [item('agent_mesh', '4.18.0', 'mac/codex', true), shared] } },
    ]
    const total = (count) => ({ total: count, warn: false })
    assert.deepEqual(mcpBadge(meshes, 'all'), total(2))
    assert.deepEqual(mcpBadge(meshes, 'local'), total(2))
    assert.deepEqual(mcpBadge(meshes, 'mac-primary'), total(1))
    assert.deepEqual(mcpBadge([{ ...meshes[0], result: { items: [] } }], 'all'), total(0))
    assert.equal(mcpBadge(null, 'all'), null)
    assert.equal(mcpBadge([], 'all'), null)
    assert.equal(mcpBadge([{ ok: false, nodeId: 'mac-primary', error: '观察失败' }], 'all'), null)
  })

  test('MCP 徽标：要登录、续期失败、改动没确认、装不上的变橙色，只看选中节点装着的', () => {
    const on = (target, extra = {}) => ({
      targetAgentId: target,
      targetNodeId: `${target.split('/')[0]}-primary`,
      version: '1.0.0',
      status: 'synced',
      ...extra,
    })
    const item = (name, extra = {}) => ({ name, version: '1.0.0', distributions: [on('cloud/codex')], ...extra })
    const badge = (items, mesh = 'all') => mcpBadge([{ ok: true, nodeId: 'cloud-primary', alias: 'cloud', local: true, result: { items } }], mesh)
    assert.deepEqual(badge([item('hindsight'), item('gmail', { authStatus: 'connected', authChanged: [] })]), { total: 2, warn: false })
    for (const extra of [
      { authStatus: 'login-required' },
      { authStatus: 'refresh-failed' },
      { authStatus: 'connected', authChanged: ['address'] },
      { distributions: [on('cloud/codex'), on('cloud/claude', { status: 'failed', error: 'spawn claude ENOENT' })] },
    ])
      assert.deepEqual(badge([item('hindsight'), item('gmail', extra)]), { total: 2, warn: true }, JSON.stringify(extra))
    // 选了一个节点时，只看装在那台上的
    const split = [item('hindsight', { distributions: [on('mac/codex')] }), item('gmail', { authStatus: 'login-required' })]
    assert.deepEqual(badge(split, 'cloud-primary'), { total: 1, warn: true })
    assert.deepEqual(badge(split, 'mac-primary'), { total: 1, warn: false })
    // 节点副本和库里不一致是另一回事，在安装情况里看
    assert.equal(badge([item('gmail', { distributions: [on('cloud/codex'), on('mac/*', { status: 'failed' })] })]).warn, false)
  })
}

// ===== web-pager-model =====
{
  test('pageCount 至少 1 页', () => {
    assert.equal(pageCount(0, 20), 1)
    assert.equal(pageCount(20, 20), 1)
    assert.equal(pageCount(21, 20), 2)
  })

  test('pageItems：≤7 页全列，超过则首尾+当前±1+省略号', () => {
    assert.deepEqual(pageItems(1, 1), [1])
    assert.deepEqual(pageItems(4, 7), [1, 2, 3, 4, 5, 6, 7])
    assert.deepEqual(pageItems(1, 9), [1, 2, 3, 4, 'gap', 9])
    assert.deepEqual(pageItems(5, 9), [1, 'gap', 4, 5, 6, 'gap', 9])
    assert.deepEqual(pageItems(9, 9), [1, 'gap', 6, 7, 8, 9])
    assert.deepEqual(pageItems(4, 9), [1, 2, 3, 4, 5, 'gap', 9])
    assert.deepEqual(pageItems(6, 9), [1, 'gap', 5, 6, 7, 8, 9])
  })

  test('clampPage：越界落到最后一页，非法值回第 1 页', () => {
    assert.equal(clampPage(9, 3), 3)
    assert.equal(clampPage(0, 3), 1)
    assert.equal(clampPage('x', 3), 1)
    assert.equal(clampPage('2', 3), 2)
  })

  test('totalText：未拉全显示 N+', () => {
    assert.equal(totalText(57, false), '共 57 条')
    assert.equal(totalText(200, true), '共 200+ 条')
  })

  test('readPager / writePager：默认值不写入，size 只认 20/50/100，保留其他参数', () => {
    assert.deepEqual(readPager(new URLSearchParams('page=3&size=50')), { page: 3, size: 50 })
    assert.deepEqual(readPager(new URLSearchParams('page=-1&size=33')), { page: 1, size: 20 })
    assert.equal(writePager(new URLSearchParams('node=laptop&page=4'), { page: 1, size: 20 }).toString(), 'node=laptop')
    const p = writePager(new URLSearchParams('node=laptop'), { page: 2, size: 50 })
    assert.equal(p.get('node'), 'laptop')
    assert.equal(p.get('page'), '2')
    assert.equal(p.get('size'), '50')
  })

  test('slicePage', () => {
    const list = Array.from({ length: 45 }, (_, i) => i)
    assert.equal(slicePage(list, 1, 20).length, 20)
    assert.deepEqual(slicePage(list, 3, 20), [40, 41, 42, 43, 44])
  })
}

// ===== web-settings-model =====
{
  test('Agent 设定标签深链、空态、中心正文及三种安装状态', () => {
    const hash = agentsRouteHash('#/agents', { agent: 'cloud/claude', tab: 'settings' })
    assert.deepEqual(readAgentsRoute(hash), { view: 'agents', agent: 'cloud/claude', tab: 'settings' })
    assert.equal(agentSettings(undefined, 'claude'), null)
    const current = { version: '1.0.1', text: '## 记忆与交接' }
    const row = { agent: 'claude', path: '/isolated/.claude/CLAUDE.md', eligible: true, version: '1.0.1', distributedAt: '2026-11-27T12:00:00Z' }
    const view = (changes) => agentSettings({ current, installations: [{ ...row, ...changes }] }, 'claude')
    assert.equal(agentSettings({ current, installations: [row] }, 'other'), null)
    assert.deepEqual(view(), { current, path: row.path, version: row.version, distributedAt: row.distributedAt, status: 'synced' })
    assert.equal(view({ version: '1.0.0' }).status, 'pending')
    assert.equal(view({ version: undefined }).status, 'pending')
    assert.equal(view({ eligible: false }).status, 'pending')
    assert.equal(view({ drifted: true }).status, 'drifted')
    assert.equal(statusOf('settingsSync', 'synced').label, '一致')
    assert.equal(statusOf('settingsSync', 'drifted').label, '本地已修改')
  })
}

// ===== web-skill-model =====
{
  test('共享技能名称和版本去重，保留来源节点并合并宿主下发', () => {
    // observe skills 真实字段形状；复用共享库跨节点代理情形。
    const item = {
      name: 'example',
      version: '1.0',
      origin: { nodeId: 'origin' },
      distributions: [{ targetNodeId: 'a', targetAgentId: 'a/worker', status: 'synced' }],
    }
    const meshes = [
      { ok: true, nodeId: 'proxy', result: { items: [{ ...item, remote: true }] } },
      {
        ok: true,
        nodeId: 'origin',
        result: {
          items: [
            { ...item, description: '全文', distributions: [...item.distributions, { targetNodeId: 'b', targetAgentId: 'b/worker', status: 'synced' }] },
            { ...item, version: '2.0' },
          ],
        },
      },
    ]
    const rows = libraryRows(meshes)
    assert.equal(rows.length, 2)
    assert.equal(rows[0]._mesh, 'origin')
    assert.equal(rows[0].description, '全文')
    assert.equal(rows[0].distributions.length, 2)
    assert.deepEqual(libraryRows([{ ok: false }]), [])
    assert.equal(meshes[0].result.items[0].distributions.length, 1)
  })

  test('调用方（caller-only）照常成行并标记，额度不支持也保留；KPI 分开计数', () => {
    const mesh = { nodeId: 'node', alias: 'node' }
    const rows = mergeAgentRows(
      mesh,
      { agents: [{ agentId: 'node/receiver' }], callers: [{ agentId: 'node/unsupported' }, { agentId: 'node/quota' }] },
      {
        'node/unsupported': { status: 'unsupported' },
        'node/quota': { status: 'healthy', allowance: { type: 'subscription', windows: [{ window: 'weekly', remainingPercent: 25 }] } },
      },
    )
    assert.deepEqual(
      rows.map((r) => r.agent),
      ['receiver', 'unsupported', 'quota'],
    )
    assert.deepEqual(
      rows.map((r) => r.caller),
      [false, true, true],
    )
    assert.equal(rows[2].infoAgent, null)
    assert.equal(rows.length, 3)
    assert.equal(rows.filter((r) => r.caller).length, 2)
  })

  test('调用方标签文案与悬停提示统一，零调用方也如实计数', async () => {
    const { CALLER_LABEL, CALLER_TITLE } = await import('../apps/web/src/features/agents/labels.js')
    assert.equal(CALLER_LABEL, '调用方')
    assert.equal(CALLER_TITLE, '调用方：只向 mesh 发起任务，不接收任务（日志和配置中写作 caller）')
    assert.equal(mergeAgentRows({}, null, null).filter((r) => r.caller).length, 0)
  })

  test('技能拥有者：按目标去重并按节点分组', async () => {
    const a = [
      { targetAgentId: 'laptop/codex', status: 'synced', version: '1.0.0', distributedAt: '2026-01-01T00:00:00Z' },
      { targetAgentId: 'mac/claude', status: 'blocked' },
      { targetAgentId: 'bad', status: 'synced' },
    ]
    const b = [
      { targetAgentId: 'laptop/codex', status: 'synced' },
      { targetAgentId: 'laptop/alpha', status: 'synced', version: '1.0.0' },
      { targetAgentId: 'cloud/dsh', status: 'synced' },
      { targetAgentId: 'laptop/*', status: 'synced' },
    ]
    const owners = installationOwners({ distributions: a }, b, undefined)
    assert.deepEqual(
      owners.map((o) => o.key),
      ['laptop/codex', 'laptop/alpha', 'cloud/dsh', 'laptop/*'],
    )
    assert.equal(owners[0].version, '1.0.0')
    assert.equal(owners[0].distributedAt, '2026-01-01T00:00:00Z')
    // 节点副本（node/*）带 nodeCopy 标记，不算 Agent
    assert.deepEqual(
      owners.map((o) => [o.agent, o.nodeCopy]),
      [
        ['codex', false],
        ['alpha', false],
        ['dsh', false],
        ['节点副本', true],
      ],
    )
    const groups = groupOwnersByNode(owners)
    // 节点副本排在该节点所有 Agent 之前
    assert.deepEqual(
      groups.map((g) => [g.node, g.agents.map((x) => x.agent)]),
      [
        ['laptop', ['节点副本', 'alpha', 'codex']],
        ['cloud', ['dsh']],
      ],
    )
    assert.deepEqual(groupOwnersByNode([]), [])
  })

  test('安装状态：本地已修改优先于待同步，Agent 页给出它装着的版本和同一个状态', () => {
    const row = {
      name: 'shared-tool',
      version: '2.0.0',
      currentVersion: '3.0.0',
      distributions: [
        { targetAgentId: 'mac/one', status: 'synced', version: '2.0.0' },
        { targetAgentId: 'mac/two', status: 'synced', version: '1.0.0' },
        { targetAgentId: 'mac/three', status: 'drifted', version: '1.0.0' },
        { targetAgentId: 'mac/*', status: 'drifted', version: '2.0.0' },
        { targetAgentId: 'mac/four', status: 'synced' },
        { targetAgentId: 'mac/five', status: 'skipped-unmanaged' },
      ],
    }
    assert.deepEqual(
      installationOwners(row).map(({ agent, state }) => [agent, state]),
      [
        ['one', 'ok'],
        ['two', 'outdated'],
        ['three', 'drifted'],
        ['节点副本', 'drifted'],
        ['four', 'ok'],
      ],
    )
    assert.equal(installationOwners({ ...row, version: undefined })[0].state, 'outdated')
    const other = { name: 'a-tool', version: '1.0.0', distributions: [{ targetAgentId: 'mac/two', status: 'failed', error: 'spawn ENOENT' }] }
    const installs = agentInstalls([row, other])
    assert.deepEqual(installs.get('mac/three'), [{ name: 'shared-tool', description: '', version: '1.0.0', state: 'drifted' }])
    assert.deepEqual(installs.get('mac/two'), [
      { name: 'a-tool', description: '', version: null, state: 'failed', error: 'spawn ENOENT' },
      { name: 'shared-tool', description: '', version: '1.0.0', state: 'outdated' },
    ])
    assert.equal(installedCount(installs.get('mac/two')), 1, '没装上的不计入个数')
    assert.equal(installs.has('mac/*'), false, '节点副本不是 Agent')
  })

  test('技能列表固定按更新时间倒序，同时间按名称排序，不修改原数组', () => {
    const rows = [
      { name: 'b-skill', updatedAt: '2026-01-02T00:00:00Z' },
      { name: 'a-skill', updatedAt: '2026-01-03T00:00:00Z' },
      { name: 'c-skill', updatedAt: '2026-01-02T00:00:00Z' },
    ]
    assert.deepEqual(
      sortLibraryRows(rows).map((r) => r.name),
      ['a-skill', 'b-skill', 'c-skill'],
    )
    assert.equal(rows[0].name, 'b-skill')
  })

  test('origin 解析：agentId 带节点前缀时拆开，不再和 nodeId 重复拼接', async () => {
    assert.deepEqual(parseOrigin({ nodeId: 'mac-primary', agentId: 'cloud/echo' }), { node: 'cloud', agent: 'echo' })
    assert.deepEqual(parseOrigin({ nodeId: 'cloud-primary', agentId: 'dsh' }), { node: 'cloud-primary', agent: 'dsh' })
    assert.deepEqual(parseOrigin({ nodeId: 'cloud-primary' }), { node: 'cloud-primary', agent: '' })
    assert.deepEqual(parseOrigin(null), { node: '', agent: '' })
  })

  test('文件树分组：根文件在前、目录排序、隐藏 __pycache__ 并计数', async () => {
    const files = [
      { path: 'scripts/b.py', bytes: 1 },
      { path: 'SKILL.md', bytes: 2 },
      { path: 'scripts/__pycache__/b.pyc', bytes: 3 },
      { path: 'references/x.md', bytes: 4 },
      { path: 'scripts/a.py', bytes: 5 },
      { path: '__pycache__/z.pyc', bytes: 6 },
    ]
    const { groups, hidden } = groupFiles(files)
    assert.equal(hidden, 2)
    assert.deepEqual(
      groups.map((g) => g.dir),
      ['', 'references', 'scripts'],
    )
    assert.deepEqual(
      groups[2].files.map((f) => f.name),
      ['a.py', 'b.py'],
    )
    assert.deepEqual(groupFiles(undefined), { groups: [], hidden: 0 })
    assert.equal(isPreviewable('text/markdown'), true)
    assert.equal(isPreviewable('application/octet-stream'), true)
    assert.equal(isPreviewable('image/png'), false)
    assert.equal(isPreviewable('application/pdf'), false)
    assert.equal(isPreviewable(undefined), true)
  })

  test('SKILL.md 头部：只列页头没有的作者和许可', () => {
    const r = splitFrontmatter('---\nname: demo\nversion: 1.2.0\nlicense: MIT\nauthor: "带引号: 作者"\n---\n# 标题\n正文')
    assert.deepEqual(r, {
      shown: [
        { label: '作者', value: '带引号: 作者' },
        { label: '许可', value: 'MIT' },
      ],
      body: '# 标题\n正文',
    })
    assert.deepEqual(splitFrontmatter('---\nname: demo\n---\n正文'), { shown: [], body: '正文' })
    assert.deepEqual(splitFrontmatter('# 没有头部'), { shown: [], body: '# 没有头部' })
    assert.equal(splitFrontmatter(undefined).body, '')
  })

  test('版本表最新在前并标记当前版本', async () => {
    const rows = versionRows(
      [
        { version: '1.0.0', updatedAt: '2026-01-01T00:00:00Z' },
        { version: '1.1.0', updatedAt: '2026-01-02T00:00:00Z' },
      ],
      '1.1.0',
    )
    assert.deepEqual(
      rows.map((r) => [r.version, r.current]),
      [
        ['1.1.0', true],
        ['1.0.0', false],
      ],
    )
    assert.deepEqual(versionRows(undefined, '1'), [])
  })

  test('以 .env 开头的文件名视为敏感，不发预览请求', async () => {
    for (const p of ['.env', 'scripts/.env.local', 'a/b/.env']) assert.equal(isSensitiveFile(p), true, p)
    for (const p of ['SKILL.md', 'env.md', 'scripts/my.env', '.envrc/x.md', 'a.env/b']) assert.equal(isSensitiveFile(p), false, p)
    assert.equal(isSensitiveFile(undefined), false)
  })
}

// ===== web-model-catalog =====
test('服务档后缀与守护端的词表一致', () => assert.deepEqual(SERVICE_TIERS, [...DAEMON_TIERS]))
{
  // 合成数据，形状照抄 models 段真实输出。
  const entry = (id, channelAgent, over = {}) => ({
    id,
    name: id,
    channelAgent,
    capabilities: ['chat'],
    default: false,
    status: 'available',
    updatedAt: 1794054922631,
    metaMatch: null,
    metaId: null,
    modelKey: null,
    officialName: null,
    priceSource: null,
    quotaScope: null,
    contextWindow: null,
    pricing: null,
    ...over,
  })
  const meshOf = (alias, models) => ({
    ok: true,
    nodeId: `${alias}-primary`,
    alias,
    result: { models },
  })
  // channels 段 quotas 里单个 agent 的额度对象（mergeAgentRows 行里 row.quota 的形状）
  const subQuota = (windows, extra = {}) => ({
    status: 'healthy',
    allowance: { type: 'subscription', windows },
    updatedAt: 1,
    ...extra,
  })
  const credQuota = (balance, extra = {}) => ({
    status: 'healthy',
    allowance: { type: 'credits', balance, packages: [], ...extra },
    updatedAt: 1,
  })

  test('调用方目录保留各宿主的默认模型和档位，空目录仍提供模型标签', () => {
    const mesh = meshOf('cloud', [entry('gemini-4-neon-low', 'worker', { modelKey: 'gemini-4-neon', efforts: [{ id: 'low' }] })])
    assert.equal(hasCallerModelCatalog(mesh, 'antigravity'), false)
    mesh.result.callerModels = { antigravity: [] }
    assert.equal(hasCallerModelCatalog(mesh, 'antigravity'), true)
    assert.equal(agentModelCount(mergeModelCatalog([mesh]), 'cloud/antigravity'), 0)

    const gemini = { id: 'gemini-4-neon', name: 'Gemini 4 Neon', default: true, efforts: [{ id: 'high' }], defaultEffort: 'high' }
    mesh.result.callerModels.antigravity.push(entry(gemini.id, 'antigravity', { ...gemini, modelKey: gemini.id }))
    const [model] = mergeModelCatalog([mesh])
    assert.equal(model.name, gemini.name)
    assert.deepEqual(model.efforts, ['low', 'high'])
    assert.deepEqual(model.via['cloud/antigravity'].models, [gemini])
    assert.deepEqual(sortedAgentPills(model, () => ({ rank: 5 })).at(-1), {
      key: 'cloud/antigravity',
      ids: [gemini.id],
      caller: true,
      quota: null,
    })
  })

  test('mergeModelCatalog：跨节点同一 modelKey 合并成一行，via 带两个节点', () => {
    const catalog = mergeModelCatalog([
      meshOf('cloud', [
        entry('claude-opus-5-5-medium', 'alpha', {
          modelKey: 'claude-opus-5-5',
          officialName: 'Claude Opus 5.5',
          priceSource: 'anthropic',
          metaMatch: 'exact',
          metaId: 'claude-opus-5-5',
          contextWindow: 1000000,
          pricing: { inputUSD: 4, outputUSD: 20 },
          efforts: [{ id: 'medium' }],
          quotaScope: { categories: ['Claude and GPT models'] },
        }),
      ]),
      meshOf('laptop', [
        entry('relay/claude-opus-5-5', 'dsh', {
          modelKey: 'claude-opus-5-5',
          officialName: 'Claude Opus 5.5',
          priceSource: 'anthropic',
          metaMatch: 'exact',
          metaId: 'claude-opus-5-5',
          contextWindow: 1000000,
          pricing: { inputUSD: 4, outputUSD: 20 },
        }),
      ]),
      { ok: false, alias: 'mac', error: 'Peer unreachable' }, // 观察失败节点跳过
    ])
    assert.equal(catalog.length, 1)
    const m = catalog[0]
    assert.equal(m.key, 'claude-opus-5-5')
    assert.equal(m.name, 'Claude Opus 5.5')
    assert.equal(m.id, 'claude-opus-5-5')
    assert.equal(m.contextWindow, 1000000)
    assert.deepEqual(m.pricing, { inputUSD: 4, outputUSD: 20 })
    assert.equal(m.priceSource, 'anthropic')
    assert.deepEqual(Object.keys(m.via).sort(), ['cloud/alpha', 'laptop/dsh'])
    assert.deepEqual(m.via['cloud/alpha'].ids, ['claude-opus-5-5-medium'])
    assert.deepEqual(m.via['laptop/dsh'].ids, ['relay/claude-opus-5-5'])
    assert.deepEqual(m.via['cloud/alpha'].quotaScope, { categories: ['Claude and GPT models'] })
    assert.equal(m.via['laptop/dsh'].quotaScope, null)
  })

  test('modelIdName：[提供方, 模型] JSON 数组取模型名，其余原样返回，与守护端一致', () => {
    const id = '["gateway","deepseek-v4-1-flash"]'
    assert.equal(modelIdName(id), 'deepseek-v4-1-flash')
    assert.equal(modelName(id), modelIdName(id))
    assert.equal(modelIdName(`${id} · high`), 'deepseek-v4-1-flash · high')
    const plain = ['deepseek-v4-1-flash', 'custom:gateway:beam', '["only"]', '["a","b","c"]', '[1,2]', '["a",""]', '[bad json', '{"a":1}', '']
    for (const raw of plain) {
      assert.equal(modelIdName(raw), raw)
      assert.equal(modelName(raw), raw)
    }
    for (const raw of [null, undefined]) assert.equal(modelIdName(raw), raw)
  })

  test('mergeModelCatalog：合并键相同就是一行，via.ids 保留宿主原始 id', () => {
    const dshId = '["gateway","deepseek-v4-1-flash"]'
    const modelKey = 'deepseek-v4-1-flash'
    const catalog = mergeModelCatalog([
      meshOf('cloud', [
        entry('deepseek-v4-1-flash', 'worker', {
          modelKey: 'deepseek-v4-1-flash',
          officialName: 'DeepSeek V4.1 Flash',
          priceSource: 'deepseek',
          metaId: 'deepseek-v4-1-flash',
        }),
        entry(dshId, 'dsh', { modelKey, efforts: [{ id: 'medium' }, { id: 'high' }] }),
      ]),
      meshOf('mac', [entry(dshId, 'dsh', { modelKey })]),
      meshOf('laptop', [entry(dshId, 'dsh', { modelKey })]),
    ])
    assert.equal(catalog.length, 1)
    const [m] = catalog
    assert.equal(m.key, 'deepseek-v4-1-flash')
    assert.equal(m.name, 'DeepSeek V4.1 Flash')
    assert.equal(m.group, 'DeepSeek')
    assert.deepEqual(Object.keys(m.via).sort(), ['cloud/dsh', 'cloud/worker', 'laptop/dsh', 'mac/dsh'])
    assert.deepEqual(m.via['cloud/dsh'].ids, [dshId])
    assert.deepEqual(m.via['laptop/dsh'].ids, [dshId])
    assert.deepEqual(m.efforts, ['medium', 'high'])
    assert.equal(agentModelCount(catalog, 'mac/dsh'), 1)
  })

  test('mergeModelCatalog：efforts 合并去重，未知档位保持首次出现顺序', () => {
    const catalog = mergeModelCatalog([
      meshOf('laptop', [
        entry('gemini-4-argon-high', 'relay', { modelKey: 'gemini-4-argon', efforts: [{ id: 'ultra' }, { id: 'high' }] }),
        entry('gemini-4-argon-low', 'relay', { modelKey: 'gemini-4-argon', efforts: [{ id: 'low' }, { id: 'ultra' }, { id: 'custom' }] }),
        entry('relay/gemini-4-argon-medium', 'dsh', { modelKey: 'gemini-4-argon', efforts: [{ id: 'max' }, { id: 'medium' }] }),
        entry('relay/gemini-4-argon', 'dsh', { modelKey: 'gemini-4-argon' }),
      ]),
    ])
    assert.deepEqual(catalog[0].efforts, ['low', 'medium', 'high', 'max', 'ultra', 'custom'])
  })

  test('mergeModelCatalog：officialName 缺失回退 key；宿主 name 不参与显示', () => {
    const catalog = mergeModelCatalog([meshOf('laptop', [entry('gateway/g-3.8-flash', 'dsh', { modelKey: 'g-3-8-flash', name: 'Relay 网关模型' })])])
    assert.equal(catalog[0].name, 'g-3-8-flash')
    assert.equal(catalog[0].id, 'g-3-8-flash') // 无元数据时 id 回退 key
  })

  test('mergeModelCatalog：服务档单独成行，无元数据时 contextWindow/pricing/name 如实回落', () => {
    const catalog = mergeModelCatalog([
      meshOf('laptop', [
        entry('relay/gpt-6-astra-priority', 'dsh', { modelKey: 'gpt-6-astra-priority' }),
        entry('relay/gpt-6-astra', 'dsh', {
          modelKey: 'gpt-6-astra',
          officialName: 'GPT-6 Astra',
          metaMatch: 'exact',
          metaId: 'gpt-6-astra',
          contextWindow: 1050000,
          pricing: { inputUSD: 10, outputUSD: 50 },
          priceSource: 'openai',
        }),
      ]),
    ])
    assert.equal(catalog.length, 2)
    const svc = catalog.find((m) => m.key === 'gpt-6-astra-priority')
    assert.equal(svc.name, 'gpt-6-astra-priority') // name 回退 key
    assert.equal(svc.contextWindow, null)
    assert.equal(svc.pricing, null)
    assert.equal(svc.priceSource, null)
    const base = catalog.find((m) => m.key === 'gpt-6-astra')
    assert.equal(base.contextWindow, 1050000)
    assert.equal(base.group, 'OpenAI') // 厂商自营 priceSource 映射
  })

  test('mergeModelCatalog：via 中 ids 去重保持首次出现顺序，quotaScope 取首个非 null', () => {
    const catalog = mergeModelCatalog([
      meshOf('cloud', [
        entry('openai-api:glm-5.3-flash', 'echo', { modelKey: 'glm-5-3-flash' }),
        entry('custom:magpie:glm-5.3-flash', 'echo', { modelKey: 'glm-5-3-flash', quotaScope: { free: true } }),
        entry('custom:gateway:glm-5.3-flash', 'echo', { modelKey: 'glm-5-3-flash' }),
        entry('openai-api:glm-5.3-flash', 'echo', { modelKey: 'glm-5-3-flash', quotaScope: { categories: ['X'] } }),
      ]),
    ])
    const via = catalog[0].via['cloud/echo']
    assert.deepEqual(via.ids, ['openai-api:glm-5.3-flash', 'custom:magpie:glm-5.3-flash', 'custom:gateway:glm-5.3-flash'])
    assert.deepEqual(via.quotaScope, { free: true })
  })

  test('mergeModelCatalog：5 类 group 判定', () => {
    const catalog = mergeModelCatalog([
      meshOf('laptop', [
        // fusion- 前缀 → 组合模型
        entry('fusion-auto-code', 'relay', { modelKey: 'fusion-auto-code' }),
        // 无元数据且全部宿主 id 走 custom:/openai-api: 前缀 → 自建网关
        entry('custom:gateway:beam-free', 'dsh', { modelKey: 'beam-free' }),
        entry('openai-api:beam-free', 'echo', { modelKey: 'beam-free' }),
        // priceSource 命中厂商自营表 → 厂商名
        entry('claude-sonnet-5-5', 'relay', {
          modelKey: 'claude-sonnet-5-5',
          officialName: 'Claude Sonnet 5.5',
          metaMatch: 'exact',
          metaId: 'claude-sonnet-5-5',
          priceSource: 'anthropic',
          contextWindow: 1000000,
          pricing: { inputUSD: 2, outputUSD: 10 },
        }),
        // 无 priceSource、key 前缀推断 → 厂商名（glm → 智谱 GLM）
        entry('gateway/glm-5-3', 'dsh', { modelKey: 'glm-5-3' }),
        // 都不命中 → 其他
        entry('gateway/gateway-story-generate', 'dsh', { modelKey: 'gateway-story-generate' }),
      ]),
    ])
    const byKey = new Map(catalog.map((m) => [m.key, m.group]))
    assert.equal(byKey.get('fusion-auto-code'), '组合模型')
    assert.equal(byKey.get('beam-free'), '自建网关')
    assert.equal(byKey.get('claude-sonnet-5-5'), 'Anthropic')
    assert.equal(byKey.get('glm-5-3'), '智谱 GLM')
    assert.equal(byKey.get('gateway-story-generate'), '其他')
  })

  test('mergeModelCatalog：自建网关判定优先级高于 key 前缀（全部 id 走网关前缀时）', () => {
    const catalog = mergeModelCatalog([
      meshOf('laptop', [
        // key 前缀命中 glm，但全部 id 都是 custom:/openai-api: 且无元数据 → 自建网关
        entry('custom:magpie:glm-5-3', 'dsh', { modelKey: 'glm-5-3' }),
        entry('openai-api:glm-5-3', 'echo', { modelKey: 'glm-5-3' }),
      ]),
    ])
    assert.equal(catalog[0].group, '自建网关')
  })

  test('agentQuotaForModel：quotaScope.free 返回免费档（无额度数据也成立）', () => {
    assert.deepEqual(agentQuotaForModel(null, { free: true }), { text: '免费档', percent: 100, rank: 100 })
    assert.deepEqual(agentQuotaForModel({ status: 'unsupported', allowance: null }, { free: true }), { text: '免费档', percent: 100, rank: 100 })
  })

  test('agentQuotaForModel：积分制余额文本与分档', () => {
    assert.deepEqual(agentQuotaForModel(credQuota(3200), null), { text: '3.2k cr', percent: 100, rank: 80 })
    assert.deepEqual(agentQuotaForModel(credQuota(100), null), { text: '100 cr', percent: 40, rank: 80 })
    assert.deepEqual(agentQuotaForModel(credQuota(30), null), { text: '30 cr', percent: 10, rank: 80 })
  })

  test('agentQuotaForModel：订阅制按 quotaScope.categories 取窗口剩余最小值', () => {
    const quota = subQuota([
      { window: '5h', category: 'Claude and GPT models', remainingPercent: 62 },
      { window: 'weekly', category: 'Claude and GPT models', remainingPercent: 18 },
      { window: 'weekly', category: 'Gemini Models', remainingPercent: 100 },
    ])
    assert.deepEqual(agentQuotaForModel(quota, { categories: ['Claude and GPT models'] }), { text: '18%', percent: 18, rank: 18 })
    // 分类一个都匹配不上 → 回退全部窗口（保守）
    assert.deepEqual(agentQuotaForModel(quota, { categories: ['不存在的分类'] }), { text: '18%', percent: 18, rank: 18 })
    assert.deepEqual(agentQuotaForModel(quota, { categories: ['Gemini Models'] }), { text: '100%', percent: 100, rank: 100 })
    // 无 categories → 全部窗口
    assert.deepEqual(agentQuotaForModel(quota, null), { text: '18%', percent: 18, rank: 18 })
  })

  test('agentQuotaForModel：无额度 / unsupported / 无 allowance / 窗口全部非数字 → null', () => {
    assert.equal(agentQuotaForModel(null, null), null)
    assert.equal(agentQuotaForModel({ status: 'unsupported', allowance: null }, null), null)
    assert.equal(agentQuotaForModel({ status: 'healthy', allowance: null }, null), null)
    assert.equal(agentQuotaForModel(subQuota([{ window: '5h', category: 'X' }]), null), null)
  })

  test('agentModelCount：计 via 含该 agent 的目录项数', () => {
    const catalog = mergeModelCatalog([
      meshOf('cloud', [entry('m1', 'alpha', { modelKey: 'a' }), entry('m2', 'alpha', { modelKey: 'b' }), entry('m3', 'echo', { modelKey: 'c' })]),
      meshOf('laptop', [
        entry('m4', 'alpha', { modelKey: 'b' }), // 同 key 跨节点：计 1
      ]),
    ])
    assert.equal(agentModelCount(catalog, 'cloud/alpha'), 2)
    assert.equal(agentModelCount(catalog, 'laptop/alpha'), 1)
    assert.equal(agentModelCount(catalog, 'cloud/echo'), 1)
    assert.equal(agentModelCount(catalog, 'mac/codex'), 0)
  })

  // ── groupModelCatalog / sortedAgentPills（按模型视图）──

  const row = (key, group, via, over = {}) => ({ key, name: over.name ?? key, id: over.id ?? key, via, group, ...over })

  test('groupModelCatalog：组顺序=行数降序，其他/自建网关/组合模型固定末尾；组内按 Agent 数降序再按 name', () => {
    const rows = [
      row('z1', '其他', { 'a/x': { ids: [] } }),
      row('f1', '组合模型', { 'a/x': { ids: [] } }),
      row('g1', '自建网关', { 'a/x': { ids: [] } }),
      row('a2', 'Anthropic', { 'a/x': { ids: [] }, 'b/y': { ids: [] } }, { name: 'B 模型' }),
      row('a1', 'Anthropic', { 'a/x': { ids: [] }, 'b/y': { ids: [] }, 'c/z': { ids: [] } }, { name: 'Z 模型' }),
      row('a3', 'Anthropic', { 'a/x': { ids: [] }, 'b/y': { ids: [] } }, { name: 'A 模型' }),
      row('o1', 'OpenAI', { 'a/x': { ids: [] } }),
    ]
    const groups = groupModelCatalog(rows)
    assert.deepEqual(
      groups.map((g) => g.group),
      ['Anthropic', 'OpenAI', '其他', '自建网关', '组合模型'],
    )
    // 组内：3 个 Agent 的 a1 在前，2 个 Agent 的按 name
    assert.deepEqual(
      groups[0].rows.map((m) => m.key),
      ['a1', 'a3', 'a2'],
    )
    assert.equal(groups.find((g) => g.group === '自建网关').collapsedByDefault, true)
    assert.equal(groups.find((g) => g.group === '组合模型').collapsedByDefault, true)
    assert.equal(groups.find((g) => g.group === '其他').collapsedByDefault, false)
    assert.equal(groups.find((g) => g.group === 'Anthropic').collapsedByDefault, false)
  })

  test('sortedAgentPills：按 quota.rank 降序、null 排最后、同 rank 按 key', () => {
    const item = row('m', 'X', {
      'cloud/alpha': { ids: ['i1'], quotaScope: { free: true } },
      'laptop/relay': { ids: ['i2'], quotaScope: null },
      'mac/codex': { ids: ['i3'], quotaScope: { categories: ['ChatGPT plus'] } },
      'cloud/echo': { ids: ['i4'], quotaScope: null },
    })
    const quotaByKey = {
      'cloud/alpha': { status: 'unsupported', allowance: null },
      'laptop/relay': { status: 'unsupported', allowance: null },
      'mac/codex': subQuota([{ window: 'weekly', category: 'ChatGPT plus', remainingPercent: 18 }]),
      'cloud/echo': { status: 'unsupported', allowance: null },
    }
    const pills = sortedAgentPills(item, (key, scope) => agentQuotaForModel(quotaByKey[key], scope))
    assert.deepEqual(
      pills.map((p) => p.key),
      ['cloud/alpha', 'mac/codex', 'cloud/echo', 'laptop/relay'],
    )
    assert.equal(pills[0].quota.rank, 100) // free 档置顶（quota 缺失也成立）
    assert.equal(pills[1].quota.rank, 18)
    assert.equal(pills[2].quota, null)
    assert.equal(pills[3].quota, null)
  })

  test('displayName: fusion pair, missing service tier appended, fallback to key', async () => {
    const { displayName } = await import('../apps/web/src/model/model-catalog.js')
    assert.equal(displayName('fusion-gpt-6-sol-high-sidekick-swe-2-medium', null), 'gpt-6-sol-high ＋ swe-2-medium')
    assert.equal(displayName('claude-opus-5-fast', 'Claude Opus 5'), 'Claude Opus 5 · fast')
    assert.equal(displayName('claude-sonnet-4-6-thinking-1m', 'Claude Sonnet 4.6 Thinking'), 'Claude Sonnet 4.6 Thinking · 1m')
    assert.equal(displayName('claude-opus-5', 'Claude Opus 5'), 'Claude Opus 5')
    assert.equal(displayName('hy3-x', null), 'hy3-x')
  })

  test('model catalog distinguishes an empty partial catalog, its expiry, and unreported status', () => {
    const now = Date.parse('2026-11-29T06:30:00Z')
    const mesh = {
      ok: true,
      result: {
        models: [],
        agentCatalogs: {
          claude: { complete: false, checkedAt: '2026-11-29T06:20:00Z', expiresAt: '2026-11-29T06:35:00Z' },
        },
      },
    }
    assert.deepEqual(modelCatalogStatus(mesh, 'claude', now), ['目录不完整'])
    assert.deepEqual(modelCatalogStatus(mesh, 'claude', now + 5 * 60_000), ['目录不完整', '目录已过期'])
    mesh.result.agentCatalogs.claude.stale = true
    assert.deepEqual(modelCatalogStatus(mesh, 'claude', now), ['目录不完整', '上次目录'])
    assert.deepEqual(modelCatalogStatus({ ok: true, result: { models: [] } }, 'claude', now), [])
  })
}

// ===== web-task-effort =====
{
  test('task details prefer host-reported effort, then requested effort, then default', () => {
    const task = (effort) => ({ metadata: { mesh: { effort } } })
    assert.equal(taskEffortLabel(task({ requested: 'high', reported: 'low' })), 'low')
    assert.equal(taskEffortLabel(task({ requested: 'high', reported: null })), 'high')
    assert.equal(taskEffortLabel(task({ requested: null, reported: null })), '默认')
    assert.equal(taskEffortLabel({}), '默认')
  })

  test('dispatch view shows the selected effort and preserves legacy records', () => {
    const selected = { node: 'node', agent: 'agent', model: 'model' }
    assert.deepEqual(selectedOf({ selected }), selected)
    assert.equal(selectedOf({ selected: { ...selected, effort: 'high' } }).effort, 'high')
    assert.equal(selectedOf({ selected: { ...selected, effort: null } }).effort, '默认')
  })
}

test('shared policy renders the primary once and identifies only different versions', () => {
  const local = (alias, version, source = 'cache') => ({ alias, ok: true, result: { version, source } })
  const primary = local('cloud', 4, 'primary')
  const equal = local('mac', 4)
  const ahead = local('laptop', 5)
  const offline = { alias: 'cloud', ok: false }
  assert.deepEqual(sharedPolicy([ahead, primary, equal]), { primary, skewed: [ahead] })
  assert.deepEqual(sharedPolicy([equal, offline, ahead]), { primary: ahead, skewed: [equal] })
  assert.deepEqual(sharedPolicy([offline]), { primary: null, skewed: [] })
})
