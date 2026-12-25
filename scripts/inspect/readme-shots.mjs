// provenance: synthetic — README 截图用的示例数据：任务、对话、待办和消息都是编的，不连现网，也不调用模型。
// 三个节点 server、laptop、desktop 都在本机临时目录里起。
// 用法：npm run build && npm run web:build && node scripts/inspect/readme-shots.mjs docs/images
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { $assistantBrain } from '@agent-mesh/brain'
import { definePlugin, provide } from '@agent-mesh/host'
import { channelPaths, privateDir } from '@agent-mesh/infra/private-dir'
import { serveWebConsole } from '@agent-mesh/web'
import { TranscriptLog } from '../../packages/collab/tasks/lib/io/transcript-log.js'
import { ShellAuditLog } from '../../packages/device/shell/lib/io/files.js'
import { fakeBrainConfig } from '../../tests/helpers/scripted-brain.mjs'
import { FixtureDriver, fixturePlugins, link, node, until } from '../../tests/helpers.mjs'
import { openChrome } from './chrome.mjs'

const out = resolve(process.argv[2] ?? 'docs/images')
const minutesAgo = (n) => Date.now() - n * 60000
const iso = (at) => new Date(at).toISOString()
const wait = (ms) => new Promise((done) => setTimeout(done, ms))

/** 各 Agent 在任务页显示的模型：宿主真实提供的编号。 */
const MODELS = {
  claude: 'claude-opus-5-6',
  codex: 'gpt-6.2-sol',
  antigravity: 'gemini-4-neon',
  dsh: 'deepseek-v4.1-flash',
}
const ASSISTANT_MODEL = MODELS.dsh
/** 各 Agent 能选的模型。 */
const CATALOG = {
  claude: [MODELS.claude, 'claude-sonnet-5-6', 'claude-fable-5-2', 'claude-haiku-5-5'],
  codex: [MODELS.codex, 'gpt-6.1-sol', 'gpt-6.1-terra'],
  antigravity: [MODELS.antigravity, 'gemini-4-carbon', 'gemini-4-hydrogen'],
  dsh: [MODELS.dsh],
}
/** 剩余额度：[分类, 五小时窗口剩余、几小时后重置, 周窗口剩余、几天后重置]。没写的 Agent 按用量计费，没有额度窗口。 */
const QUOTAS = {
  'server/claude': [[undefined, 64, 2.6, 71, 4]],
  'server/codex': [['ChatGPT', 82, 3.4, 58, 3]],
  'server/antigravity': [
    ['Gemini', 91, 4.1, 77, 5],
    ['Claude·GPT', 46, 1.7, 63, 5],
  ],
  'laptop/claude': [[undefined, 38, 1.2, 55, 2]],
  'laptop/codex': [['ChatGPT', 73, 2.2, 66, 6]],
}
const hoursLater = (n) => Date.now() + n * 3600000
/** 宿主的 MCP 配置，只放在内存里。 */
const memoryMcpConfig = () => {
  const entries = new Map()
  return {
    transports: ['http', 'stdio'],
    list: async () => new Map(entries),
    apply: async (name, entry) => void entries.set(name, entry),
    remove: async (name) => void entries.delete(name),
  }
}
/** 一台设备上的 Agent：合成宿主加上模型目录和额度。 */
const agentsOn = (alias, ids) => {
  const mcpConfigs = Object.fromEntries(ids.map((id) => [id, memoryMcpConfig()]))
  return {
    agents: Object.fromEntries(ids.map((id) => [id, {}])),
    drivers: new Map(
      ids.map((id) => {
        const driver = new FixtureDriver()
        driver.models = async () => ({ models: CATALOG[id].map((model, i) => ({ id: model, name: model, default: i === 0 })) })
        return [id, driver]
      }),
    ),
    plugins: {
      fake: {
        ...fixturePlugins.fake,
        mcpConfig: ({ connector }) => mcpConfigs[connector],
        quota: {
          support: 'probeable',
          probe: async (ref) => {
            const rows = QUOTAS[`${alias}/${ref.split('/').at(-1)}`]
            if (!rows) return { ok: false, unsupported: true, reason: '按用量计费，没有额度窗口' }
            const windows = rows.flatMap(([category, short, hours, week, days]) => [
              { ...(category ? { category } : {}), window: '5h', remainingPercent: short, resetAt: hoursLater(hours) },
              { ...(category ? { category } : {}), window: 'weekly', remainingPercent: week, resetAt: hoursLater(days * 24 - 5) },
            ])
            return { ok: true, allowance: { type: 'subscription', windows, parsedAt: Date.now() } }
          },
        },
      },
    },
  }
}

const brain = {
  status: () => ({ engine: 'dsh', state: 'ready', version: 'demo', model: ASSISTANT_MODEL }),
  hasHistory: () => true,
  abort: async () => {},
  compact: async () => false,
  close: async () => {},
  turn: async () => '',
}
/** 建连前的占位地址，link() 之后换成对方的真实地址。 */
const peer = (alias) => ({ alias, baseUrl: 'http://127.0.0.1:9', secretEnv: 'TEST_TOKEN' })
const topology = { primary: 'server' }
/** 三个节点跑在同一台机器上，设备图标按各自的名字写明。 */
const device = (kind) => definePlugin({ name: `demo-${kind}`, info: () => ({ device: kind }), apply() {} })
const secondary = (alias, agents) =>
  node(null, {
    ...agentsOn(alias, agents),
    extra: [device(alias)],
    config: { nodeId: `${alias}-node`, alias, topology, peers: { 'server-node': peer('server') } },
  })
const laptop = await secondary('laptop', ['claude', 'codex'])
const desktop = await secondary('desktop', ['dsh'])
const server = await node(null, {
  ...agentsOn('server', ['claude', 'codex', 'antigravity', 'dsh']),
  extra: [device('server')],
  config: {
    nodeId: 'server-node',
    alias: 'server',
    topology,
    peers: { 'laptop-node': peer('laptop'), 'desktop-node': peer('desktop') },
    automation: {
      enabled: true,
      assistant: { enabled: true, brain: fakeBrainConfig(), patrol: { enabled: false }, voice: { enabled: true, apiKeys: ['env:TEST_TOKEN'] } },
    },
  },
  ports: [provide($assistantBrain, brain)],
})
link(server, 'laptop', laptop)
link(server, 'desktop', desktop)
link(laptop, 'server', server)
link(desktop, 'server', server)
const nodes = { server, laptop, desktop }
for (const mesh of Object.values(nodes)) {
  mesh.config.mcp = { ...mesh.config.mcp, targets: Object.keys(mesh.config.agents) }
  mesh.config.skills = { targets: Object.fromEntries(Object.keys(mesh.config.agents).map((id) => [id, join(mesh.test.directory, 'skills', id)])) }
}
const logs = Object.fromEntries(
  Object.entries(nodes).map(([alias, { config, store }]) => [alias, new TranscriptLog({ stateDir: config.stateDir, nodeId: config.nodeId, store })]),
)
const operator = { id: 'operator', operator: true, deliveryMode: 'manual-inbox' }
const command = (method, args) => server.host.command(operator, method, args)

const assistantText = (text, final) => ({
  type: 'assistant/message',
  id: randomUUID(),
  display: { cat: 'assistant', text, parts: [{ kind: 'text', text }], ...(final ? { final } : {}) },
  data: { content: [{ type: 'text', text }] },
})
const tool = (name, kind, arg, output) => {
  const id = randomUUID()
  return [
    { type: 'tool/call', id, display: { cat: 'tool-call', name, title: name, kind, arg, rawInput: null }, data: { name } },
    {
      type: 'tool/result',
      id,
      display: { cat: 'tool-result', status: 'done', output, exitCode: null, changes: null, isError: false },
      data: { status: 'completed' },
    },
  ]
}
/** 建一条任务：from 派给 to，都写 `节点/Agent`，助理派的写 server/assistant。steps 是执行过程，reply 是结果。 */
const taskIds = new Map()
const task = (from, to, prompt, state, minutes, steps, { reply, note } = {}) => {
  const id = randomUUID()
  taskIds.set(prompt, id)
  const [alias, agent] = to.split('/')
  const [sourceAlias, sourceAgent] = from.split('/')
  const model = MODELS[agent]
  const assistant = sourceAgent === 'assistant'
  const local = sourceAlias === alias
  nodes[alias].store.createTask({
    task: {
      id,
      contextId: randomUUID(),
      metadata: {
        mesh: {
          source: {
            principal: local ? 'local' : `${sourceAlias}-node`,
            nodeId: `${sourceAlias}-node`,
            agentId: assistant ? null : sourceAgent,
            alias: sourceAlias,
            assurance: `${local ? 'local' : 'node'}-${assistant ? 'assistant' : local ? 'agent' : 'attested'}`,
          },
        },
      },
      status: {
        state: `TASK_STATE_${state}`,
        timestamp: iso(minutesAgo(minutes) + (state === 'WORKING' ? 0 : 200000)),
        ...(note ? { message: { role: 'ROLE_AGENT', parts: [{ text: note }] } } : {}),
      },
      history: [{ role: 'ROLE_USER', parts: [{ text: prompt }] }],
      ...(reply ? { artifacts: [{ name: 'reply', parts: [{ text: reply }] }] } : {}),
    },
    agent,
    owner: local ? 'local' : `${sourceAlias}-node`,
    binding: randomUUID(),
  })
  const rows = [
    { type: 'user/message', data: { content: [{ type: 'text', text: prompt }] }, display: { cat: 'user', text: prompt } },
    { type: 'turn/start', data: { model: { id: model } }, display: { cat: 'turn-start', model } },
    ...steps.flat(),
    ...(reply ? [assistantText(reply, true)] : []),
  ]
  if (reply)
    rows.push({
      type: 'turn/end',
      data: { reason: `TASK_STATE_${state}` },
      display: { cat: 'turn-end', reason: `TASK_STATE_${state}`, final: [rows.at(-1).id] },
    })
  for (const [i, row] of rows.entries()) logs[alias].append(id, { ...row, turn: 1, ts: minutesAgo(minutes) + i * 9000 })
  return id
}

const report = `三种方案都在这台机器上试过了，建议用**增量备份**。

| 方案 | 能回到以前某一天 | 占用空间 | 恢复方式 |
| --- | --- | --- | --- |
| 全量备份 | 能 | 每天一整份 | 直接解压 |
| 增量备份 | 能 | 只存变化的部分 | 按日期还原 |
| 只同步目录 | 不能 | 一份 | 复制回来 |

- 脚本写在 \`scripts/backup.sh\`，恢复步骤写在同目录的说明里
- 在临时目录里恢复过一次，文件校验一致
- 失败时脚本返回非零，方便定时任务发现

下一步：你同意的话，把它加进每天凌晨的定时任务。`
const main = task(
  'server/assistant',
  'server/claude',
  '比较三种备份方案，给出建议\n\n要求：\n1. 在这台机器上实际跑一遍\n2. 选出一种，写好脚本和恢复步骤\n3. 在临时目录里恢复一次，确认能用',
  'COMPLETED',
  26,
  [
    assistantText('先看看现在的数据和已有的脚本，再分别试三种方案。'),
    tool('Bash', 'command', 'du -sh data && ls scripts', '1.8G  data\nbuild.sh\nclean.sh'),
    tool('Read', 'read', 'scripts/build.sh', '#!/bin/sh\nset -eu\n…'),
    tool('Bash', 'command', './try-full.sh /tmp/backup-full', '完成'),
    tool('Bash', 'command', './try-incremental.sh /tmp/backup-inc', '完成'),
    assistantText('增量备份够用。接着写正式脚本，再恢复一次看看。'),
    tool('Write', 'edit', 'scripts/backup.sh', '已写入'),
    tool('Bash', 'command', './scripts/backup.sh restore /tmp/restore-check', '恢复完成，校验一致'),
  ],
  { reply: report },
)
task('server/assistant', 'server/claude', '整理这一版的发布说明', 'INPUT_REQUIRED', 9, [assistantText('改动已经分好类了。')], {
  note: '发布说明写给谁看？\n1. **用户**：只写看得见的变化\n2. 开发者：带上接口变化',
})
task('server/assistant', 'laptop/codex', '把接口文档和代码对一遍，列出不一致的地方', 'WORKING', 6, [
  assistantText('先读接口定义，再逐个对照文档。'),
  tool('Grep', 'search', 'router\\.', '找到路由定义'),
])
task('laptop/claude', 'server/antigravity', '把首页的三张示意图换成深色版本', 'WORKING', 4, [tool('Write', 'edit', 'public/hero-dark.svg', '已写入')])
task('server/assistant', 'desktop/dsh', '汇总本周的改动，按项目分组', 'WORKING', 3, [assistantText('先看这周的提交记录。')])
task('laptop/claude', 'server/codex', '在服务器上跑一遍部署前检查', 'COMPLETED', 48, [tool('Bash', 'command', 'npm run check', '通过')], {
  reply: '检查通过，可以部署。',
})
task('server/assistant', 'desktop/dsh', '把今天的会议记录整理成待办', 'COMPLETED', 75, [tool('Read', 'read', 'notes/meeting.md', '…')], {
  reply: '整理好了，一共 4 条。',
})
task('server/antigravity', 'laptop/codex', '给日期选择组件补上键盘操作的测试', 'COMPLETED', 95, [tool('Bash', 'command', 'npm test', '全部通过')], {
  reply: '测试补好了，全部通过。',
})
task('laptop/claude', 'server/dsh', '翻译新增的界面文案', 'COMPLETED', 130, [tool('Write', 'edit', 'locales/en.json', '已写入')], { reply: '英文文案补齐了。' })
task('server/assistant', 'laptop/claude', '找出设置页打开慢的原因', 'COMPLETED', 170, [tool('Read', 'read', 'src/settings.tsx', '…')], {
  reply: '原因找到了，改动也提交了。',
})

for (const [name, description] of [
  ['release-notes', '按固定格式整理发布说明'],
  ['backup-restore', '备份和恢复的操作步骤'],
  ['meeting-notes', '把会议记录整理成待办'],
])
  await command('skill.update', { name, description, text: `# ${name}\n\n${description}。` })
for (const name of ['docs-search', 'calendar'])
  await command('mcp.update', { name, text: JSON.stringify({ name, transport: 'http', auth: 'none', url: `https://${name}.example.com/mcp` }) })
// 另外两台从主节点拉技能和 MCP 装上
for (const mesh of [laptop, desktop]) {
  for (const name of ['release-notes', 'backup-restore', 'meeting-notes']) await mesh.host.command(operator, 'skill.reinstall', { name })
  for (const name of ['docs-search', 'calendar']) await mesh.host.command(operator, 'mcp.reinstall', { name })
}

const work = (title, to, state, minutes, timeline, rest = {}) => {
  const id = randomUUID()
  server.store.put('assistant-works', id, {
    id,
    title,
    brief: title,
    origin: 'user',
    delegationRef: '',
    conversation: '',
    to,
    state,
    createdAt: minutesAgo(minutes),
    updatedAt: minutesAgo(1),
    timeline: timeline.map((text, i) => ({ at: minutesAgo(minutes - i - 1), text })),
    wakeCount: 0,
    events: [],
    ...rest,
  })
  return id
}
work('比较三种备份方案', 'server/claude', 'done', 26, ['已派发', '建议用增量备份，脚本写好了，也恢复过一次。'], { taskId: main, conclusion: report })

const question = randomUUID()
server.store.put('assistant-actions', question, {
  id: question,
  kind: 'proposal',
  title: '整理发布说明',
  brief: '',
  createdAt: minutesAgo(5),
  questions: [
    {
      id: 'decision',
      kind: 'single',
      prompt: '改动已经分好类了。这份发布说明写给谁看？',
      options: ['用户，只写看得见的变化', '开发者，带上接口变化'].map((label) => ({ id: label, label })),
    },
  ],
})

const day = (days) => iso(Date.now() + days * 86400000 + 8 * 3600000).slice(0, 10)
const memo = (kind, args) => command('assistant.memo', { kind, ...args })
await memo('todo', { title: '确认发布说明', due_at: `${day(0)} 23:59` })
await memo('todo', { title: '回复会议里的两个问题', due_at: `${day(0)} 23:59` })
await memo('todo', { title: '续期示例域名', due_at: `${day(4)} 18:00` })
await memo('note', { title: '示例项目用 Node 22', detail: '升级前先跑一遍测试' })

const exchange = (minutes, input, reply, extra) => ({ id: randomUUID(), origin: 'user', at: minutesAgo(minutes), input, reply, quiet: false, ...extra })
server.store.put('assistant-conversations', 'main', {
  ...(server.store.get('assistant-conversations', 'main') ?? { id: 'main' }),
  turns: [
    exchange(28, '数据越来越多了，帮我找个合适的备份办法，最好实际试一下', '好，派给 `server/claude` 去试三种方案，会在那台机器上实际跑一遍，做完告诉你结论。'),
    exchange(7, '顺便看看接口文档有没有过期的', '派给 `laptop/codex` 了，代码在那台上。它会逐个接口对照，把不一致的列出来。'),
    exchange(
      5,
      '备份那边怎么样了',
      '试完了，建议用**增量备份**。\n\n- **恢复**：能回到以前任意一天，已经在临时目录里恢复过一次\n- **空间**：每天只存变化的部分\n- **脚本**：写好了，在 `scripts/backup.sh`\n\n要不要每天凌晨自动跑一次？',
    ),
    exchange(2, '可以，凌晨 3 点吧', '设好了，明天开始，失败会马上告诉你。发布说明写给谁看，要你定一下。'),
  ],
})
// 启动时会把查不到执行方的任务改成结果未知，进行中的等那一次过去再放
await wait(6000)
for (const [title, to, minutes, note] of [
  ['核对接口文档', 'laptop/codex', 6, '正在逐个对照'],
  ['示意图换成深色版本', 'server/antigravity', 4, '正在画第二张'],
  ['汇总本周的改动', 'desktop/dsh', 3, '已派发'],
])
  work(title, to, 'running', minutes, [note], { delegationRef: `delegation:demo-${minutes}` })
server.store.put('assistant-patrol', 'state', { ...server.store.get('assistant-patrol', 'state'), inboxSince: iso(minutesAgo(1440)) })
for (const [id, source, title, text, minutes] of [['demo-news', '每日资讯', '今天的技术资讯整理好了', '一共 8 条，3 条和 Agent 有关。', 12]])
  server.store.put('automation-notices', id, {
    id,
    source,
    title,
    text,
    format: 'markdown',
    urgency: 'normal',
    status: 'unread',
    channels: { inbox: 'pending' },
    created: iso(minutesAgo(minutes)),
  })

// 主节点收到另外两台的任务记录后再截
const mirrored = async (mesh) => (await server.host.observation.query({}, { mesh, section: 'tasks', kind: 'received' })).meshes[0].result?.items?.length
await until(async () => (await mirrored('laptop')) >= 3 && (await mirrored('desktop')) >= 2)

// 任务调度：设备、Agent、模型各选一次，记下每一步的概率、难度和被排除的候选
const REFS = Object.entries({ server: ['claude', 'codex', 'antigravity', 'dsh'], laptop: ['claude', 'codex'], desktop: ['dsh'] }).flatMap(([alias, ids]) =>
  ids.map((id) => `${alias}/${id}`),
)
const best = (odds) => Object.entries(odds).sort((a, b) => b[1] - a[1])[0]
const choice = (odds) => ({ chosen: best(odds)[0], confidence: best(odds)[1], probabilities: odds })
/** 一条自动分派记录。odds 是三步各自的概率；excluded 写被排除的候选和原因；phase 是派出去之后的状态。 */
const dispatched = (minutes, from, prompt, level, odds, { excluded = {}, phase = 'settled' } = {}) => {
  const taskId = taskIds.get(prompt)
  const [id, delegationId] = [randomUUID(), randomUUID()]
  const [sourceNode, sourceAgent] = from.split('/')
  const ref = best(odds.agent)[0]
  const [node, agent] = ref.split('/')
  const [model, effort] = best(odds.model)[0].split(' · ')
  const rest = (1 - 0.8) / 2
  server.store.put('delegations', delegationId, {
    id: delegationId,
    target: ref,
    source: { agentId: sourceAgent, nodeId: `${sourceNode}-node` },
    conversation: randomUUID(),
    phase,
    remoteTaskId: taskId,
    created: minutesAgo(minutes),
    task: {
      id: taskId,
      status: { state: phase === 'settled' ? 'TASK_STATE_COMPLETED' : 'TASK_STATE_WORKING', timestamp: iso(minutesAgo(minutes - 1)) },
      history: [{ messageId: randomUUID(), role: 'ROLE_USER', parts: [{ text: prompt }] }],
    },
  })
  server.store.put('dispatch', id, {
    id,
    at: minutesAgo(minutes),
    origin: { node: sourceNode, agent: sourceAgent },
    task: prompt,
    auto: null,
    candidates: REFS.filter((each) => each !== from),
    filtered: Object.entries(excluded).map(([each, reason]) => ({ ref: each, reason })),
    modelFiltering: [],
    policyVersion: 3,
    difficulty: { level, probabilities: Object.fromEntries([0, 1, 2].map((i) => [i, i === level ? 0.8 : rest])) },
    node: choice(odds.node),
    agent: choice(odds.agent),
    model: choice(odds.model),
    effort: effort ?? null,
    selected: { node, agent, model, effort: effort ?? null },
    decision: { model: 'typesafe/jev-1.14', usage: [] },
    reason: '',
    error: null,
    failedStep: null,
    delegationId,
  })
  return id
}
const addDispatches = () => {
  const [opus, sonnet, haiku] = CATALOG.claude.filter((id) => !id.includes('fable'))
  dispatched(130, 'laptop/claude', '翻译新增的界面文案', 0, {
    node: { server: 0.71, desktop: 0.29 },
    agent: { 'server/dsh': 0.78, 'server/claude': 0.12, 'server/codex': 0.1 },
    model: { [MODELS.dsh]: 1 },
  })
  dispatched(95, 'server/antigravity', '给日期选择组件补上键盘操作的测试', 1, {
    node: { laptop: 0.86, server: 0.14 },
    agent: { 'laptop/codex': 0.74, 'laptop/claude': 0.26 },
    model: { [`${MODELS.codex} · medium`]: 0.69, [`${MODELS.codex} · high`]: 0.31 },
  })
  dispatched(75, 'server/robot', '把今天的会议记录整理成待办', 0, {
    node: { desktop: 0.83, server: 0.17 },
    agent: { 'desktop/dsh': 1 },
    model: { [MODELS.dsh]: 1 },
  })
  dispatched(48, 'laptop/claude', '在服务器上跑一遍部署前检查', 0, {
    node: { server: 0.97, desktop: 0.03 },
    agent: { 'server/codex': 0.66, 'server/claude': 0.21, 'server/dsh': 0.13 },
    model: { [`${MODELS.codex} · low`]: 0.72, [`${MODELS.codex} · medium`]: 0.28 },
  })
  const picked = dispatched(
    26,
    'server/robot',
    '比较三种备份方案，给出建议\n\n要求：\n1. 在这台机器上实际跑一遍\n2. 选出一种，写好脚本和恢复步骤\n3. 在临时目录里恢复一次，确认能用',
    2,
    {
      node: { server: 0.92, laptop: 0.06, desktop: 0.02 },
      agent: { 'server/claude': 0.81, 'server/codex': 0.17, 'server/dsh': 0.02 },
      model: { [`${opus} · high`]: 0.76, [`${opus} · medium`]: 0.15, [`${sonnet} · high`]: 0.07, [`${haiku} · high`]: 0.02 },
    },
    { excluded: { 'server/antigravity': '策略排除' } },
  )
  dispatched(
    6,
    'server/robot',
    '把接口文档和代码对一遍，列出不一致的地方',
    1,
    {
      node: { laptop: 0.89, server: 0.11 },
      agent: { 'laptop/codex': 0.79, 'laptop/claude': 0.21 },
      model: { [`${MODELS.codex} · high`]: 0.7, [`${MODELS.codex} · medium`]: 0.3 },
    },
    { phase: 'working' },
  )
  dispatched(
    4,
    'laptop/claude',
    '把首页的三张示意图换成深色版本',
    1,
    {
      node: { server: 0.9, desktop: 0.1 },
      agent: { 'server/antigravity': 0.84, 'server/claude': 0.11, 'server/codex': 0.05 },
      model: { [`${MODELS.antigravity} · high`]: 0.77, 'gemini-4-carbon · high': 0.23 },
    },
    { phase: 'working' },
  )
  return picked
}

// 远程执行：每 20 秒一件，step 写命令，或者写和默认不同的字段
const audit = new ShellAuditLog({ stateDir: server.config.stateDir })
const connection = (from, to, minutes, steps) => {
  const id = `lease-${randomUUID()}`
  const start = minutesAgo(minutes)
  const target = { nodeId: `${to}-node`, unixUser: 'demo', mode: 'exec' }
  const record = (at, event) =>
    audit.append({ at: iso(at), direction: to === 'server' ? 'in' : 'out', from: from.replace('/', '-node/'), unixUser: 'demo', target, ...event })
  record(start - 3200, { event: 'certify', sessionId: id })
  for (const [i, step] of steps.entries()) {
    const { ms = 320 + i * 45, transfer, ...rest } = typeof step === 'string' ? { command: step } : step
    const at = start + i * 20000
    const common = { sessionId: `${id}~${i + 1}`, startedAt: iso(at), endedAt: iso(at + ms), durationMs: ms }
    const timings = { keygenMs: 0, certifyMs: 0, masterMs: 0, sshMs: ms, totalMs: ms, reused: true }
    if (transfer) record(at + ms, { event: 'transfer', transferId: randomUUID(), node: `${to}-node`, ...common, outcome: 'ok', ...transfer })
    else record(at + ms, { event: 'exec-finished', ...common, timings, remoteExitCode: 0, exitReason: 'exited', bytesOut: 640, bytesErr: 0, ...rest })
  }
}
const addRemoteRuns = () => {
  connection('laptop/claude', 'server', 48, [
    'cd ~/projects/demo-shop && git log --oneline -5',
    { command: 'npm run check', ms: 41200 },
    'docker compose ps',
    'curl -fsS http://localhost:8080/health',
  ])
  connection('server/codex', 'desktop', 33, [
    { command: 'npm test -- settings', ms: 18600, remoteExitCode: 1, bytesErr: 2048 },
    {
      transfer: { direction: 'pull', localPath: '/tmp/test-report.html', remotePath: '/home/demo/projects/demo-shop/test-report.html', bytes: 186420 },
      ms: 640,
    },
    { command: 'npm test -- settings', ms: 17900 },
  ])
  connection('server/claude', 'laptop', 14, [
    'git -C ~/projects/demo-shop status --short',
    { command: 'du -sh ~/projects/demo-shop/data', ms: 910 },
    { transfer: { direction: 'push', localPath: '/home/demo/scripts/backup.sh', remotePath: '/home/demo/scripts/backup.sh', bytes: 4312 }, ms: 420 },
    { command: './scripts/backup.sh --dry-run', ms: 6400 },
    { command: './scripts/backup.sh restore /tmp/restore-check', ms: 9800 },
  ])
}

// 带图片、语音和文件的一段对话
const { mediaDir } = channelPaths(server.config.stateDir, 'feishu')
const kept = (name, data) => {
  const path = join(privateDir(join(mediaDir, iso(Date.now()).slice(0, 10))), name)
  writeFileSync(path, data)
  return path
}
const sample = (name) => readFileSync(fileURLToPath(new URL(`../../tests/fixtures/channels/${name}`, import.meta.url)))
const showFiles = () =>
  server.store.put('assistant-conversations', 'main', {
    ...server.store.get('assistant-conversations', 'main'),
    turns: [
      exchange(9, '首页想换成这张图，合适吗', '合适，颜色柔和，标题放左上角很清楚。', {
        files: [{ id: 'photo', kind: 'image', name: '首页配图.jpg', path: kept('photo.jpg', sample('photo.jpg')) }],
      }),
      exchange(3, '[语音转写] 那就用这张，再把今天的会议记录整理好发我', '换好了。会议记录也整理完了，一共 4 条待办。', {
        files: [{ id: 'voice', kind: 'audio', name: '语音.ogg', seconds: 3, path: kept('voice.ogg', sample('voice.ogg')) }],
        sent: [{ id: 'notes', kind: 'file', name: '会议待办.pdf', size: 48213, path: kept('notes.pdf', '示例文件\n'.repeat(3000)) }],
      }),
    ],
  })

const consolePage = await serveWebConsole({ config: server.config, port: 0, socket: server.socket })
// 全新的无痕窗口，不带任何扩展
const chrome = await openChrome(
  '--lang=zh-CN',
  '--incognito',
  '--disable-extensions',
  '--hide-scrollbars',
  '--use-fake-device-for-media-stream',
  '--use-fake-ui-for-media-stream',
)
mkdirSync(out, { recursive: true })
const { browserContextId } = await chrome.send('Target.createBrowserContext')
/** 对话贴着底部显示，顶上会切掉半条消息。窗口矮这么多，就正好从这句话开始。 */
const overhang = (text) => `(() => {
  const list = [...document.querySelectorAll('.overflow-y-auto')].find((el) => el.scrollTop > 0)
  const row = [...(list?.children ?? [])].find((el) => el.innerText.startsWith(${JSON.stringify(text)}))
  return row ? Math.max(0, Math.floor(row.getBoundingClientRect().top - list.getBoundingClientRect().top - 12)) : 0
})()`
/** 通话画面：语音服务换成页面里假的，不连 Gemini Live，照着写好的几句出字幕。 */
const CALL = [
  ['out', '我在，你说。'],
  ['in', '接口文档核对到哪了？'],
  ['tool', '查任务：核对接口文档'],
  ['out', '还在 laptop 上逐个对照，做完我把不一致的地方列给你。'],
  ['in', '好。会议里那两个问题，明早 9 点提醒我回。'],
  ['tool', '改待办：回复会议里的两个问题'],
  ['out', '改好了，明早 9 点提醒你。'],
]
const fakeCall = `(${(lines) => {
  const Real = window.WebSocket
  class FakeVoice {
    readyState = 0
    constructor() {
      setTimeout(() => {
        this.readyState = 1
        this.onopen?.()
      }, 50)
    }
    async send(text) {
      if (JSON.parse(text).type !== 'start') return
      const say = (frame) => this.onmessage?.({ data: JSON.stringify(frame) })
      say({ type: 'ready', bargeIn: 'auto' })
      for (const [role, words] of lines) {
        say(role === 'tool' ? { type: 'tool', summary: words } : { type: `${role}_text`, text: words })
        if (role === 'out') say({ type: 'turn_complete' })
        await new Promise((done) => setTimeout(done, 150))
      }
    }
    close() {
      this.readyState = 3
    }
  }
  window.WebSocket = new Proxy(Real, { construct: (target, args) => (/\/ws\/voice$/.test(args[0]) ? new FakeVoice() : new target(...args)) })
}})(${JSON.stringify(CALL)});`
/** startAt：对话从哪句开始露出来；collapse：先收起对话里的决策卡；call：打一通电话再截。返回截图的实际高度。 */
const shoot = async (name, hash, width, height, { startAt, collapse, call } = {}) => {
  const { page, evaluate, close } = await chrome.open(browserContextId, {
    width,
    height,
    source: `localStorage['console-theme']='light';${call ? fakeCall : ''}`,
  })
  const resize = (h) => page('Emulation.setDeviceMetricsOverride', { width, height: h, deviceScaleFactor: 2, mobile: width < 768 })
  await resize(height)
  await page('Emulation.setTimezoneOverride', { timezoneId: 'Asia/Shanghai' })
  await page('Page.navigate', { url: new URL(`/${hash}`, consolePage.url).href })
  await wait(4000)
  if (collapse) await evaluate(`document.querySelector('[data-assistant-overlay] [aria-label="收起"]')?.click()`)
  if (call) {
    await evaluate(`document.querySelector('[aria-label=语音通话]').click()`)
    await wait(8000)
  }
  const shown = height - (startAt ? await evaluate(overhang(startAt)) : 0)
  if (shown !== height) await resize(shown)
  // 打开详情时焦点在关闭按钮上，截图里不要那圈焦点框
  await evaluate('document.activeElement?.blur()')
  await wait(800)
  const foreign = await evaluate(
    `[...document.querySelectorAll('script[src],link[href],img[src],iframe')].map((e) => e.src || e.href).filter((u) => u && !u.startsWith(location.origin) && !/^(data|blob):/.test(u))`,
  )
  if (foreign.length) throw new Error(`页面里有外来内容：${foreign.join(' ')}`)
  const { data } = await page('Page.captureScreenshot', { format: 'png' })
  writeFileSync(join(out, `${name}.png`), Buffer.from(data, 'base64'))
  await close()
  return shown
}
// 右边的总览已经有这张决策卡，对话里的收起来
await shoot('assistant', '#/assistant/overview', 1360, 850, { collapse: true })
await shoot('task', `#/tasks/${main}`, 1360, 850)
// 两张手机图并排放，高度一致
const phone = await shoot('mobile-chat', '#/assistant', 390, 844, { startAt: '备份那边怎么样了' })
await shoot('mobile-overview', '#/assistant/overview', 390, phone)
// 宽一点，一台设备的四个 Agent 正好排成一行
await shoot('agents', '#/agents', 1600, 1000)
const picked = addDispatches()
await shoot('dispatch', `#/dispatch?id=${picked}`, 1360, 850)
addRemoteRuns()
await shoot('exec', '#/exec', 1360, 850)
server.store.del('assistant-actions', question)
await shoot('mobile-call', '#/assistant', 390, phone, { call: true })
showFiles()
await shoot('mobile-files', '#/assistant', 390, phone)
console.log(JSON.stringify({ ok: true, out }))
await chrome.close()
await consolePage.close()
for (const mesh of Object.values(nodes)) await mesh.close()
process.exit(0)
