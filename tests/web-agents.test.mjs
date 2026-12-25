// 控制台 Agents 页：Agent 卡片、插件、节点标签、导航计数。

import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import test from 'node:test'
import { shouldContinue, taskBadge } from '../apps/web/src/app/nav-counts.js'
import { receivedTaskRange } from '../apps/web/src/features/agents/agent-task-history.js'
import { hostOf, iconOf, indexAgentHosts } from '../apps/web/src/lib/agent-hosts.js'
import { agentIcon } from '../apps/web/src/lib/agent-icons.js'
import { nodeDevice, offlineBoxes, registerNodeAliases } from '../apps/web/src/lib/api.js'
import { fmtTime } from '../apps/web/src/lib/format.js'
import { requestCache, requestKey } from '../apps/web/src/lib/request-cache.js'
import { agentsRouteHash, drawerTabs, readAgentsRoute } from '../apps/web/src/model/agents-route.js'
import { mergeConversations, sourceName, taskSource } from '../apps/web/src/model/conversation-model.js'
import { agentInstalls, installationTags, installHosts, libraryRows } from '../apps/web/src/model/library-model.js'
import { quotaView } from '../apps/web/src/model/overview-model.js'
import { webSource } from './helpers/web-source.mjs'

// ===== web-agents =====
{
  // 真实形状（2026-11 三节点 observe 快照）：
  // quotas 键与 distributions.targetAgentId 同为「节点别名/agent 短 id」口径（laptop/relay）；
  // 窗口 {category,window,remainingPercent,usedPercent,resetTime,resetAt}；
  // 积分包 {name,amount,unit,expireAt}；distributions {targetAgentId,targetNodeId,path,version,status,distributedAt}。

  const NOW = new Date(2026, 10, 7, 12)
  const hour = 3600e3
  const win = (window, remainingPercent, resetAt, category) => ({
    category,
    window,
    remainingPercent,
    usedPercent: 100 - remainingPercent,
    resetTime: new Date(resetAt).toISOString(),
    resetAt,
  })
  const subQuota = (windows, extra = {}) => ({
    status: 'healthy',
    allowance: { type: 'subscription', windows },
    updatedAt: Date.parse('2026-11-07T11:00:00Z'),
    ...extra,
  })
  const credQuota = (balance, packages, plan) => ({
    status: 'healthy',
    allowance: { type: 'credits', user: 'b3c6', plan, balance, packages },
    updatedAt: Date.parse('2026-11-07T11:00:00Z'),
  })
  const rowOf = (agent, quota, { node = 'laptop', caller = false } = {}) => ({
    mesh: { nodeId: `${node}-primary`, alias: node },
    node,
    key: agent,
    agent,
    infoAgent: caller ? null : { status: 'ready' },
    quota,
    caller,
  })

  // ── quotaView ──

  test('quotaView：多分类矩阵保留所有窗口、缺格和瓶颈信息', () => {
    const row = rowOf(
      'alpha',
      subQuota([
        win('weekly', 100, NOW.getTime() + 7 * 24 * hour, 'Gemini Models'),
        win('5h', 24, NOW.getTime() + 2 * hour, 'Gemini Models'),
        win('weekly', 60, NOW.getTime() + 7 * 24 * hour, 'Claude and GPT models'),
        win('5h', 41, NOW.getTime() + hour, 'Claude and GPT models'),
        win('weekly', 9, NOW.getTime() + 3 * 24 * hour, 'Gemini 4 Argon'),
      ]),
    )
    const s = quotaView(row, NOW)
    assert.equal(s.kind, 'matrix')
    assert.equal(Object.hasOwn(s, 'single'), false)
    assert.equal(Object.hasOwn(s, 'tag'), false)
    assert.deepEqual(s.columns, [
      { window: '5h', label: '5 小时' },
      { window: 'weekly', label: '周' },
    ])
    assert.deepEqual(
      s.rows.map((r) => r.name),
      ['Gemini', 'Claude/GPT', 'Gemini 4 Argon'],
    )
    assert.deepEqual(
      s.rows.map((r) => r.cells.map((cell) => cell?.percent ?? null)),
      [
        [24, 100],
        [41, 60],
        [null, 9],
      ],
    )
    assert.equal(s.rows[2].cells[0], null)
    assert.equal(s.rows[1].title, 'Claude and GPT models')
    assert.equal(s.rows[0].cells[0].level, 'warn')
    assert.equal(s.rows[2].cells[1].bottleneck, true)
    assert.deepEqual(s.bottleneck, {
      percent: 9,
      level: 'bad',
      name: 'Gemini 4 Argon',
      window: 'weekly',
      label: 'Gemini 4 Argon 周额度',
      resetText: '3 天后',
    })
  })

  test('quotaView：单分类订阅行名为订阅额度，title 保留原分类，结论只写窗口', () => {
    const s = quotaView(
      rowOf('codex', subQuota([win('weekly', 56, NOW.getTime() + 18 * hour, 'ChatGPT plus'), win('5h', 28, NOW.getTime() + hour, 'ChatGPT plus')])),
      NOW,
    )
    assert.equal(Object.hasOwn(s, 'single'), false)
    assert.equal(Object.hasOwn(s, 'tag'), false)
    assert.equal(s.rows.length, 1)
    assert.equal(s.rows[0].name, '订阅额度')
    assert.equal(s.rows[0].title, 'ChatGPT plus')
    assert.deepEqual(
      s.columns.map((c) => c.label),
      ['5 小时', '周'],
    )
    assert.equal(s.bottleneck.label, '5 小时额度')
  })

  test('quotaView：无分类单行名称为订阅额度，日窗口排在周窗口前', () => {
    const s = quotaView(rowOf('relay', subQuota([win('weekly', 35, NOW.getTime() + 18 * hour), win('1d', 50, NOW.getTime() + 20 * hour)])), NOW)
    assert.equal(Object.hasOwn(s, 'single'), false)
    assert.equal(Object.hasOwn(s, 'tag'), false)
    assert.deepEqual(
      s.columns.map((c) => c.label),
      ['日', '周'],
    )
    assert.equal(s.rows[0].category, null)
    assert.equal(s.rows[0].name, '订阅额度')
    assert.equal(s.rows[0].title, '订阅额度（不区分模型）')
    assert.equal(s.bottleneck.label, '周额度')
    const claude = quotaView(rowOf('claude', subQuota([win('5h', 65, NOW.getTime() + hour), win('weekly', 85, NOW.getTime() + 2 * hour)])), NOW)
    assert.deepEqual(
      claude.rows.map((r) => r.name),
      ['订阅额度'],
    )
    assert.equal(claude.bottleneck.label, '5 小时额度')
  })

  test('quotaView：无分类与有分类窗口混排，未知窗口按原值排在已知窗口之后', () => {
    const s = quotaView(
      rowOf(
        'claude',
        subQuota([
          { window: '5h', remainingPercent: 65 },
          { window: 'weekly', remainingPercent: 85 },
          { window: 'weekly', category: 'Opus', remainingPercent: 25 },
        ]),
      ),
      NOW,
    )
    assert.deepEqual(
      s.rows.map((r) => r.name),
      ['订阅额度', 'Opus'],
    )
    assert.equal(s.bottleneck.label, 'Opus 周额度')
    assert.equal(s.rows[1].cells[0], null)
    assert.equal(s.rows[1].cells[1].title, 'Opus · 周窗口剩 25%')
    const unknown = quotaView(
      rowOf(
        'x',
        subQuota([
          { window: 'quota', remainingPercent: 40 },
          { window: 'alpha', remainingPercent: 40 },
          { window: 'monthly', remainingPercent: 50 },
          { window: 'ignored', remainingPercent: '20' },
        ]),
      ),
      NOW,
    )
    assert.deepEqual(unknown.columns, [
      { window: 'monthly', label: '月' },
      { window: 'alpha', label: 'alpha' },
      { window: 'quota', label: 'quota' },
    ])
  })

  test('quotaView：重复组合保留每条提示，瓶颈并列取重置更早、再取先出现的窗口', () => {
    const early = NOW.getTime() + 2 * hour
    const late = NOW.getTime() + 5 * hour
    const s = quotaView(
      rowOf('x', subQuota([win('5h', 18, late, 'A'), win('weekly', 100, late, 'B'), win('weekly', 18, early, 'B'), win('monthly', 18, early, 'B')])),
      NOW,
    )
    assert.equal(s.bottleneck.label, 'B 周额度')
    assert.equal(s.bottleneck.resetText, '2 时后')
    const cell = s.rows[1].cells[1]
    assert.equal(cell.percent, 18)
    assert.equal(cell.resetAt, early)
    assert.equal(cell.bottleneck, true)
    assert.equal(s.rows.flatMap((r) => r.cells).filter((entry) => entry?.bottleneck).length, 1)
    const lines = cell.title.split('\n')
    assert.equal(lines.length, 2)
    assert.match(lines[0], /^B · 周窗口剩 100% · .* 重置（5 时后）$/)
    assert.match(lines[1], /^B · 周窗口剩 18% · .* 重置（2 时后）$/)
  })

  test('quotaView：全部充足时仍有 ok 瓶颈', () => {
    const s = quotaView(
      rowOf(
        'x',
        subQuota([
          { window: 'weekly', remainingPercent: 100 },
          { window: '5h', remainingPercent: 100 },
        ]),
      ),
      NOW,
    )
    assert.equal(s.bottleneck.level, 'ok')
    assert.equal(s.bottleneck.percent, 100)
    assert.equal(s.bottleneck.window, 'weekly')
    assert.equal(s.rows[0].cells[1].bottleneck, true)
  })

  test('quotaView：积分制 nearest 取 expireAt 最早的包（本地 MM-DD）', () => {
    const s = quotaView(
      rowOf(
        'coder',
        credQuota(
          1957.26,
          [
            { name: '月度包', amount: 500, unit: 'credits', expireAt: '2026-12-31T00:00:00.000Z' },
            { name: '赠送包', amount: 388.26, unit: 'credits', expireAt: '2026-11-30T15:10:31.000Z' },
          ],
          '免费',
        ),
      ),
      NOW,
    )
    assert.equal(s.kind, 'credits')
    assert.equal(s.balance, 1957.26)
    assert.equal(s.plan, '免费')
    assert.equal(s.packageCount, 2)
    assert.deepEqual(s.nearest, { date: '11-30', amount: 388.26 })
    const noExp = quotaView(rowOf('coder', credQuota(10, [{ name: 'x', amount: 10 }])), NOW)
    assert.equal(noExp.nearest, null)
  })

  test('quotaView：status（rate_limited）/ unsupported / 无额度 → na', () => {
    assert.deepEqual(quotaView(rowOf('x', { status: 'rate_limited', reason: '冷却中', allowance: null })), {
      kind: 'status',
      value: 'rate_limited',
      reason: '冷却中',
    })
    assert.deepEqual(quotaView(rowOf('x', { status: 'unsupported', reason: '宿主本身没有额度' })), { kind: 'na', reason: '宿主本身没有额度' })
    assert.deepEqual(quotaView(rowOf('x', null)), { kind: 'na', reason: '无额度数据' })
    assert.deepEqual(quotaView(rowOf('x', { status: 'healthy', allowance: null })), { kind: 'na', reason: '无额度数据' })
  })

  // ── agents-route 读写 ──

  test('readAgentsRoute：view 只认 models，agent 原样，tab 非法回落 overview', () => {
    assert.deepEqual(readAgentsRoute('#/agents'), { view: 'agents', agent: '', tab: 'overview' })
    assert.deepEqual(readAgentsRoute('#/agents?view=models'), { view: 'models', agent: '', tab: 'overview' })
    assert.deepEqual(readAgentsRoute('#/agents?view=x'), { view: 'agents', agent: '', tab: 'overview' })
    assert.deepEqual(readAgentsRoute('#/agents?agent=laptop/relay&tab=quota'), { view: 'agents', agent: 'laptop/relay', tab: 'quota' })
    assert.equal(readAgentsRoute('#/agents?agent=laptop%2Frelay&tab=quota').agent, 'laptop/relay')
    assert.equal(readAgentsRoute('#/agents?agent=laptop/relay&tab=bogus').tab, 'overview')
  })

  test('agentsRouteHash：斜杠字面、tab 总写、无 agent 不写 tab、view 与无关参数保留', () => {
    assert.equal(agentsRouteHash('', { agent: 'laptop/relay', tab: 'quota' }), '#/agents?agent=laptop/relay&tab=quota')
    assert.equal(agentsRouteHash('', { agent: 'laptop/relay' }), '#/agents?agent=laptop/relay&tab=overview')
    assert.equal(agentsRouteHash('', {}), '#/agents')
    assert.equal(agentsRouteHash('#/agents?agent=laptop/relay&tab=quota', {}), '#/agents', '无 agent 时清掉 agent 与 tab')
    assert.equal(agentsRouteHash('', { view: 'models' }), '#/agents?view=models')
    assert.equal(
      agentsRouteHash('#/agents?view=models&foo=1', { view: 'models', agent: 'laptop/relay', tab: 'skills' }),
      '#/agents?view=models&foo=1&agent=laptop/relay&tab=skills',
    )
    assert.equal(agentsRouteHash('#/agents?q=x', { agent: 'a b/c d', tab: 'bogus' }), '#/agents?q=x&agent=a%20b/c%20d&tab=overview')
  })

  test('抽屉的标签：调用方没有额度和任务，读到模型目录才有模型；没有额度信息的宿主不列额度', () => {
    const all = ['overview', 'quota', 'models', 'tasks', 'skills', 'mcps', 'settings']
    assert.deepEqual(drawerTabs(), all)
    assert.deepEqual(
      drawerTabs({ hasQuota: false }),
      all.filter((tab) => tab !== 'quota'),
    )
    assert.deepEqual(drawerTabs({ caller: true }), ['overview', 'skills', 'mcps', 'settings'])
    assert.deepEqual(drawerTabs({ caller: true, callerModels: true }), ['overview', 'models', 'skills', 'mcps', 'settings'])
  })

  // ── agentInstalls ──

  test('agentInstalls：只算装过的目标，清单按名称和版本去重', () => {
    const dist = (targetAgentId, status = 'synced', targetNodeId = `${targetAgentId.split('/')[0]}-primary`) => ({
      targetAgentId,
      targetNodeId,
      path: '/x',
      version: '3.16.1',
      status,
      distributedAt: '2026-11-07T12:35:27Z',
    })
    const item = (name, version, distributions, extra = {}) => ({
      name,
      version,
      description: `${name} 说明`,
      origin: { nodeId: 'mac-primary' },
      distributions,
      ...extra,
    })
    const meshes = [
      {
        ok: true,
        nodeId: 'mac-primary',
        alias: 'mac',
        result: {
          items: [
            item('agent-mesh', '3.16.1', [dist('cloud/alpha'), dist('cloud/claude'), dist('laptop/relay'), dist('mac/codex', 'pending')]),
            item('old-skill', '1.0', [dist('cloud/alpha')]),
          ],
        },
      },
      // 代理节点转发同一共享库：同名同版本合并，distributions 不重复计数
      {
        ok: true,
        nodeId: 'cloud-primary',
        alias: 'cloud',
        result: {
          items: [
            item('agent-mesh', '3.16.1', [dist('cloud/alpha'), dist('cloud/claude')], { remote: true }),
            item('agent-mesh', '3.15.0', [dist('cloud/echo')]),
          ],
        },
      },
    ]
    const map = agentInstalls(libraryRows(meshes))
    // agent-mesh@3.16.1 去重后一行：alpha/claude/relay 各 1；pending 不算；3.15.0 是另一行
    assert.deepEqual(
      map
        .get('cloud/alpha')
        .map((s) => s.name)
        .sort(),
      ['agent-mesh', 'old-skill'],
    )
    assert.equal(map.get('cloud/alpha').filter((s) => s.name === 'agent-mesh').length, 1)
    assert.deepEqual(
      map.get('laptop/relay').map((s) => s.name),
      ['agent-mesh'],
    )
    assert.equal(map.get('cloud/echo')[0].version, '3.16.1', '显示装着的版本，不是清单里的版本')
    assert.equal(map.has('mac/codex'), false, 'pending 分发不计入')
  })

  // ── taskSource（任务来源）──
  // 入站 caller 无 agentId = 操作员经节点直接发起：from 标 operator、agent 为 null，
  // 页面只显示节点 +「operator」小字；正常 agent caller 维持 cleanCaller 口径。

  test('taskSource：caller 无 agentId → operator；有 agentId → agent@node', () => {
    assert.deepEqual(taskSource({ agentId: null, alias: 'cloud' }, 'laptop-primary'), { node: 'cloud', agent: null, operator: true })
    assert.deepEqual(taskSource({ agentId: 'claude', alias: 'cloud', nodeId: 'cloud-primary' }, 'laptop-primary'), { agent: 'claude', node: 'cloud' })
    // 助理没有 Agent 编号，靠服务端写入的来源标记区分
    for (const assurance of ['local-assistant', 'node-assistant']) {
      const from = taskSource({ agentId: null, alias: 'cloud', assurance }, 'laptop-primary')
      assert.deepEqual(from, { node: 'cloud', agent: null, assistant: true })
      assert.equal(sourceName(from), 'robot')
    }
    assert.equal(sourceName(taskSource({ agentId: null, alias: 'cloud', assurance: 'node-attested' })), 'mesh')
  })

  test('mergeConversations：operator 入站任务 from 带 operator 标记，agent caller 不带', () => {
    const received = [
      {
        ok: true,
        alias: 'laptop',
        nodeId: 'laptop-primary',
        result: {
          items: [
            {
              id: 't-op',
              agent: 'codex',
              state: 'TASK_STATE_COMPLETED',
              caller: { agentId: null, alias: 'cloud' },
              prompt: 'x',
              updated: '2026-11-07T01:00:00Z',
            },
            {
              id: 't-ag',
              agent: 'codex',
              state: 'TASK_STATE_COMPLETED',
              caller: { agentId: 'claude', alias: 'cloud', nodeId: 'cloud-primary' },
              prompt: 'y',
              updated: '2026-11-07T02:00:00Z',
            },
          ],
        },
      },
    ]
    const convs = mergeConversations([], received)
    const op = convs.find((c) => c.taskId === 't-op')
    assert.equal(op.from.operator, true)
    assert.equal(op.from.agent, null)
    assert.equal(op.from.node, 'cloud')
    const ag = convs.find((c) => c.taskId === 't-ag')
    assert.deepEqual(ag.from, { agent: 'claude', node: 'cloud' })
  })

  test('an older quota snapshot only shows windows whose reset is still in the future', () => {
    const windows = [win('5h', 1, +NOW), win('weekly', 11, +NOW + hour)]
    const row = rowOf('claude', subQuota(windows, { stale: true }))
    const old = quotaView(row, NOW)
    assert.equal(old.stale, true)
    assert.deepEqual(
      old.columns.map(({ window }) => window),
      ['weekly'],
    )
    assert.equal(old.bottleneck.percent, 11)
    assert.deepEqual(quotaView(row, +NOW + hour), { kind: 'expired' })
  })
}

// ===== web-agent-hosts =====
{
  // 形状照抄 info 段真实输出（本机 web 控制台 /api/query section=info）：
  // agents[].agentRef.agentId 为短 id；调用方只带身份字段，host 可缺。
  const infoMesh = (alias, agents, ok = true, callers = []) => ({
    ok,
    nodeId: `${alias}-primary`,
    alias,
    result: ok
      ? {
          agents: agents.map(([id, host]) => ({ agentId: `${alias}-primary/${id}`, agentRef: { agentId: id }, plugin: 't3', host })),
          callers: callers.map(([id, host]) => ({
            agentRef: { nodeId: `${alias}-primary`, agentId: id },
            plugin: 'caller',
            ...(host ? { host } : {}),
          })),
        }
      : undefined,
  })
  const index = indexAgentHosts(new Map(), [
    infoMesh('laptop', [
      ['codex', 'codex'],
      ['coder', 'coder'],
      ['relay', 'dsh'],
    ]),
    infoMesh('mac', [
      ['codex', 'codex'],
      ['main', 'dsh'],
    ]),
    infoMesh('cloud', [['main', 'codex']], true, [['claude', 'claude-code'], ['antigravity-session', 'antigravity'], ['bare']]),
  ])

  test('节点别名、nodeId、节点对象与 node/agent 引用都能查到宿主', () => {
    assert.equal(hostOf(index, 'laptop', 'relay'), 'dsh')
    assert.equal(hostOf(index, 'laptop-primary', 'relay'), 'dsh')
    assert.equal(hostOf(index, { alias: 'laptop', nodeId: 'laptop-primary' }, 'codex'), 'codex')
    assert.equal(hostOf(index, '', 'laptop-primary/relay'), 'dsh')
    assert.equal(hostOf(index, 'laptop', { agentId: 'relay' }), 'dsh')
  })

  test('按宿主而非 Agent 短 id：同名 Agent 在不同节点可以是不同宿主，没给节点且不一致时不猜', () => {
    assert.equal(hostOf(index, 'mac', 'main'), 'dsh')
    assert.equal(hostOf(index, 'cloud-primary', 'main'), 'codex')
    assert.equal(hostOf(index, '', 'main'), null)
    assert.equal(hostOf(index, '', 'relay'), 'dsh')
    assert.equal(hostOf(index, '', 'codex'), 'codex')
    assert.equal(iconOf(index, 'cloud', 'claude'), 'claude-color.svg')
    assert.equal(iconOf(index, 'cloud', 'main'), 'codex-color.svg')
  })

  test('已经退出的 Agent 按名字认图标：历史记录、带后缀的名字、整个节点都没有数据时一样', () => {
    for (const [idx, node, agent, file] of [
      [index, 'laptop', 'claude', 'claude-color.svg'],
      [index, 'ghost', 'codex', 'codex-color.svg'],
      [new Map(), 'laptop', 'codex', 'codex-color.svg'],
      [index, 'laptop', 'devin', 'devin-color.svg'],
      [index, 'laptop', 'pi', 'pi.svg'],
      [index, 'laptop', 'dsh-acp', 'deepseek-color.svg'],
      [index, '', 'laptop-primary/dsh-acp', 'deepseek-color.svg'],
      [index, 'laptop', { agentId: 'agy' }, 'antigravity-color.svg'],
      [index, 'cloud', 'mcp', 'mcp.svg'],
    ]) {
      assert.equal(iconOf(idx, node, agent), file, `${node}/${agent}`)
    }
    // 现有 Agent 以宿主为准，名字像别的宿主也不改认。
    const named = indexAgentHosts(new Map(), [
      infoMesh('x', [
        ['pi', 'devin'],
        ['codex-relay', 'some-other-host'],
      ]),
    ])
    assert.equal(iconOf(named, 'x', 'pi'), 'devin-color.svg')
    assert.equal(iconOf(named, 'x', 'codex-relay'), null)
  })

  test('找不到：未知 Agent、未知节点、空索引、节点副本、管理员、没有宿主的调用方一律返回 null', () => {
    for (const [idx, node, agent] of [
      [index, 'laptop', 'nope'],
      [index, 'ghost', 'constructor'],
      [index, 'laptop', '节点副本'],
      [index, 'laptop', '*'],
      [index, 'laptop', 'mesh'],
      [index, 'laptop', ''],
      [index, '', 'local'],
      [index, 'cloud', 'bare'],
    ]) {
      assert.equal(hostOf(idx, node, agent), null, `${node}/${agent}`)
      assert.equal(iconOf(idx, node, agent), null, `${node}/${agent}`)
    }
  })

  test('已知宿主都有图标文件；不认识的宿主没有图标', () => {
    for (const host of ['claude-code', 'antigravity', 'codex', 'dsh', 'devin', 'pi', 'mcp', 'DSH']) {
      assert.ok(existsSync(new URL(`../apps/web/src/icons/${agentIcon(host)}`, import.meta.url)), host)
    }
    const other = indexAgentHosts(new Map(), [infoMesh('x', [['custom', 'some-other-host']])])
    assert.equal(hostOf(other, 'x', 'custom'), 'some-other-host')
    assert.equal(iconOf(other, 'x', 'custom'), null)
  })

  test('增量并入：失败节点保留旧条目，成功节点整体替换，旧索引不被修改', () => {
    const next = indexAgentHosts(index, [infoMesh('laptop', [], false), infoMesh('mac', [['codex', 'codex']])])
    assert.equal(hostOf(next, 'laptop', 'relay'), 'dsh')
    assert.equal(hostOf(next, 'mac', 'main'), null)
    assert.equal(iconOf(next, 'cloud', 'claude'), 'claude-color.svg')
    assert.equal(hostOf(index, 'mac', 'main'), 'dsh')
  })

  test('Codex 使用纯品牌图案', () => {
    const icon = (name) => readFileSync(new URL(`../apps/web/src/icons/${name}-color.svg`, import.meta.url), 'utf8')
    assert.match(icon('codex'), /viewBox="1.5 1.5 21 21"/)
    assert.doesNotMatch(icon('codex'), /<path [^>]*fill="#fff"/)
  })

  test('经 MCP 接入的调用方按接入方式取图标，与名称无关；其他宿主保留自身图标', () => {
    const mesh = infoMesh('cloud', [], true, [['external'], ['mcp', 'codex']])
    mesh.result.callers[0].connector = 'agent-mesh-mcp'
    const idx = indexAgentHosts(new Map(), [mesh])
    assert.equal(iconOf(idx, 'cloud', 'external'), 'mcp.svg')
    assert.equal(iconOf(idx, '', 'cloud/external'), 'mcp.svg')
    assert.equal(iconOf(idx, 'cloud', 'mcp'), 'codex-color.svg')
  })
}

// ===== web-node-tags =====
{
  const synced = (targetAgentId) => ({ targetAgentId, status: 'synced' })
  const distributions = [
    { targetAgentId: 'mac/codex', status: 'synced' },
    { targetAgentId: 'mac/claude', status: 'drifted' },
    { targetAgentId: 'mac/*', status: 'synced' },
    { targetAgentId: 'cloud/coder', status: 'synced' },
    { targetAgentId: 'laptop/*', status: 'synced' },
    { targetAgentId: 'skipped/codex', status: 'skipped-unmanaged' },
  ]
  const names = ({ groups }) => groups.map(({ node, agents }) => [node, agents.map((owner) => owner.agent)])
  const row = { name: 'partial', distributions }
  const everywhere = { name: 'everywhere', distributions: ['mac/codex', 'mac/claude', 'cloud/coder', 'cloud/dsh'].map(synced) }

  test('列表里的安装图标按实际安装给：整台都装了显示节点，否则逐个显示装了的 Agent', () => {
    const hosts = installHosts([row, everywhere])
    assert.deepEqual(names(installationTags(everywhere, hosts)), [
      ['mac', []],
      ['cloud', []],
    ])
    assert.deepEqual(names(installationTags(row, hosts)), [
      ['mac', []],
      ['cloud', ['coder']],
    ])
  })

  test('范围标签不影响安装图标；只有节点副本的节点不出现', () => {
    const hosts = installHosts([row, everywhere])
    const wildcard = { ...row, 'agentMesh-meshId': ['*'], 'agentMesh-agentId': ['*'] }
    assert.deepEqual(installationTags(wildcard, hosts), installationTags(row, hosts))
    assert.deepEqual(installationTags({ ...row, builtin: true }, hosts), installationTags(row, hosts))
    assert.deepEqual(installationTags({ ...wildcard, distributions: [] }, hosts), { groups: [], failed: 0 })
  })

  test('没装上的 Agent 不算已装，另给个数', () => {
    const failing = { name: 'failing', distributions: [synced('cloud/coder'), { targetAgentId: 'cloud/dsh', status: 'failed', error: 'x' }] }
    const tags = installationTags(failing, installHosts([failing]))
    assert.deepEqual(names(tags), [['cloud', ['coder']]])
    assert.equal(tags.failed, 1)
  })

  test('node device registration supports bare IDs and aliases alongside mixed-version info', () => {
    const current = { ok: true, nodeId: 'mac-primary', alias: 'mac', result: { device: 'desktop' } }
    registerNodeAliases([current, { ok: true, nodeId: 'old-primary', alias: 'old', result: { version: '4.16.0' } }], 'info')
    for (const ref of [current, { nodeId: 'mac-primary' }, 'mac-primary', 'mac']) {
      assert.equal(nodeDevice(ref), 'desktop')
    }
    assert.equal(nodeDevice('old-primary'), undefined)
    assert.equal(nodeDevice({ device: 'unknown' }), undefined)
    assert.equal(nodeDevice({ device: 'laptop' }), 'laptop')
    registerNodeAliases([{ ...current, result: {} }], 'skills')
    assert.equal(nodeDevice('mac-primary'), 'desktop')
    registerNodeAliases([{ ...current, result: { version: '4.16.0' } }], 'info')
    assert.equal(nodeDevice('mac-primary'), undefined)
  })
}

// ===== web-nav-counts =====
{
  // 真实形状（精简）：委派 {delegationRef,taskId,target,source,disposition,updatedAt}；入站 {id,agent,state,updated,caller}
  test('任务徽标：两侧合成会话后按今天计数，同一任务只算一次，未到达目标的委派失败也计入', () => {
    const now = new Date(2026, 10, 6, 12)
    const today = new Date(2026, 10, 6, 1).toISOString()
    const yesterday = new Date(2026, 10, 5, 23).toISOString() // 昨天深夜
    const delegated = [
      {
        ok: true,
        nodeId: 'cloud-primary',
        alias: 'cloud',
        result: {
          items: [
            {
              delegationRef: 'delegation:1',
              taskId: 'same',
              target: { nodeId: 'mac-primary', agentId: 'codex' },
              source: { nodeId: 'cloud-primary', agentId: 'dsh' },
              taskState: 'TASK_STATE_FAILED',
              disposition: 'failed',
              updatedAt: today,
            },
            // 目标拒收：没有 taskId，目标节点没有入站记录
            {
              delegationRef: 'delegation:2',
              taskId: null,
              target: { nodeId: 'mac-primary', agentId: 'coder' },
              source: { nodeId: 'cloud-primary', agentId: 'dsh' },
              disposition: 'failed',
              error: 'This runtime model does not accept provider',
              updatedAt: today,
            },
            { delegationRef: 'delegation:3', taskId: 'old', target: { nodeId: 'mac-primary', agentId: 'codex' }, disposition: 'failed', updatedAt: yesterday },
          ],
        },
      },
    ]
    const received = [
      {
        ok: true,
        nodeId: 'mac-primary',
        alias: 'mac',
        local: true,
        result: {
          items: [
            { id: 'same', agent: 'codex', state: 'TASK_STATE_FAILED', updated: today },
            { id: 'done', agent: 'codex', state: 'TASK_STATE_COMPLETED', updated: today },
          ],
        },
      },
    ]
    assert.deepEqual(taskBadge(delegated, received, now), { total: 3, running: 0 })
    assert.deepEqual(taskBadge([], [{ ...received[0], result: { items: [received[0].result.items[1]] } }], now), { total: 1, running: 0 })
    assert.deepEqual(taskBadge(null, null, now), { total: 0, running: 0 })
  })

  const paginationNow = new Date(2026, 10, 6, 12)
  const withinDay = new Date(2026, 10, 5, 12, 0, 0, 1).toISOString() // 前一天中午之后：仍在近 24 小时内
  const beyondDay = new Date(2026, 10, 5, 11, 59, 59, 999).toISOString()

  test('续页：最旧一条仍在近 24 小时内就续读（跨零点）', () => {
    assert.equal(shouldContinue({ items: [{ updated: paginationNow.toISOString() }, { updated: withinDay }] }, paginationNow), true)
    assert.equal(shouldContinue({ items: [{ updatedAt: withinDay }] }, paginationNow), true)
  })

  test('续页：最旧一条昨天深夜即停', () => {
    assert.equal(shouldContinue({ items: [{ updated: withinDay }, { updated: beyondDay }] }, paginationNow), false)
    assert.equal(shouldContinue({ items: [{ updatedAt: beyondDay }] }, paginationNow), false)
  })

  test('续页：空页即停', () => {
    assert.equal(shouldContinue({ items: [] }, paginationNow), false)
  })

  test('续页：truncated 不越过 24 小时门槛', () => {
    assert.equal(shouldContinue({ items: [{ updatedAt: beyondDay }], truncated: true }, paginationNow), false)
  })

  test('运行中计数独立于自然日，跨午夜仍保留', () => {
    const now = new Date(2026, 10, 6, 1)
    const items = ['WORKING', 'SUBMITTED', 'PENDING'].map((id) => ({ id, state: 'TASK_STATE_' + id, updated: new Date(2026, 10, 5, 23).toISOString() }))
    assert.deepEqual(taskBadge([], [{ ok: true, nodeId: 'cloud', result: { items } }], now), { total: 0, running: 3 })
  })
}

test('已成功筛选与交办摘要', async () => {
  const { filterToParams } = await import('../apps/web/src/model/conversation-model.js')
  const { readTaskFilter } = await import('../apps/web/src/features/tasks/task-filter.js')
  const { dispatchSummary } = await import('../apps/web/src/model/dispatch-model.js')
  assert.equal(filterToParams(readTaskFilter('#/tasks?filter=completed')).bucket, 'completed')
  assert.equal(readTaskFilter('#/tasks?filter=me').chip, 'all')
  assert.equal(dispatchSummary('规则\n[助手交办]\n实际任务'), '实际任务')
  assert.equal(dispatchSummary('普通任务'), '普通任务')
})

test('页面结构：任务与助理共用消息组件，列表页不放搜索框和下拉框', () => {
  const session = webSource('features/tasks/TaskSession.jsx')
  assert.doesNotMatch(session, /<Avatar\b/)
  assert.match(session, /session\/Message\.jsx/)
  for (const page of ['tasks/Tasks', 'agents/Agents', 'library/Skills', 'library/Mcps', 'records/Dispatch', 'records/Exec', 'records/Changes']) {
    const src = webSource(`features/${page}.jsx`)
    assert.doesNotMatch(src, /type="search"/, page)
    assert.doesNotMatch(src, /<Select\b/, page)
  }
})

test('Agent 任务的滚动时间窗及历史续页不在共享请求缓存中留下条目', async (t) => {
  const calls = []
  t.mock.method(globalThis, 'fetch', async (_url, { body }) => {
    const { section, mesh, ...params } = JSON.parse(body)
    calls.push(requestKey(section, params, mesh))
    const item = { id: `task-${params.offset}`, updated: '2026-12-20T08:00:00Z' }
    const result = { items: [item], ...(params.offset === 0 ? { nextOffset: 1 } : {}) }
    return Response.json({ meshes: [{ ok: true, nodeId: mesh, result }] })
  })

  for (let i = 0; i < 8; i++) {
    const cutoff = Date.UTC(2026, 11, 20) + i * 30_000
    const [recent, older] = await Promise.all([
      receivedTaskRange('qa-laptop', 'codex', { since: cutoff }, Infinity),
      receivedTaskRange('qa-laptop', 'codex', { before: cutoff }, 20),
    ])
    assert.equal(recent.rows.length, 2)
    assert.equal(older.rows.length, 2)
  }
  assert.equal(new Set(calls).size, 32)
  assert.equal(calls.filter((key) => requestCache.status(key) !== undefined).length, 0)
})

test('Agent 任务保留离线副本及同步时间，空离线副本使用共享提示', async (t) => {
  const at = '2026-12-20T06:00:00Z'
  const sync = { online: false, at }
  const mesh = { ok: true, nodeId: 'qa-laptop', alias: 'laptop' }
  t.mock.method(globalThis, 'fetch', async (_url, { body }) => {
    const { before, offset } = JSON.parse(body)
    if (offset === 0 && before !== undefined) {
      const item = { id: 'cached-task', updated: '2026-12-19T00:00:00Z' }
      return Response.json({ meshes: [{ ...mesh, sync, result: { items: [item], nextOffset: 1 } }] })
    }
    return Response.json({ meshes: [{ ...mesh, sync: offset === 0 ? sync : { online: true }, result: { items: [] } }] })
  })
  const cutoff = Date.UTC(2026, 11, 20)
  const recent = await receivedTaskRange(mesh.nodeId, 'codex', { since: cutoff }, Infinity)
  const older = await receivedTaskRange(mesh.nodeId, 'codex', { before: cutoff }, 20)
  assert.deepEqual(recent.rows, [])
  assert.equal(older.rows.length, 1)
  assert.deepEqual(recent.source.sync, sync)
  assert.deepEqual(older.source.sync, sync)
  assert.deepEqual(
    offlineBoxes([recent.source, older.source]).map((box) => box.text),
    [`laptop（qa-laptop） 离线 · 数据截至 ${fmtTime(at)}`],
  )

  const ui = webSource('features/agents/AgentTasks.jsx')
  assert.ok(ui.includes('<MeshError meshes={[recent?.source, older?.source].filter(Boolean)} />'))
  assert.ok(ui.includes("emptyText={recent.source.sync?.online === false ? undefined : '近 24 小时没有任务'}"))
  assert.ok(ui.includes("emptyText={older.source.sync?.online === false ? undefined : '没有更早的任务'}"))
})
