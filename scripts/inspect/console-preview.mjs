// provenance: 任务过程回放脱敏真实录制（tests/fixtures/real/t3），助理对话和跨节点的远程执行为 synthetic，本机命令真的执行。
// 本机隔离的控制台点验环境：独立状态目录、回环端口、不连现网。用法见 docs/05-验证审查/真实转录回放.md。
import { randomUUID } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { userInfo } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { $assistantBrain } from '@agent-mesh/brain'
import { provide } from '@agent-mesh/host'
import { channelPaths, privateDir } from '@agent-mesh/infra/private-dir'
import { serveWebConsole } from '@agent-mesh/web'
import { toTranscript } from '../../packages/assistant/brain/lib/transcript.js'
import { TranscriptLog } from '../../packages/collab/tasks/lib/io/transcript-log.js'
import { ShellAuditLog } from '../../packages/device/shell/lib/io/files.js'
import { fakeBrainConfig } from '../../tests/helpers/scripted-brain.mjs'
import { node, until } from '../../tests/helpers.mjs'
import { replay, replayT3Activity, repo } from './replay-real.mjs'

const { values } = parseArgs({ options: { port: { type: 'string', default: '9931' } } })
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const message = (...content) => ({
  type: 'assistant/message',
  time: Date.now(),
  data: { message: { id: randomUUID(), content }, usage: { inputTokens: 900, outputTokens: 60 } },
})
const thinking = (text) => ({ type: 'reasoning', text })
const words = (text) => ({ type: 'text', text })
/** 助理按输入里的关键字走固定剧本；带「处理中」的一轮一直停在工具调用上。 */
const brain = {
  status: () => ({ engine: 'dsh', state: 'ready', version: 'preview', model: 'preview-model' }),
  hasHistory: () => true,
  abort: async () => {},
  compact: async () => false,
  close: async () => {},
  async turn({ input, tools, signal, onEvent, onPartial }) {
    const emit = (event) => toTranscript(event).forEach((item) => onEvent?.(item))
    const call = async (name, args) => {
      const callId = randomUUID()
      emit({ type: 'tool/call', time: Date.now(), data: { callId, name, arguments: JSON.stringify(args) } })
      const context = { toolCallId: callId, signal, conclude() {} }
      const output = (await tools.find((tool) => tool.name === name)?.run(args, context)) ?? { error: '工具未开启' }
      emit({ type: 'tool/result', time: Date.now(), data: { message: { toolCallId: callId, content: [{ type: 'text', text: JSON.stringify(output) }] } } })
    }
    const said = input.slice(input.lastIndexOf('</turnState>'))
    if (said.includes('<voice_call>')) {
      await call('work_list', {})
      await call('stay_quiet', { reason: '天气已经在通话里说过，用户没有别的事，不用再说一遍。' })
      return ''
    }
    if (said.includes('你好')) return '你好，有什么要办的？'
    emit(message(thinking('先看看手上有哪些任务和待办，再决定要不要派人。'), words('我先看一下现在的安排。')))
    await call('work_list', {})
    await call('todo_list', {})
    await call('todo_add', { title: '周三前整理发布说明' })
    await call('todo_update', { id: 'missing', status: 'done' })
    if (said.includes('处理中')) {
      emit({ type: 'tool/call', time: Date.now(), data: { callId: randomUUID(), name: 'inbox_list', arguments: '{}' } })
      onPartial?.('')
      await new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }))
    }
    const reply = '已经记下待办：**周三前整理发布说明**。\n\n1. 当前没有进行中的任务\n2. 有一条待办没找到，没有改动\n\n需要我现在就派人开始整理吗？'
    emit(message(words(reply)))
    return reply
  },
}

const mesh = await node(null, {
  config: {
    nodeId: 'cloud-primary',
    alias: 'cloud',
    automation: {
      enabled: true,
      assistant: { enabled: true, brain: fakeBrainConfig(), memory: { enabled: false }, voice: { enabled: true, apiKeys: ['env:TEST_TOKEN'] } },
    },
    shell: { enabled: true, grants: [{ from: 'cloud-primary/*', unixUser: userInfo().username, modes: ['exec'] }] },
  },
  ports: [provide($assistantBrain, brain)],
})
const log = new TranscriptLog({ stateDir: mesh.config.stateDir, nodeId: mesh.config.nodeId, store: mesh.store })
const recording = (name) => JSON.parse(readFileSync(join(repo, `tests/fixtures/real/t3/${name}.json`), 'utf8'))
const activity = async (name) => (await replayT3Activity(recording(name).records[0])).rows
const seed = (prompt, state, rows, { reply, note, approval } = {}) => {
  const id = randomUUID()
  const status = {
    state: `TASK_STATE_${state}`,
    timestamp: new Date().toISOString(),
    ...(note ? { message: { role: 'ROLE_AGENT', parts: [{ text: note }] } } : {}),
  }
  const task = {
    id,
    contextId: randomUUID(),
    status,
    history: [{ role: 'ROLE_USER', parts: [{ text: prompt }] }],
    ...(reply ? { artifacts: [{ name: 'reply', parts: [{ text: reply }] }] } : {}),
    ...(approval ? { metadata: { approval } } : {}),
  }
  mesh.store.createTask({ task, agent: 'one', owner: 'operator', binding: randomUUID() })
  // 录制里的时刻是回放时钟，换成从现在往前每步 1 秒
  const start = Date.now() - rows.length * 1000
  for (const [i, { seq: _, ...row }] of rows.entries()) log.append(id, { ...row, ts: start + i * 1000 })
  return id
}
const lastText = (rows) => rows.findLast((row) => row.display?.cat === 'assistant')?.display.text
const brief = `目标：核对控制台会话展示。\n\n${Array.from({ length: 16 }, (_, i) => `${i + 1}. 第 ${i + 1} 项检查说明`).join('\n')}`
const tools = await activity('activity-codex-tools')
const mixed = await activity('activity-acp-tools')
const cancel = await activity('activity-claude-cancel')
const plain = (await replay(recording('plain-16fe3a01'))).rows
const tasks = {
  completed: seed(brief, 'COMPLETED', tools, { reply: lastText(tools) }),
  mixed: seed('按顺序调用几种工具并汇总', 'COMPLETED', mixed, { reply: lastText(mixed) }),
  plain: seed('直接回答一个问题', 'COMPLETED', plain, { reply: lastText(plain) }),
  canceled: seed('等待提问后取消', 'CANCELED', cancel, { note: '发起方取消了任务' }),
  failed: seed('会失败的任务', 'FAILED', tools.filter((row) => row.type !== 'turn/end').slice(0, 8), { note: '宿主进程中途退出' }),
  asking: seed('整理这一版的发布说明', 'INPUT_REQUIRED', mixed.filter((row) => row.type !== 'turn/end').slice(0, 6), {
    note: '发布说明写给谁看？\n1. **用户**：只写看得见的变化\n2. 开发者：带上接口变化',
  }),
  approving: seed('清理构建缓存后重新构建', 'AUTH_REQUIRED', tools.filter((row) => row.type !== 'turn/end').slice(0, 6), {
    note: 'Allow Bash for this operation?',
    approval: {
      kind: 'one.tool',
      message: 'Allow Bash for this operation?',
      resource: {
        type: 'tool-call',
        id: 'call-1',
        tool: 'Bash',
        input: {
          command: 'cd ~/Developments/agent-mesh && rm -rf node_modules/.cache && npm run build',
          description: '清掉构建缓存后重新构建',
          timeout: 120000,
        },
      },
      risk: { level: 'unknown', description: 'Native tool permission request' },
      grant: { scope: 'once' },
      expiresAt: Date.now() + 600000,
    },
  }),
  working: seed('执行中的任务', 'WORKING', tools.filter((row) => row.type !== 'turn/end').slice(0, 9)),
}

// 助理派发的任务：各种结局各一件，详情页的摘要、结论、进展和任务内容都有得看
const minutesAgo = (n) => Date.now() - n * 60000
const work = (title, state, minutes, timeline, { to = 'cloud-primary/one', taskId, ...rest } = {}) => {
  const id = randomUUID()
  mesh.store.put('assistant-works', id, {
    id,
    title,
    brief,
    origin: 'user',
    delegationRef: '',
    conversation: '',
    to,
    state,
    createdAt: minutesAgo(minutes),
    updatedAt: minutesAgo(minutes - timeline.length),
    timeline: timeline.map((text, i) => ({ at: minutesAgo(minutes - i - 1), text })),
    wakeCount: 0,
    events: [],
    ...(taskId ? { taskId } : {}),
    ...rest,
  })
  return id
}
const quota = 'coder failed: Quota exceeded: 429 额度已用尽，请到 https://example.com/usage 查看'
const works = {
  done: work(
    '核对控制台会话展示',
    'done',
    300,
    [
      `用户答复：${brief} → 去办`,
      '已派发',
      '等待用户答复',
      '用户答复：两种写法选哪一种？\n1. **表格**\n2. 列表 → 列表',
      `续派：再核对一遍手机宽度，重点看 \`390px\`。\n${brief}`,
      '16 项都通过，手机宽度没有横向滚动。',
    ],
    {
      taskId: tasks.completed,
      conclusion:
        '## 结果\n16 项都通过，没有改动代码。\n\n| 项目 | 桌面 | 手机 |\n| --- | --- | --- |\n| 会话 | 通过 | 通过 |\n| 抽屉 | 通过 | 通过 |\n\n- 报告在 `docs/report.md`\n- 下一步：**不需要**处理\n\n结论：16 项都通过，手机宽度没有横向滚动。',
    },
  ),
  failed: work('查一下今天的用量', 'failed', 200, ['已派发', quota.slice(0, 120)], { to: 'mac-primary/coder', taskId: tasks.failed, conclusion: quota }),
  canceled: work('等提问后取消的任务', 'canceled', 120, ['已派发', '已请求停止', '已放弃'], { to: 'laptop-primary/dsh', taskId: tasks.canceled }),
  rechecking: work('等构建完成', 'rechecking', 60, ['已派发', '构建已经开始', '23:05 复查：看构建有没有成功，失败就把日志最后 `20` 行带回来'], {
    taskId: tasks.plain,
    conclusion: '构建已经开始，预计半小时。',
    recheck: { at: minutesAgo(-120), text: '看构建有没有成功，失败就把日志最后 `20` 行带回来' },
  }),
}

// 一张等用户决定的卡，浮在对话上面
const proposal = randomUUID()
mesh.store.put('assistant-actions', proposal, {
  id: proposal,
  kind: 'proposal',
  title: '排查早上 8 点的用量查询',
  brief: '',
  createdAt: minutesAgo(20),
  questions: [
    {
      id: 'decision',
      kind: 'single',
      prompt:
        '用量查询连续两天在早上 8 点超时，其他时间都正常。\n\n1. 只读，不改脚本\n2. 对比 8 点和 22 点两次的日志，找出慢在哪一步\n3. 给出原因和改法，由你决定改不改',
      options: ['去办', '不办'].map((label) => ({ id: label, label })),
    },
  ],
})

// 远程执行：各种结局和卡片形态都有，时间从现在往前排
const audit = new ShellAuditLog({ stateDir: mesh.config.stateDir })
const iso = (at) => new Date(at).toISOString()
const [push, pull] = ['push', 'pull'].map((direction) => ({
  direction,
  localPath: '/tmp/report.tgz',
  remotePath: '/tmp/build/report.tgz',
  bytes: 3145745,
  outcome: 'ok',
}))
/** 一条共用连接上的操作，每 15 秒一件；step 写命令，或者写和默认不同的字段。 */
const connection = (from, node, unixUser, minutes, steps) => {
  const id = `lease-${randomUUID()}`
  const [direction, start] = [node === 'cloud-primary' ? 'in' : 'out', minutesAgo(minutes)]
  const target = { nodeId: node, unixUser, mode: 'exec' }
  const record = (at, event) => audit.append({ at: iso(at), direction, from, unixUser, target, ...event })
  record(start - 3200, { event: 'certify', sessionId: id })
  for (const [i, step] of steps.entries()) {
    const { ms = 380 + i * 40, transfer, ...rest } = typeof step === 'string' ? { command: step } : step
    const at = start + i * 15000
    const common = { sessionId: `${id}~${i + 1}`, startedAt: iso(at), endedAt: iso(at + ms), durationMs: ms }
    const timings = { keygenMs: i ? 0 : 14, certifyMs: i ? 0 : 860, masterMs: i ? 0 : 2300, sshMs: ms, totalMs: ms + (i ? 0 : 3174), reused: i > 0 }
    if (transfer) record(at + ms, { event: 'transfer', transferId: randomUUID(), node, ...common, ...transfer })
    else record(at + ms, { event: 'exec-finished', ...common, timings, remoteExitCode: 0, exitReason: 'exited', bytesOut: 640, bytesErr: 0, ...rest })
  }
  return { id, record }
}
connection('cloud-primary/claude', 'laptop-primary', 'dev', 90, [
  'cd ~/Developments/agent-mesh && git fetch -q origin && git log --oneline -3',
  { command: 'npm ci', ms: 21400, bytesOut: 5120 },
  'npm run build',
  { command: 'npm run check', remoteExitCode: 1, bytesErr: 2048 },
  { command: 'npm test', ms: 600000, remoteExitCode: null, exitReason: 'timeout', bytesOut: 65536 },
  { transfer: push, ms: 2100 },
  { command: 'tail -f build.log', ms: 42000, remoteExitCode: null, exitReason: 'disconnected' },
  'tail -20 build.log',
  { command: `python3 - <<'EOF'\nimport json\nfor line in open('build.log'):\n    print(json.dumps(line.strip()))\nEOF`, bytesOut: 9216 },
  { transfer: pull, ms: 1800 },
  'git status --short',
  'uptime',
])
for (const minutes of [200, 170, 140]) connection('mac-primary/dsh', 'cloud-primary', 'root', minutes, ['systemctl is-active agent-mesh.service'])
const refused = connection('cloud-primary/coder', 'mac-primary', 'demo', 30, [])
refused.record(minutesAgo(29), {
  event: 'lease-end',
  sessionId: refused.id,
  reason: 'master-failed',
  error: 'ssh: connect to host 100.64.0.9 port 36999: Operation timed out',
})
const terminal = { sessionId: `shl-${randomUUID()}`, startedAt: iso(minutesAgo(50)) }
const remoteOperator = connection('mac-primary/@operator', 'cloud-primary', 'root', 50, [])
remoteOperator.record(minutesAgo(50), { event: 'session-start', ...terminal })
remoteOperator.record(minutesAgo(38), { event: 'session-end', ...terminal, exitCode: 0, exitReason: 'exited', endedAt: iso(minutesAgo(38)) })
audit.append({
  at: iso(minutesAgo(12)),
  event: 'deny',
  direction: 'in',
  from: 'laptop-primary/dsh',
  target: { nodeId: 'cloud-primary', mode: 'exec' },
  reason: 'not-granted',
})

const operator = { id: 'operator', operator: true, deliveryMode: 'manual-inbox' }
const here = (command) => mesh.host.command(operator, 'shell.exec', { to: 'cloud-primary', command, timeoutMs: 600000 })
await here('uname -sm; uptime')
await here('ls /nonexistent')
here('echo 开始; sleep 600').catch(() => {})
const say = (text) => mesh.host.command(operator, 'assistant.turn', { text })
await say('你好')

// 会话附件：收到的图片、语音和文件，助理发出的图片，过期的，和一张读得到但显示不了的图
const { mediaDir } = channelPaths(mesh.config.stateDir, 'feishu')
const kept = (name, data) => {
  const path = join(privateDir(join(mediaDir, '2026-12-25')), name)
  writeFileSync(path, data)
  return path
}
const fixture = (name) => readFileSync(join(repo, 'tests/fixtures/channels', name))
const photo = (id) => ({ id, kind: 'image', name: '图片.jpg', path: kept(`${id}.jpg`, fixture('photo.jpg')) })
const voice = (id) => ({ id, kind: 'audio', name: '语音.ogg', seconds: 3, path: kept(`${id}.ogg`, fixture('voice.ogg')) })
const paper = (id, name) => ({ id, kind: 'file', name, size: 48213, path: kept(`${id}-${name}`, '示例文件\n'.repeat(3000)) })
const gone = (file) => ({ ...file, path: `${file.path}.gone` })
const exchange = (minutes, input, reply, extra) => ({
  id: randomUUID(),
  origin: 'user',
  at: minutesAgo(minutes),
  input,
  reply,
  quiet: false,
  channel: { kind: 'feishu', ref: 'preview' },
  ...extra,
})
await until(async () => mesh.store.get('assistant-conversations', 'main')?.turns.length)
const main = mesh.store.get('assistant-conversations', 'main')
mesh.store.put('assistant-conversations', 'main', {
  ...main,
  turns: [
    exchange(60 * 24 * 40, '上个月的照片和说明', '收到，都存好了。', { files: [gone(photo('a1')), gone(paper('a2', '说明.docx'))] }),
    exchange(60 * 24 * 40 - 9, '[语音转写] 明天下午把车开去保养', '记下了。', { files: [gone(voice('a3'))] }),
    exchange(50, '这张拍得怎么样', '远处的山分了三层，落日的位置刚好。', { files: [photo('b1'), paper('b5', '拍摄说明.pdf')] }),
    exchange(40, '再看看这几张', '第三张没能打开。', {
      files: [photo('b2'), photo('b3'), { ...photo('b4'), path: kept('b4.png', Buffer.from('89504e470d0a1a0a00', 'hex')) }],
    }),
    exchange(30, '[语音转写] 把刚才那张发我，再看看这份合同', '发你了，合同我也看了，没有问题。', {
      files: [voice('c1'), paper('c2', '房屋租赁合同（2027 年续签版）.pdf'), paper('c3', '费用明细.xlsx')],
      sent: [photo('c4'), paper('c5', '合同要点.txt')],
    }),
    ...main.turns,
  ],
})

// 待办有过期的、今天的、以后的（多到总览列不下）和办完的，便签有长期、限期和删掉的
const memo = (kind, args) => mesh.host.command(operator, 'assistant.memo', { kind, ...args })
const beijing = (days) => iso(Date.now() + days * 86400000 + 8 * 3600000).slice(0, 10)
await memo('todo', { title: '给设计稿定稿', due_at: `${beijing(0)} 23:59`, urgency: 'urgent' })
const overdue = mesh.store.get('assistant-todos', (await memo('todo', { title: '交水电费' })).id)
mesh.store.put('assistant-todos', overdue.id, { ...overdue, dueAt: iso(minutesAgo(1500)) })
for (const [i, title] of ['续期域名', '检查备份能不能还原', '整理下个版本的范围', '回复体检预约', '换路由器密码', '订年会场地'].entries())
  await memo('todo', { title, detail: '办之前先看上次的记录', due_at: `${beijing(i + 3)} 18:00`, remind_at: `${beijing(i + 2)} 09:00` })
const finished = await memo('todo', { title: '寄出合同' })
await memo('todo', { id: finished.id, status: 'done' })
await memo('note', { title: '停车位在地下二层', detail: 'B2-117，靠近 **3 号电梯**' })
await memo('note', { title: '打印机密码在抽屉里' })
await memo('note', { title: '备用钥匙放在书柜', detail: '第二层左边' })
await memo('note', { title: '这周用备用会议室', detail: '原来的在装修', expires_at: `${beijing(3)} 23:59` })
const dropped = await memo('note', { title: '旧的门禁说明' })
await memo('note', { id: dropped.id, status: 'removed' })

// 定时任务一个正常、一个刚失败过，都停着不会真的执行；收件箱四条未读
const daily = 'DTSTART;TZID=Asia/Shanghai:20261110T080000\nRRULE:FREQ=DAILY;BYHOUR=8;BYMINUTE=0'
const program = (id, title) => ({
  id,
  title,
  rrule: daily,
  enabled: false,
  kind: 'program',
  run: { node: 'cloud', command: 'true' },
  deliver: { channels: ['inbox'] },
})
await mesh.host.command(operator, 'job.set', { jobs: [program('usage-report', '每天的用量报告'), program('disk-check', '磁盘检查')], note: '样本' })
const failedAt = iso(minutesAgo(45))
mesh.store.put('automation-runs', `usage-report:${failedAt}`, {
  runId: `usage-report:${failedAt}`,
  jobId: 'usage-report',
  jobVersion: 1,
  slot: failedAt,
  trigger: 'schedule',
  status: 'failed',
  createdAt: failedAt,
  startedAt: failedAt,
  finishedAt: iso(minutesAgo(44)),
  attempts: [],
  reason: '查询超时',
  // 个人对话没发出去，退到群里
  delivery: { complete: true, channels: { direct: 'failed', feishu: 'sent', inbox: 'delivered' } },
})
for (const [source, title, text] of [
  ['每日 AI 资讯', '今天的 AI 资讯', '一共 8 条，**3 条**和 Agent 有关。'],
  ['备份', '昨晚的备份完成', '用了 12 秒。'],
  ['论坛热帖', '今天的热帖', '一共 5 条。'],
  ['邮箱', '两封邮件要回', '都不急。'],
])
  await mesh.host.command(operator, 'notice.post', { source, title, text })
// 一通已经挂断的电话，助理看过记录，没有要补充的
const { callId } = await mesh.host.command(operator, 'assistant.voice.open', {})
await mesh.host.command(operator, 'assistant.voice.record', {
  callId,
  startedAt: iso(minutesAgo(3)),
  endedAt: iso(minutesAgo(1)),
  endReason: 'hangup',
  turns: [
    { role: 'user', text: '明天上海天气怎么样？' },
    { role: 'assistant', text: '多云转小雨，出门带伞。' },
  ],
  tools: [],
  works: [],
})
await say('看看现在的安排，把发布说明记成待办')
await wait(800)
await say('再核对一遍，处理中')

// 启动时会把查不到执行方的任务改成结果未知，进行中的等那一次过去再放
for (const [i, title] of ['整理这周的会议纪要', '比较三家云服务的价格', '把照片按月份归档'].entries())
  work(title, 'running', 30 + i * 25, ['已派发'], { to: 'laptop-primary/coder', delegationRef: `delegation:preview-${i}` })
// 隔离环境不连外网，点电话图标只会看到接不通
globalThis.WebSocket = class {
  constructor() {
    throw new Error('隔离环境不能真的打电话')
  }
}
const consolePage = await serveWebConsole({ config: mesh.config, port: Number(values.port), socket: mesh.socket })
console.log(JSON.stringify({ ready: true, url: consolePage.url, tasks, works }))
const stop = async () => {
  await consolePage.close()
  await mesh.close()
  process.exit(0)
}
process.once('SIGINT', stop)
process.once('SIGTERM', stop)
