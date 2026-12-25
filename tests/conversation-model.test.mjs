// conversation-model.test.mjs: 会话列表纯函数模型契约测试（合成数据）
// 覆盖：有新字段时合并、缺新字段时不合并、子委派 parent 指针、
// 分组与 needsMe、筛选与搜索、标题回退。
import assert from 'node:assert/strict'
import test from 'node:test'
import { readTaskFilter, taskFilterQuery } from '../apps/web/src/features/tasks/task-filter.js'
import {
  applyWatermark,
  computeWatermark,
  createRefreshGate,
  deriveListState,
  extendSource,
  filterToParams,
  findConversationByKey,
  formatTitle,
  getItemId,
  groupConversations,
  mergeAppendItems,
  mergeConversations,
  narrowConversations,
  plainTitleLine,
  resolveSessionTarget,
  taskFilterKey,
  taskSources,
} from '../apps/web/src/model/conversation-model.js'
import { approvalView, assembleProcess, buildConversation, processFoldHint, replyText } from '../apps/web/src/model/transcript-model.js'
import { compareSemver, isBehind } from '../apps/web/src/model/version-skew.js'

test('1. 有新字段时出站委派与入站任务合并为一条会话', () => {
  const delegatedByMesh = [
    {
      mesh: 'laptop-primary',
      items: [
        {
          delegationRef: 'delegation:del-alpha-123',
          taskId: 'task-inbound-999',
          target: { nodeId: 'cloud-primary', agentId: 'alpha' },
          source: { nodeId: 'laptop-primary', agentId: 'claude', alias: 'laptop' },
          prompt: '复审 alpha 假失败修复\n第二行背景细节',
          disposition: 'completed',
          updatedAt: '2026-11-03T05:00:00.000Z',
          model: 'gemini-4-argon',
        },
      ],
    },
  ]

  const receivedByMesh = [
    {
      mesh: 'cloud-primary',
      items: [
        {
          id: 'task-inbound-999',
          agent: 'alpha',
          caller: { nodeId: 'laptop-primary', agentId: 'claude', alias: 'laptop' },
          prompt: '复审 alpha 假失败修复\n第二行背景细节',
          state: 'TASK_STATE_COMPLETED',
          message: 'Completed',
          updated: '2026-11-03T05:02:00.000Z',
          model: 'gemini-4-argon',
        },
      ],
    },
  ]

  const convs = mergeConversations(delegatedByMesh, receivedByMesh)
  assert.equal(convs.length, 1)
  const c = convs[0]

  assert.equal(c.key, 'delegation:del-alpha-123')
  assert.equal(c.title, '复审 alpha 假失败修复')
  assert.deepEqual(c.from, { agent: 'claude', node: 'laptop' })
  assert.deepEqual(c.to, { agent: 'alpha', node: 'cloud' })
  assert.equal(c.state, 'completed')
  assert.equal(c.needsMe, false)
  assert.deepEqual(c.delegated, { mesh: 'laptop-primary', ref: 'delegation:del-alpha-123' })
  assert.deepEqual(c.received, { mesh: 'cloud-primary', id: 'task-inbound-999' })
  assert.equal(c.taskId, 'task-inbound-999')
  assert.equal(c.model, 'gemini-4-argon')
  assert.equal(c.updated, '2026-11-03T05:02:00.000Z')
})

test('2. 缺新字段时不合并（旧守护降级：各自成条、隐藏 local:<hex>、通用状态不作标题）', () => {
  const legacyHex = 'local:040c0b1e770688f5b0b7f144df23b0f587ca9faad441e53116e18590bf78cbb2'
  const delegatedByMesh = [
    {
      mesh: 'laptop-primary',
      items: [
        {
          delegationRef: 'delegation:del-legacy-001',
          // 无 taskId、无 prompt
          target: { nodeId: 'cloud-primary', agentId: 'echo' },
          source: legacyHex,
          disposition: 'completed',
          updatedAt: '2026-11-01T10:00:00.000Z',
        },
      ],
    },
  ]

  const receivedByMesh = [
    {
      mesh: 'cloud-primary',
      items: [
        {
          id: 'task-legacy-002',
          agent: 'echo',
          // 无 caller、无 prompt
          owner: legacyHex,
          state: 'TASK_STATE_COMPLETED',
          message: 'Completed',
          updated: '2026-11-01T10:05:00.000Z',
        },
      ],
    },
  ]

  const convs = mergeConversations(delegatedByMesh, receivedByMesh)
  // 不合并：各自成条
  assert.equal(convs.length, 2)

  const delConv = convs.find((c) => c.delegated && !c.received)
  const recConv = convs.find((c) => c.received && !c.delegated)

  assert.ok(delConv)
  assert.ok(recConv)

  // 出站会话校验
  assert.equal(delConv.key, 'delegation:del-legacy-001')
  assert.equal(delConv.from.agent, 'local')
  assert.ok(!delConv.from.agent.includes('040c0b1e'))
  assert.equal(delConv.title, 'echo 的任务')
  assert.equal(delConv.to.agent, 'echo')

  // 入站会话校验（message 为通用 Completed，绝不能当标题）
  assert.equal(recConv.key, 'task-legacy-002')
  assert.equal(recConv.from.agent, 'local')
  assert.ok(!recConv.from.agent.includes('040c0b1e'))
  assert.equal(recConv.title, 'echo 的任务')
  assert.ok(!recConv.title.toLowerCase().includes('completed'))
})

test('3. 子委派 parentTaskId 建立 parent 指针且独立成条', () => {
  const delegatedByMesh = [
    {
      mesh: 'cloud-primary',
      items: [
        // 父任务对应出站委派
        {
          delegationRef: 'delegation:parent-del',
          taskId: 'task-parent-100',
          target: { nodeId: 'cloud-primary', agentId: 'alpha' },
          source: { agentId: 'claude', alias: 'cloud' },
          prompt: '父任务：执行全局巡检',
          disposition: 'working',
          updatedAt: '2026-11-03T01:00:00.000Z',
        },
        // 子委派：parentTaskId 指向父任务
        {
          delegationRef: 'delegation:child-del',
          taskId: 'task-child-200',
          parentTaskId: 'task-parent-100',
          target: { nodeId: 'laptop-primary', agentId: 'dsh' },
          source: { agentId: 'alpha', alias: 'cloud' },
          prompt: '子任务：在 laptop 上跑测试用例',
          disposition: 'completed',
          updatedAt: '2026-11-03T01:10:00.000Z',
        },
      ],
    },
  ]

  const receivedByMesh = [
    {
      mesh: 'cloud-primary',
      items: [
        {
          id: 'task-parent-100',
          agent: 'alpha',
          caller: { agentId: 'claude', alias: 'cloud' },
          prompt: '父任务：执行全局巡检',
          state: 'TASK_STATE_WORKING',
          updated: '2026-11-03T01:00:00.000Z',
        },
      ],
    },
    {
      mesh: 'laptop-primary',
      items: [
        {
          id: 'task-child-200',
          agent: 'dsh',
          caller: { agentId: 'alpha', alias: 'cloud' },
          prompt: '子任务：在 laptop 上跑测试用例',
          state: 'TASK_STATE_COMPLETED',
          updated: '2026-11-03T01:10:00.000Z',
        },
      ],
    },
  ]

  const convs = mergeConversations(delegatedByMesh, receivedByMesh)
  assert.equal(convs.length, 2)

  const parentConv = convs.find((c) => c.key === 'delegation:parent-del')
  const childConv = convs.find((c) => c.key === 'delegation:child-del')

  assert.ok(parentConv)
  assert.ok(childConv)

  assert.equal(parentConv.parentTaskId, null)
  assert.equal(parentConv.parent, null)

  assert.equal(childConv.parentTaskId, 'task-parent-100')
  // 指向父会话的 key
  assert.equal(childConv.parent, 'delegation:parent-del')
})

test('4. 分组与 needsMe：需要你处理（置顶）/ 今天 / 更早', () => {
  const fixedNow = new Date('2026-11-03T12:00:00.000Z').getTime()

  const convs = [
    {
      key: 'c-early',
      title: '昨天已完成的任务',
      state: 'completed',
      needsMe: false,
      updated: '2026-11-01T10:00:00.000Z',
    },
    {
      key: 'c-needs-ask',
      title: '需要回复提问',
      state: 'input-required',
      needsMe: true,
      updated: '2026-11-03T11:00:00.000Z',
    },
    {
      key: 'c-today-done',
      title: '今天已完成的任务',
      state: 'completed',
      needsMe: false,
      updated: '2026-11-03T09:00:00.000Z',
    },
    {
      key: 'c-needs-auth',
      title: '需要审批高危操作',
      state: 'auth-required',
      needsMe: true,
      updated: '2026-11-02T10:00:00.000Z',
    },
  ]

  // 排序验证：needsMe 始终置顶
  const sorted = [...convs].sort((a, b) => {
    if (a.needsMe !== b.needsMe) return a.needsMe ? -1 : 1
    return Date.parse(b.updated) - Date.parse(a.updated)
  })
  assert.equal(sorted[0].key, 'c-needs-ask')
  assert.equal(sorted[1].key, 'c-needs-auth')

  // 分组验证
  const groups = groupConversations(sorted, { now: fixedNow })
  assert.equal(groups.length, 3)
  assert.equal(groups[0].label, '需要你处理')
  assert.deepEqual(
    groups[0].items.map((c) => c.key),
    ['c-needs-ask', 'c-needs-auth'],
  )

  assert.equal(groups[1].label, '今天')
  assert.deepEqual(
    groups[1].items.map((c) => c.key),
    ['c-today-done'],
  )

  assert.equal(groups[2].label, '更早')
  assert.deepEqual(
    groups[2].items.map((c) => c.key),
    ['c-early'],
  )
})

test('6. 标题回退策略全覆盖', () => {
  // Case A: prompt 首行，首行超 60 截取
  const longPrompt = '这是一段超过六十个字符的长标题文字测试用例用于验证标题截断逻辑是否正确保持在六十字符以内并且不会因为字符串溢出而影响界面布局'
  assert.equal(formatTitle({ prompt: longPrompt, toAgent: 'alpha' }).length, 60)

  // Case B: 多行 prompt，取首行
  assert.equal(formatTitle({ prompt: '第一行标题\n第二行内容\n第三行内容', toAgent: 'alpha' }), '第一行标题')

  // Case C: A2A {parts:[{text}]} 结构提取首行
  assert.equal(formatTitle({ prompt: { parts: [{ text: '首行来自 parts\n副文本' }] }, toAgent: 'alpha' }), '首行来自 parts')

  // Case D: 无 prompt，入站 message 为有意义短语
  assert.equal(formatTitle({ message: '正在同步远程代码库仓库索引', toAgent: 'dsh' }), '正在同步远程代码库仓库索引')

  // Case E: 无 prompt，入站 message 为通用状态短语（Completed / Runtime failed 等）→ 回退 "<执行方> 的任务"
  assert.equal(formatTitle({ message: 'Completed', toAgent: 'dsh' }), 'dsh 的任务')
  assert.equal(formatTitle({ message: 'Runtime failed', toAgent: 'codex' }), 'codex 的任务')
  assert.equal(formatTitle({ message: 'Runtime process has disappeared', toAgent: 'echo' }), 'echo 的任务')
  assert.equal(formatTitle({ message: 'The request was cancelled by the client.', toAgent: 'alpha' }), 'alpha 的任务')

  // Case F: 缺失执行方回退
  assert.equal(formatTitle({ message: 'Completed', toAgent: '' }), '执行方 的任务')
})

test('7. 缺 delegationRef 与 taskId 时生成确定性 key（H1 修复）', () => {
  const delegatedByMesh = [
    {
      mesh: 'laptop-primary',
      items: [
        {
          conversationId: 'conv-test-fixed-001',
          createdAt: '2026-11-03T02:00:00.000Z',
          target: { nodeId: 'cloud-primary', agentId: 'alpha' },
          source: { agentId: 'claude', alias: 'laptop' },
          prompt: '任务测试',
          disposition: 'working',
        },
      ],
    },
  ]

  const convs1 = mergeConversations(delegatedByMesh, [])
  const convs2 = mergeConversations(delegatedByMesh, [])
  assert.equal(convs1.length, 1)
  assert.equal(convs2.length, 1)
  assert.equal(convs1[0].key, 'd:laptop-primary:conv-test-fixed-001:2026-11-03T02:00:00.000Z')
  assert.equal(convs1[0].key, convs2[0].key)
})

test('8. plainTitleLine：行级跳过、行首剥离、行内格式化与 snake_case 保护（SPEC §5.1）', () => {
  // 1. 整行跳过：代码围栏
  assert.equal(plainTitleLine('```'), '')
  assert.equal(plainTitleLine('```javascript'), '')
  assert.equal(plainTitleLine('~~~'), '')
  assert.equal(plainTitleLine('~~~python'), '')

  // 2. 整行跳过：分隔线
  assert.equal(plainTitleLine('---'), '')
  assert.equal(plainTitleLine('***'), '')
  assert.equal(plainTitleLine('___'), '')
  assert.equal(plainTitleLine('- - -'), '')

  // 3. 整行跳过：纯表格分隔行
  assert.equal(plainTitleLine('|---|'), '')
  assert.equal(plainTitleLine('|---|---|'), '')
  assert.equal(plainTitleLine('| :--- | :---: | ---: |'), '')
  assert.equal(plainTitleLine('--- | ---'), '')

  // 4. 表格内容行转换
  assert.equal(plainTitleLine('| 模块 | 状态 | 耗时 |'), '模块 状态 耗时')

  // 5. 行首标记剥离（标题、引用、列表标记、任务框及复合嵌套）
  assert.equal(plainTitleLine('# 一级标题'), '一级标题')
  assert.equal(plainTitleLine('### 三级标题'), '三级标题')
  assert.equal(plainTitleLine('> 引用文本'), '引用文本')
  assert.equal(plainTitleLine('> > 多层嵌套引用'), '多层嵌套引用')
  assert.equal(plainTitleLine('- 无序列表项'), '无序列表项')
  assert.equal(plainTitleLine('* 星号列表项'), '星号列表项')
  assert.equal(plainTitleLine('+ 加号列表项'), '加号列表项')
  assert.equal(plainTitleLine('1. 有序数字列表'), '有序数字列表')
  assert.equal(plainTitleLine('2) 有序括号列表'), '有序括号列表')
  assert.equal(plainTitleLine('[ ] 待办事项'), '待办事项')
  assert.equal(plainTitleLine('[x] 已办事项'), '已办事项')
  assert.equal(plainTitleLine('> - [x] ## 复合前缀内容'), '复合前缀内容')

  // 6. 行内标记剥离
  assert.equal(plainTitleLine('**粗体文本**'), '粗体文本')
  assert.equal(plainTitleLine('__双下划线粗体__'), '双下划线粗体')
  assert.equal(plainTitleLine('*斜体文本*'), '斜体文本')
  assert.equal(plainTitleLine('_下划线斜体_'), '下划线斜体')
  assert.equal(plainTitleLine('~~删除线文本~~'), '删除线文本')
  assert.equal(plainTitleLine('`行内代码`'), '行内代码')
  assert.equal(plainTitleLine('![图标](https://example.com/icon.png)'), '图标')
  assert.equal(plainTitleLine('[超链接文本](https://example.com)'), '超链接文本')
  assert.equal(plainTitleLine('<span>HTML 标签</span>'), 'HTML 标签')

  // 7. snake_case 严格不误伤：变量名中的单个下划线不被当作斜体
  assert.equal(plainTitleLine('fix snake_case_identifier and get_user_by_id'), 'fix snake_case_identifier and get_user_by_id')
  assert.equal(plainTitleLine('run task_wait and task_send'), 'run task_wait and task_send')

  // 8. 全部清理后截断 60 字符
  const longCleanLine = '这是一个超长标题其清理前缀与格式后总长度超过六十个中文字符用来验证六十字符截断逻辑是否在格式清理后生效并且准确截取保证显示不超宽'
  assert.equal(plainTitleLine(`## **${longCleanLine}**`).length, 60)
})

test('9. formatTitle：跳过无效行取首个有意义行，清理 Markdown 并保留 snake_case（SPEC §5.1）', () => {
  // 综合 Markdown 标题
  const mixed = '## **修复** `foo` [链接](x)'
  assert.equal(formatTitle({ prompt: mixed, toAgent: 'alpha' }), '修复 foo 链接')

  // 首行是代码围栏/分隔线/空行，跳过取第一行有意义内容
  const fencedPrompt = '```bash\n# 实际说明行\nnpm run test\n```'
  assert.equal(formatTitle({ prompt: fencedPrompt, toAgent: 'alpha' }), '实际说明行')

  const dividerPrompt = '---\n|---|---|\n> **有效标题**\n正文描述'
  assert.equal(formatTitle({ prompt: dividerPrompt, toAgent: 'alpha' }), '有效标题')

  // prompt 中包含 snake_case 变量名不被误伤
  const snakePrompt = '审查 parse_cli_delegate 与 format_output 实现细节'
  assert.equal(formatTitle({ prompt: snakePrompt, toAgent: 'alpha' }), '审查 parse_cli_delegate 与 format_output 实现细节')
})

test('10. 版本落后：读到的节点里有更新的就算，本机也一样', () => {
  assert.equal(compareSemver('3.7.0', '3.8.0'), -1)
  assert.equal(compareSemver('3.8.0', '3.7.0'), 1)
  assert.equal(compareSemver('3.8.0', '3.8.0'), 0)
  assert.equal(compareSemver('v3.8.1-beta.1', '3.8.0'), 1)
  assert.equal(compareSemver('3.10.0', '3.9.0'), 1)

  const at = (nodeId, version, extra = {}) => ({ ok: true, nodeId, result: { version }, ...extra })
  const behind = (meshes) => meshes.filter((m) => isBehind(m, meshes)).map((m) => m.nodeId)
  assert.deepEqual(behind([at('laptop', '3.8.0', { local: true }), at('cloud', '3.7.0'), at('mac', '3.7.0')]), ['cloud', 'mac'])
  assert.deepEqual(behind([at('laptop', '3.7.0', { local: true }), at('cloud', '3.8.0')]), ['laptop'], '本机落后时标的是本机')
  assert.deepEqual(behind([at('laptop', '3.8.0'), at('cloud', '3.8.0')]), [])
  // 没读到的节点不参与，也不标
  assert.deepEqual(behind([at('laptop', '3.8.0'), { ok: false, nodeId: 'dead', error: '连接拒绝' }, at('cloud', undefined)]), [])
  assert.equal(isBehind(undefined, [at('laptop', '3.8.0')]), false)
  assert.equal(isBehind(at('laptop', '3.8.0'), null), false)
})

test('11. processFoldHint：没有步骤的一轮写什么', () => {
  const none = { steps: [] }
  // 还在读，或还在执行：不写
  assert.equal(processFoldHint({ turn: null }), null)
  assert.equal(processFoldHint({ turn: none, eventCount: 5, answered: true }), null)
  assert.equal(processFoldHint({ loaded: true, running: true, eventCount: 0, turn: none }), null)
  assert.equal(processFoldHint({ loaded: true, running: true, eventCount: 5, turn: none }), null)
  // 一条事件都没有，或读取失败：宿主没有上报
  for (const read of [{ loaded: true }, { failed: true }])
    for (const answered of [true, false]) assert.deepEqual(processFoldHint({ ...read, answered, turn: null }), { text: '该宿主未上报执行过程', warn: false })
  // 有答复才写直接作答；取消、失败的一轮没有答复，不写
  assert.deepEqual(processFoldHint({ loaded: true, eventCount: 5, answered: true, turn: none }), { text: '本轮未调用工具，直接作答', warn: false })
  assert.equal(processFoldHint({ loaded: true, eventCount: 5, turn: none }), null)
  // 有步骤：由过程区展示
  assert.equal(processFoldHint({ loaded: true, eventCount: 5, answered: true, turn: { steps: [{ kind: 'command', cmd: 'git status' }] } }), null)
  // 记录不完整：先说明这一点
  assert.deepEqual(processFoldHint({ truncated: true, eventCount: 120, turn: none }), { text: '转录不完整', warn: true })
  assert.deepEqual(processFoldHint({ truncated: true, eventCount: 0, turn: null }), { text: '转录读取不完整', warn: true })
})

// ── 前端分页、全量筛选与加载 ──

test('12. filterToParams：筛选状态映射为 observeTasks 参数（分类 / 近 24 小时），忽略旧 q/node/agent', () => {
  const fixedNow = new Date('2026-11-08T12:34:56.000Z').getTime()
  const expectedSince = fixedNow - 24 * 3600 * 1000

  // 空筛选
  assert.deepEqual(filterToParams({}, fixedNow), {})
  assert.deepEqual(filterToParams({ chip: 'all', day: '' }, fixedNow), {})

  // chips 映射为 bucket
  assert.deepEqual(filterToParams({ chip: 'me' }, fixedNow), { bucket: 'needsMe' })
  assert.deepEqual(filterToParams({ chip: 'working' }, fixedNow), { bucket: 'working' })
  assert.deepEqual(filterToParams({ chip: 'completed' }, fixedNow), { bucket: 'completed' })
  assert.deepEqual(filterToParams({ chip: 'failed' }, fixedNow), { bucket: 'failed' })

  // 近 24 小时 -> since 为 now 前推 24 小时
  assert.deepEqual(filterToParams({ day: '24h' }, fixedNow), {
    since: expectedSince,
  })

  // 组合筛选；不认识的字段忽略
  assert.deepEqual(filterToParams({ chip: 'failed', node: 'cloud', agent: 'alpha', day: '24h', q: 'review' }, fixedNow), {
    bucket: 'failed',
    since: expectedSince,
  })
})

test('12b. taskFilterKey：剥离动态 since 毫秒戳，day=24h 跨时刻保持稳定键', () => {
  const k1 = taskFilterKey({ chip: 'failed', day: '24h' }, undefined)
  const k2 = taskFilterKey({ chip: 'failed', day: '24h' }, undefined)
  assert.equal(k1, k2)
  assert.equal(JSON.parse(k1).since, undefined)
  assert.equal(JSON.parse(k1).day, '24h')
  assert.notEqual(k1, taskFilterKey({ chip: 'failed', day: '' }, undefined))
  assert.notEqual(k1, taskFilterKey({ chip: 'failed', day: '24h' }, 'cloud'))
})

test('12c. 筛选写进地址再读回一致，清掉时保留会话和详情参数', () => {
  const path = '#/tasks/delegation%3Aexample'
  const filter = { chip: 'failed', day: '24h' }
  const query = taskFilterQuery(`${path}?inspect=1`, filter)
  assert.deepEqual(readTaskFilter(path + query), filter)
  assert.equal((path + query).split('?')[0], path)
  assert.equal(new URLSearchParams(query).get('inspect'), '1')
  const clear = { chip: 'all', day: '' }
  assert.equal(taskFilterQuery(path + query, clear), '?inspect=1')
  assert.deepEqual(readTaskFilter('#/tasks'), clear)
  assert.equal(taskFilterQuery('#/tasks', clear), '')
})

test('12d. day 参数只认 24h，其他值归一为空', () => {
  assert.equal(readTaskFilter('#/tasks?day=24h').day, '24h')
  assert.equal(readTaskFilter('#/tasks?day=today').day, '')
  assert.equal(readTaskFilter('#/tasks?day=week').day, '')
  assert.equal(readTaskFilter('#/tasks').day, '')
})

test('13. computeWatermark 与 applyWatermark：水位线计算与会话筛选及各边界场景', () => {
  const t1 = 1762580000000 // 较新
  const t2 = 1762570000000 // 较旧
  const t3 = 1762560000000 // 最旧

  // 1. 正常情况：两个来源均有更多，水位线取两者已加载最旧一条的最大值
  // 来源 A: [t1, t2] -> 最旧 t2
  // 来源 B: [t1, t3] -> 最旧 t3
  // 水位线 = max(t2, t3) = t2
  const sA = { mesh: 'laptop', kind: 'received', hasMore: true, items: [{ updated: t1 }, { updated: t2 }] }
  const sB = { mesh: 'cloud', kind: 'received', hasMore: true, items: [{ updated: t1 }, { updated: t3 }] }
  assert.equal(computeWatermark([sA, sB]), t2)

  const convs = [
    { key: 'c1', updated: t1 },
    { key: 'c2', updated: t2 },
    { key: 'c3', updated: t3 },
  ]
  // applyWatermark 只保留 updated >= t2
  const visible = applyWatermark(convs, t2)
  assert.deepEqual(
    visible.map((c) => c.key),
    ['c1', 'c2'],
  )

  // 2. 边界：某来源已无下一页（hasMore: false）不参与水位线
  const sA_done = { mesh: 'laptop', kind: 'received', hasMore: false, items: [{ updated: t1 }, { updated: t2 }] }
  // sB 仍有更多 (最旧 t3)，sA 无更多 -> 只有 sB 参与，水位线为 t3
  assert.equal(computeWatermark([sA_done, sB]), t3)
  assert.deepEqual(
    applyWatermark(convs, t3).map((c) => c.key),
    ['c1', 'c2', 'c3'],
  )

  // 3. 边界：所有来源都没有更多 -> 水位线为 null，所有会话直接可见
  const sB_done = { mesh: 'cloud', kind: 'received', hasMore: false, items: [{ updated: t1 }, { updated: t3 }] }
  assert.equal(computeWatermark([sA_done, sB_done]), null)
  assert.deepEqual(applyWatermark(convs, null), convs)

  // 4. 边界：某节点请求失败（error 存在）不参与水位线
  const sErr = { mesh: 'bad-node', kind: 'received', hasMore: true, error: '连接拒绝', items: [] }
  // sErr 失败不参与，sA_done 无更多不参与，仅 sB 参与 -> t3
  assert.equal(computeWatermark([sA_done, sB, sErr]), t3)

  // 若仅有的一个参与来源出错，其余都已无更多，则水位线退化为 null
  assert.equal(computeWatermark([sA_done, sErr]), null)

  // 5. 空列表输入
  assert.equal(computeWatermark([]), null)
  assert.equal(computeWatermark(null), null)
  assert.deepEqual(applyWatermark([], t2), [])
})

test('14. getItemId 与 mergeAppendItems：滚动加载追加', () => {
  // 1. getItemId 提取不同 kind 的 ID
  assert.equal(getItemId({ id: 'rec-1' }, 'received'), 'rec-1')
  assert.equal(getItemId({ delegationRef: 'del-1' }, 'delegated'), 'del-1')
  assert.equal(getItemId({ ref: 'del-2' }, 'delegated'), 'del-2')
  assert.equal(getItemId({ id: 'del-3' }, 'delegated'), 'del-3')
  assert.equal(getItemId(null, 'received'), '')

  // 2. mergeAppendItems：滚动加载下一页，追加到末尾且过滤重复
  const page1Items = [
    { id: 'item-1', name: '首屏条目1' },
    { id: 'item-2', name: '首屏条目2' },
  ]
  const page2Items = [
    { id: 'item-2', name: '重复的条目2（边界去重）' },
    { id: 'item-3', name: '第2页条目3' },
  ]
  const appended = mergeAppendItems(page1Items, page2Items, 'received')
  assert.equal(appended.length, 3)
  assert.equal(appended[0].id, 'item-1')
  assert.equal(appended[1].id, 'item-2')
  assert.equal(appended[1].name, '首屏条目2') // 保留已有
  assert.equal(appended[2].id, 'item-3')

  // 空边界处理
  assert.deepEqual(mergeAppendItems([], page2Items, 'received'), page2Items)
  assert.deepEqual(mergeAppendItems(page1Items, [], 'received'), page1Items)
})

test('15. resolveSessionTarget：列表里有就能打开，没有的等列表取过之后按编号去找', () => {
  const loadedConvs = [
    {
      key: 'conv-both',
      delegated: { mesh: 'laptop', ref: 'd-1' },
      received: { mesh: 'cloud', id: 'r-1' },
    },
    {
      key: 'conv-del-only',
      delegated: { mesh: 'laptop', ref: 'd-2' },
      received: null,
    },
  ]

  // 1. 没有选中
  assert.equal(resolveSessionTarget({ sel: '' }), null)

  // 2. 两侧合并的会话打开收到的一侧，不必等列表取完
  assert.deepEqual(resolveSessionTarget({ sel: 'conv-both', conversations: loadedConvs }), {
    key: 'conv-both',
    kind: 'received',
    mesh: 'cloud',
    id: 'r-1',
    conversation: loadedConvs[0],
  })

  // 3. 只有委派侧
  assert.deepEqual(resolveSessionTarget({ sel: 'conv-del-only', conversations: loadedConvs, settled: true }), {
    key: 'conv-del-only',
    kind: 'delegated',
    mesh: 'laptop',
    id: 'd-2',
    conversation: loadedConvs[1],
  })

  // 4. 列表里没有：还没取过时先等着，取过之后按编号到各节点找
  assert.equal(resolveSessionTarget({ sel: 'remote-deep-link-task-999', conversations: loadedConvs }), null)
  assert.deepEqual(resolveSessionTarget({ sel: 'remote-deep-link-task-999', conversations: loadedConvs, settled: true }), {
    key: 'remote-deep-link-task-999',
    kind: 'auto',
    mesh: 'all',
    id: 'remote-deep-link-task-999',
    conversation: null,
  })
})

test('17. findConversationByKey 与 resolveSessionTarget：字段匹配优先级（key -> delegated.ref -> received.id -> taskId）与目标回退', () => {
  // 1. 列表前部条目的 taskId 或 delegated.ref 巧合等于另一条会话的 key 时，优先精确命中 key === sel
  const convEarlierWithOverlap = {
    key: 'conv-earlier',
    taskId: 'overlap-key-target',
    delegated: { mesh: 'laptop', ref: 'overlap-key-target' },
    received: { mesh: 'cloud', id: 'rec-earlier' },
  }
  const convKeyTarget = {
    key: 'overlap-key-target',
    taskId: 'task-other-999',
    delegated: { mesh: 'laptop', ref: 'del-other-999' },
    received: { mesh: 'cloud', id: 'rec-overlap-target' },
  }

  const listOverlap = [convEarlierWithOverlap, convKeyTarget]
  // 即使 convEarlierWithOverlap 排在前面且 taskId/delegated.ref 都等于 'overlap-key-target'，
  // findConversationByKey 也必须跨整表优先匹配 key === sel 的 convKeyTarget
  const matchedKey = findConversationByKey(listOverlap, 'overlap-key-target')
  assert.equal(matchedKey, convKeyTarget)

  // resolveSessionTarget 也联动解析到 convKeyTarget，且 received 优先于 delegated
  const resolvedTarget = resolveSessionTarget({
    sel: 'overlap-key-target',
    conversations: listOverlap,
    settled: true,
  })
  assert.deepEqual(resolvedTarget, {
    key: 'overlap-key-target',
    kind: 'received',
    mesh: 'cloud',
    id: 'rec-overlap-target',
    conversation: convKeyTarget,
  })

  // 2. 匹配顺序严格遵守：key -> delegated.ref -> received.id -> taskId
  // 2.1 key 优先于 delegated.ref（即使 delegated.ref 在前）
  const convDelRefLeading = { key: 'conv-a', delegated: { mesh: 'm1', ref: 'target-match-1' } }
  const convKeyLater = { key: 'target-match-1' }
  assert.equal(findConversationByKey([convDelRefLeading, convKeyLater], 'target-match-1'), convKeyLater)

  // 2.2 delegated.ref 优先于 received.id（即使 received.id 在前）
  const convRecIdLeading = { key: 'conv-b', received: { mesh: 'm2', id: 'target-match-2' } }
  const convDelRefLater = { key: 'conv-c', delegated: { mesh: 'm1', ref: 'target-match-2' } }
  assert.equal(findConversationByKey([convRecIdLeading, convDelRefLater], 'target-match-2'), convDelRefLater)

  // 2.3 received.id 优先于 taskId（即使 taskId 在前）
  const convTaskIdLeading = { key: 'conv-d', taskId: 'target-match-3' }
  const convRecIdLater = { key: 'conv-e', received: { mesh: 'm3', id: 'target-match-3' } }
  assert.equal(findConversationByKey([convTaskIdLeading, convRecIdLater], 'target-match-3'), convRecIdLater)

  // 2.4 最末级兜底命中 taskId
  const convTaskIdOnly = { key: 'conv-f', taskId: 'target-match-4' }
  assert.equal(findConversationByKey([convTaskIdOnly], 'target-match-4'), convTaskIdOnly)

  // 3. resolveSessionTarget 中 received 优先于 delegated
  const convBothSides = {
    key: 'conv-both-sides',
    received: { mesh: 'host-received', id: 'rec-id-100' },
    delegated: { mesh: 'host-delegated', ref: 'del-ref-100' },
  }
  const resolvedBoth = resolveSessionTarget({
    sel: 'conv-both-sides',
    conversations: [convBothSides],
    settled: true,
  })
  assert.equal(resolvedBoth.kind, 'received')
  assert.equal(resolvedBoth.mesh, 'host-received')
  assert.equal(resolvedBoth.id, 'rec-id-100')

  // 若只有 delegated，解析为 kind: 'delegated'
  const convDelegatedOnly = {
    key: 'conv-del-only-test',
    received: null,
    delegated: { mesh: 'host-delegated', ref: 'del-ref-200' },
  }
  const resolvedDel = resolveSessionTarget({
    sel: 'conv-del-only-test',
    conversations: [convDelegatedOnly],
    settled: true,
  })
  assert.equal(resolvedDel.kind, 'delegated')
  assert.equal(resolvedDel.mesh, 'host-delegated')
  assert.equal(resolvedDel.id, 'del-ref-200')

  // 4. 不在已加载范围时回退 kind: 'auto'
  const resolvedAutoFallback = resolveSessionTarget({
    sel: 'unknown-task-not-loaded',
    conversations: [convBothSides],
    settled: true,
  })
  assert.deepEqual(resolvedAutoFallback, {
    key: 'unknown-task-not-loaded',
    kind: 'auto',
    mesh: 'all',
    id: 'unknown-task-not-loaded',
    conversation: null,
  })

  // 5. 边界输入防护：findConversationByKey 处理空值、非法数组、稀疏或包含 null 的数组
  assert.equal(findConversationByKey(null, 'some-key'), null)
  assert.equal(findConversationByKey([], 'some-key'), null)
  assert.equal(findConversationByKey([null, undefined, {}], 'some-key'), null)
  assert.equal(findConversationByKey([convBothSides], ''), null)
  assert.equal(findConversationByKey([convBothSides], null), null)
  assert.equal(findConversationByKey([convBothSides], undefined), null)
})

// ── 来源：第一页整理、接着往后取 ──

/** 合成服务端：按 offset/limit 返回固定列表的一页，nextOffset 与真实实现一致（next < total 才带）。 */
function fakeServer(list, { cap = Infinity } = {}) {
  const calls = []
  const page = ({ offset = 0, limit }) => {
    calls.push([offset, limit])
    const items = list.slice(offset, offset + Math.min(limit, cap))
    const next = offset + items.length
    return { items, total: list.length, ...(next < list.length ? { nextOffset: next } : {}) }
  }
  return { page, fetchPage: async (_source, args) => page(args), calls }
}
const mkItems = (n, state = 'working') =>
  Array.from({ length: n }, (_, i) => ({ id: `t-${i}`, state, updated: `2026-11-08T04:${String(59 - (i % 60)).padStart(2, '0')}:00.000Z` }))
const recvSource = (items, extra = {}) => ({ key: 'local:received', mesh: 'local', kind: 'received', items, total: items.length, hasMore: false, ...extra })
const local = (result) => ({ ok: true, local: true, alias: 'cloud', nodeId: 'cloud-primary', result })

test('16. taskSources：每个节点的委派和收到的任务各是一个来源，没取到的标出错误', () => {
  const [sent, received, broken] = taskSources(
    [local({ items: [{ delegationRef: 'd-1' }], total: 1 })],
    [local({ items: mkItems(50), total: 120, nextOffset: 50 }), { ok: false, alias: 'mac', nodeId: 'mac-primary', error: '节点离线' }],
  )
  assert.deepEqual([sent.key, sent.hasMore, sent.error], ['local:delegated', false, null])
  assert.deepEqual([received.key, received.items.length, received.total, received.nextOffset, received.hasMore], ['local:received', 50, 120, 50, true])
  assert.deepEqual([broken.key, broken.items, broken.hasMore, broken.error], ['mac-primary:received', [], false, '节点离线'])
})

test('16. taskSources：这次没取到的节点沿用上一次的内容，取到的整体换上', () => {
  const before = new Map([
    ['local:received', recvSource(mkItems(3))],
    ['mac-primary:received', recvSource(mkItems(2), { key: 'mac-primary:received', mesh: 'mac-primary' })],
  ])
  const [mine, mac] = taskSources(
    [],
    [local({ items: [{ id: 't-9', state: 'completed' }], total: 1 }), { ok: false, alias: 'mac', nodeId: 'mac-primary', error: '超时' }],
    before,
  )
  assert.deepEqual(
    mine.items.map((i) => i.id),
    ['t-9'],
    '离开筛选范围的条目不再出现',
  )
  assert.equal(mac, before.get('mac-primary:received'))
})

test('16. extendSource：从已有的位置接着取到指定深度', async () => {
  const { page, fetchPage, calls } = fakeServer(mkItems(500))
  const [first] = taskSources([], [local(page({ limit: 50 }))])
  assert.equal(await extendSource(fetchPage, first, 50), first, '已经够深时不再请求')
  const deep = await extendSource(fetchPage, first, 280)
  assert.deepEqual(calls, [
    [0, 50],
    [50, 200],
    [250, 30],
  ])
  assert.equal(new Set(deep.items.map((i) => i.id)).size, 280)
  assert.deepEqual([deep.nextOffset, deep.hasMore], [280, true])
})

test('16. extendSource：按字节截断的一页按 nextOffset 接着取，取完为止', async () => {
  const { page, fetchPage, calls } = fakeServer(mkItems(190), { cap: 80 })
  const [first] = taskSources([], [local(page({ limit: 200 }))])
  const all = await extendSource(fetchPage, first, 1000)
  assert.deepEqual(calls, [
    [0, 200],
    [80, 200],
    [160, 200],
  ])
  assert.deepEqual([all.items.length, all.nextOffset, all.hasMore], [190, undefined, false])
})

test('16. extendSource：位置不往前走时停下，某一页失败时抛错且来源不变', async () => {
  const source = recvSource(mkItems(10), { nextOffset: 10, hasMore: true, total: 99 })
  let calls = 0
  const stuck = await extendSource(async () => (++calls, { items: mkItems(3), total: 99, nextOffset: 10 }), source, 50)
  assert.deepEqual([calls, stuck.items.length, stuck.hasMore], [1, 10, false])
  await assert.rejects(
    extendSource(
      async () => {
        throw new Error('节点离线')
      },
      source,
      50,
    ),
    /节点离线/,
  )
  assert.equal(source.items.length, 10)
})

test('16. deriveListState：出错的来源不影响其他来源的水位线和下一页', () => {
  const rec = [
    { id: 'r-1', state: 'working', updated: '2026-11-08T04:10:00.000Z', createdAt: '2026-11-08T04:00:00.000Z' },
    { id: 'r-2', state: 'completed', updated: '2026-11-08T03:00:00.000Z', createdAt: '2026-11-08T03:00:00.000Z' },
  ]
  const older = { id: 'x-1', state: 'completed', updated: '2026-11-08T01:00:00.000Z' }
  const d = deriveListState([
    recvSource(rec, { total: 7, hasMore: true }),
    { key: 'x:received', mesh: 'x', kind: 'received', items: [older], hasMore: true, error: '离线' },
  ])
  assert.equal(d.hasMore, true)
  assert.equal(d.conversations.length, 3)
  assert.deepEqual(
    d.visibleConversations.map((c) => c.key),
    ['r-1', 'r-2'],
    '比已取到的最旧一条还早的先不显示',
  )
  assert.deepEqual(deriveListState([]), { conversations: [], visibleConversations: [], hasMore: false })
})

test('16. narrowConversations：按分类、近 24 小时和执行节点挑出已有的会话', () => {
  const now = Date.parse('2026-11-08T05:00:00.000Z')
  const conv = (key, state, node, updated) => ({ key, state, to: { agent: 'dsh', node }, updated })
  const all = [
    conv('a', 'working', 'mac', '2026-11-08T04:00:00.000Z'),
    conv('b', 'submitted', 'cloud', '2026-11-08T03:00:00.000Z'),
    conv('c', 'completed', 'mac', '2026-11-08T02:00:00.000Z'),
    conv('d', 'rejected', 'mac', '2026-11-06T02:00:00.000Z'),
    conv('e', 'canceled', 'mac', '2026-11-08T01:00:00.000Z'),
  ]
  const keys = (filter, node) => narrowConversations(all, filter, node, now).map((c) => c.key)
  assert.deepEqual(keys({ chip: 'all' }), ['a', 'b', 'c', 'd', 'e'])
  assert.deepEqual(keys({ chip: 'working' }), ['a', 'b'])
  assert.deepEqual(keys({ chip: 'completed' }), ['c'])
  assert.deepEqual(keys({ chip: 'failed' }), ['d'])
  assert.deepEqual(keys({ chip: 'failed', day: '24h' }), [])
  assert.deepEqual(keys({ chip: 'working' }, 'mac-primary'), ['a'])
})

test('17. createRefreshGate：刷新与加载下一页串行，刷新让位、加载排队不丢', async () => {
  const order = []
  const defer = () => {
    let resolve
    const promise = new Promise((r) => {
      resolve = r
    })
    return { promise, resolve }
  }
  // 1) 刷新在途时来了加载下一页：加载排队，刷新结束后才执行
  const gate = createRefreshGate()
  const d1 = defer()
  const refresh = gate.runRefresh(async () => {
    order.push('refresh:start')
    await d1.promise
    order.push('refresh:end')
  })
  const load = gate.runLoadMore(async () => {
    order.push('load:start')
  })
  // 排队期间再来的刷新节拍与重复的加载触发都被跳过
  assert.deepEqual(await gate.runRefresh(async () => order.push('never')), { skipped: true })
  assert.deepEqual(await gate.runLoadMore(async () => order.push('never')), { skipped: true })
  assert.deepEqual(order, ['refresh:start'])
  d1.resolve()
  await refresh
  assert.equal((await load).skipped, false)
  assert.deepEqual(order, ['refresh:start', 'refresh:end', 'load:start'])
  assert.equal(gate.busy, null)
  // 2) 加载下一页在途时到点的刷新：本次跳过
  const d2 = defer()
  const g2 = createRefreshGate()
  const load2 = g2.runLoadMore(async () => {
    await d2.promise
  })
  await Promise.resolve()
  assert.equal(g2.busy, 'loadMore')
  assert.deepEqual(
    await g2.runRefresh(async () => {
      throw new Error('不应执行')
    }),
    { skipped: true },
  )
  d2.resolve()
  await load2
  assert.equal((await g2.runRefresh(async () => 'ok')).value, 'ok')
  // 3) 任务抛错不会卡死闸；排队的加载仍然执行
  const g3 = createRefreshGate()
  const d3 = defer()
  const bad = g3.runRefresh(async () => {
    await d3.promise
    throw new Error('boom')
  })
  const queued = g3.runLoadMore(async () => 'loaded')
  d3.resolve()
  await assert.rejects(bad, /boom/)
  assert.equal((await queued).value, 'loaded')
  assert.equal(g3.busy, null)
})

test('回复是投递信封时显示标题和正文，其他回复原样显示', () => {
  const envelope = { title: '两条新消息', urgency: 'normal', text: '第一条\n第二条' }
  assert.equal(replyText(JSON.stringify(envelope)), '**两条新消息**\n\n第一条\n第二条')
  assert.equal(replyText(`\`\`\`json\n${JSON.stringify(envelope)}\n\`\`\``), '**两条新消息**\n\n第一条\n第二条')
  assert.equal(replyText('{"silent":true}'), '**这次不用通知**')
  assert.equal(replyText('{"silent":true,"title":"无更新","text":"昨天之后没有新帖"}'), '**这次不用通知**\n\n昨天之后没有新帖')
  for (const raw of ['普通回复', '{"title":"多了别的键","rows":[]}', '{"title":"被截断', '{}', '', null]) assert.equal(replyText(raw), raw)
})

test('每一轮各留自己的答复，过程里不再重复', () => {
  const process = assembleProcess([
    { type: 'turn/start', display: { cat: 'turn-start' }, turn: 1 },
    { type: 'message', id: 'final-1', display: { cat: 'assistant', text: 'first answer' } },
    { type: 'turn/end', display: { cat: 'turn-end', final: ['final-1'] } },
    { type: 'turn/start', display: { cat: 'turn-start' }, turn: 2 },
    { type: 'message', id: 'final-2', display: { cat: 'assistant', text: 'second answer' } },
    { type: 'turn/end', display: { cat: 'turn-end', final: ['final-2'] } },
  ])
  const conv = buildConversation({ task: { prompt: 'question', status: { state: 'completed' } }, process })
  assert.equal(conv.messages[1].answer, 'first answer')
  assert.equal(conv.messages[1].turn.steps.length, 0)
  assert.equal(conv.messages[1].extraTurns[0].finalText, 'second answer')
  const failed = buildConversation({ task: { prompt: 'question', status: { state: 'failed' } }, process })
  assert.equal(failed.messages[1].answer, null)
  assert.ok(failed.messages[1].error)
})

test('失败和取消的一轮没有答复', () => {
  for (const reason of ['TASK_STATE_FAILED', 'canceled', 'TASK_STATE_REJECTED']) {
    const process = { turns: [{ reason, steps: [{ type: 'text', id: 'end', text: 'interrupted' }], final: ['end'], stats: { total: 1 } }] }
    const result = buildConversation({ task: { prompt: 'question', status: { state: 'completed' }, history: [{ role: 'agent', text: 'fallback' }] }, process })
    assert.equal(result.messages[1].answer, null)
    assert.ok(result.messages[1].error)
    assert.equal(result.messages[1].canceled, reason === 'canceled')
  }
})

// 形状取自 Antigravity、Codex 等宿主的真实审批记录，取值为 synthetic
test('审批请求：命令和说明单独取出，其余参数一行一个', () => {
  const bash = { resource: { tool: 'Bash', input: { command: 'npm test', description: '跑测试', timeout: 120000 } }, risk: { level: 'unknown' }, expiresAt: 9 }
  assert.deepEqual(approvalView(bash), { tool: 'Bash', about: '跑测试', command: 'npm test', params: [['timeout', '120000']], expiresAt: 9 })
  const grep = { resource: { tool: 'Grep', input: { pattern: 'TODO', path: '/tmp/a', '-n': true, glob: '' } } }
  assert.deepEqual(approvalView(grep).params, [
    ['pattern', 'TODO'],
    ['path', '/tmp/a'],
    ['-n', 'true'],
  ])
  const remote = { resource: { tool: 'content_read', input: { arguments: { ref: 'a#1' } } } }
  assert.deepEqual(approvalView(remote).params, [['ref', 'a#1']])
  const native = { resource: { type: 'command', native: { command: 'ls', reason: '看看目录', cwd: '/tmp', threadId: 'x' } } }
  assert.deepEqual(approvalView(native), { tool: undefined, about: '看看目录', command: 'ls', params: [['cwd', '/tmp']], expiresAt: undefined })
})
