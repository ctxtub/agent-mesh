import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { commandRequestTimeout, SHELL_TOOL_METHODS, sessionTools, TOOLS } from '@agent-mesh/contracts/commands'
import { createBridgeCommand } from '../apps/cli/lib/session.js'
import { serveMcp } from '../packages/transport/transport-mcp/lib/index.js'
import { keygenAvailable } from './helpers/keygen.mjs'
import { hostPlugins, link, node, operator, tmpRoot, until } from './helpers.mjs'

// MCP stdio 协议面契约：真实子进程 node bin/agent-mesh.mjs mcp，按行 JSON-RPC 驱动。
// 冻结语义：initialize 会话协商、tools/list 含 22 个非 shell 产品工具（shellExec:true 时加 2 个 shell 工具共 24 个）、未知方法 -32601
// （JSON-RPC 方法面）与未知工具 -32602 Unknown tool（tools/call 参数面）是两类
// 不同错误码；agent_mesh_skill_read 的 ref/name 为等价别名，同传 ref 优先。
const cli = fileURLToPath(new URL('../bin/agent-mesh.mjs', import.meta.url))
const pkgVersion = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version
const toolNames = JSON.parse(readFileSync(new URL('../tools.json', import.meta.url), 'utf8')).map((t) => t.name)
const shellToolNames = new Set(TOOLS.filter((t) => SHELL_TOOL_METHODS.includes(t.method)).map((t) => t.name))

test('commandRequestTimeout：按执行/等待参数计算 IPC 超时并忽略无效值；传文件没写时限时按它默认的 10 分钟算', () => {
  assert.equal(commandRequestTimeout('shell.exec', {}), 95000)
  assert.equal(commandRequestTimeout('shell.exec', { timeoutMs: 600000 }), 635000)
  assert.equal(commandRequestTimeout('shell.transfer', { timeoutMs: 3600000 }), 3635000)
  assert.equal(commandRequestTimeout('shell.transfer', { timeoutMs: 30000 }), 95000)
  assert.equal(commandRequestTimeout('shell.transfer', {}), 635000)
  assert.equal(commandRequestTimeout('task.wait', { waitMs: 240000 }), 275000)
  assert.equal(commandRequestTimeout('task.wait', { timeoutMs: 120000, waitMs: 240000 }), 275000)
  for (const args of [
    { timeoutMs: -1, waitMs: -2 },
    { timeoutMs: '300000', waitMs: null },
    { timeoutMs: NaN, waitMs: undefined },
  ])
    assert.equal(commandRequestTimeout('shell.exec', args), 95000)
})

test('MCP stdio：initialize/tools、错误码分层与读工具 ref 等价别名', async (t) => {
  const root = tmpRoot('mesh-mcp-init-')
  const n = await node(t, { root, agents: { one: { hostFile: join(root, 'one-host.json') } } })
  // 种子数据经 operator 命令面直接落库，MCP 会话内只调只读工具。
  await n.host.command(operator, 'skill.update', { name: 'mcp-skill', description: 'MCP 复核技能', text: '# MCP Skill\n正文' })

  const hostFile = n.config.agents.one.hostFile
  const p = spawn(process.execPath, [cli, 'mcp', '--host-file', hostFile], {
    env: { ...process.env, MESH_SOCKET: n.socket, AGENT_MESH_HOST_FILE: hostFile },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  t.after(() => p.kill())
  let buffer = '',
    stderr = ''
  const replies = new Map()
  p.stderr.on('data', (b) => (stderr += b))
  p.stdout.on('data', (b) => {
    buffer += b
    for (;;) {
      const i = buffer.indexOf('\n')
      if (i < 0) break
      const r = JSON.parse(buffer.slice(0, i))
      buffer = buffer.slice(i + 1)
      replies.set(r.id, r)
    }
  })
  const send = (id, method, params = {}) => p.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...(id === undefined ? {} : { id }), method, params })}\n`)
  const reply = async (id) => await until(() => replies.get(id), 10000)
  const call = (id, name, args) => send(id, 'tools/call', { name, arguments: args })

  // initialize：协议版本与 serverInfo 随包版本走
  send(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } })
  const init = (await reply(1)).result
  assert.equal(init.protocolVersion, '2025-06-18')
  assert.equal(init.serverInfo.name, 'agent-mesh')
  assert.equal(init.serverInfo.version, pkgVersion)
  assert.match(init.instructions, /agent_mesh_skill_read/)

  // 未补 notifications/initialized 的业务调用一律 -32602
  call(2, 'agent_mesh_agents_list', {})
  const early = await reply(2)
  assert.equal(early.error.code, -32602)
  assert.equal(early.error.message, 'MCP initialization is not complete')
  send(undefined, 'notifications/initialized')

  // tools/list 恰好 22 个非 shell 产品工具：未开启 shellExec 的会话看不到 shell 工具，
  // 可见集仍是 tools.json/TOOLS 契约全集减去 SHELL_TOOL_METHODS 的精确相等。
  send(3, 'tools/list')
  const listed = (await reply(3)).result.tools
  assert.equal(listed.length, 22)
  const visible = (t) => !shellToolNames.has(t)
  assert.deepEqual(new Set(listed.map((x) => x.name)), new Set(toolNames.filter(visible)))
  assert.deepEqual(new Set(listed.map((x) => x.name)), new Set(TOOLS.map((x) => x.name).filter(visible)))
  // 只读标注给宿主看，守护自己的方法名不外传。
  assert.deepEqual(
    listed
      .filter((x) => x.annotations?.readOnlyHint)
      .map((x) => x.name.replace('agent_mesh_', ''))
      .sort(),
    [
      'agents_list',
      'dispatch_policy',
      'mcp_list',
      'mcp_read',
      'models_list',
      'settings_read',
      'skill_list',
      'skill_read',
      'task_get',
      'task_list',
      'task_wait',
    ],
  )
  assert.ok(listed.every((x) => !('method' in x)))

  // 未实现的方法面 → -32601 Method not found（不是 -32602）
  send(4, 'resources/list')
  const missing = await reply(4)
  assert.equal(missing.error.code, -32601)
  assert.match(missing.error.message, /Method not found/)

  // tools/call 内的未知工具名 → -32602 Unknown tool（参数面语义不变）
  call(5, 'agent_mesh_does_not_exist', {})
  const unknown = await reply(5)
  assert.equal(unknown.error.code, -32602)
  assert.match(unknown.error.message, /Unknown tool/)

  // skill_read：ref（node:skl_<name>）与 name（技能包名）等价，返回逐字一致
  call(10, 'agent_mesh_skill_list', {})
  const skillItem = (await reply(10)).result.structuredContent.items.find((i) => i.name === 'mcp-skill')
  assert.ok(skillItem.ref)
  call(11, 'agent_mesh_skill_read', { ref: skillItem.ref })
  call(12, 'agent_mesh_skill_read', { name: skillItem.name })
  const bySkillRef = (await reply(11)).result,
    bySkillName = (await reply(12)).result
  assert.equal(bySkillRef.isError, undefined, stderr)
  assert.equal(bySkillName.isError, undefined, stderr)
  assert.deepEqual(bySkillName.structuredContent, bySkillRef.structuredContent)
  assert.ok(bySkillRef.structuredContent.skillMd.includes('# MCP Skill'))

  // ref 与别名 name 都缺仍是 Missing ref（isError 结果面，文案不变）
  call(13, 'agent_mesh_skill_read', {})
  const missingRef = (await reply(13)).result
  assert.equal(missingRef.isError, true)
  assert.match(missingRef.content[0].text, /Missing ref/)

  call(14, 'agent_mesh_dispatch_policy', {})
  const policy = (await reply(14)).result
  assert.equal(policy.isError, undefined)
  assert.deepEqual(policy.structuredContent.rules, [])
  assert.deepEqual(Object.keys(policy.structuredContent).sort(), [
    'agents',
    'exclude',
    'models',
    'nodes',
    'preference',
    'rules',
    'skills',
    'source',
    'syncedAt',
    'updatedAt',
    'version',
  ])

  p.stdin.end()
})

// 暴露门禁：agent_mesh_shell_exec 只在 agents.<id>.shellExec===true 的
// 会话进 tools/list；未开启会话按既有 Unknown tool 语义拒绝（-32602，钉死此形态）。
const mcpSession = async (t, n) => {
  const hostFile = n.config.agents.one.hostFile
  const p = spawn(process.execPath, [cli, 'mcp', '--host-file', hostFile], {
    env: { ...process.env, MESH_SOCKET: n.socket, AGENT_MESH_HOST_FILE: hostFile },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  t.after(() => p.kill())
  let buffer = '',
    stderr = ''
  const replies = new Map()
  p.stderr.on('data', (b) => (stderr += b))
  p.stdout.on('data', (b) => {
    buffer += b
    for (;;) {
      const i = buffer.indexOf('\n')
      if (i < 0) break
      const r = JSON.parse(buffer.slice(0, i))
      buffer = buffer.slice(i + 1)
      replies.set(r.id, r)
    }
  })
  const send = (id, method, params = {}) => p.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...(id === undefined ? {} : { id }), method, params })}\n`)
  const reply = async (id) => await until(() => replies.get(id), 10000)
  send(1, 'initialize')
  assert.equal((await reply(1)).result.serverInfo.name, 'agent-mesh')
  send(undefined, 'notifications/initialized')
  return { p, send, reply, stderr: () => stderr }
}

for (const shellExec of [false, true])
  test(`MCP caller：列出提问工具但不授予执行权限（shellExec=${shellExec}）`, async (t) => {
    const mesh = await node(t, { plugins: hostPlugins, agents: { one: { plugin: 'caller', connector: 'agent-mesh-mcp', shellExec } } })
    const { p, send, reply } = await mcpSession(t, mesh)
    send(2, 'tools/list')
    const listed = (await reply(2)).result.tools
    const expected = toolNames.filter((name) => shellExec || !shellToolNames.has(name))
    assert.deepEqual(
      listed.map((tool) => tool.name),
      [...expected, 'agent_mesh_request_input'],
    )
    send(3, 'tools/call', { name: 'agent_mesh_request_input', arguments: { question: '确认？' } })
    const result = (await reply(3)).result
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /requires the active inbound turn/)
    p.stdin.end()
  })

test('MCP stdio：未开启 shellExec 的会话不暴露 shell 类工具，调用按 Unknown tool 拒绝', async (t) => {
  const root = tmpRoot('mesh-mcp-noshell-')
  const n = await node(t, { root, agents: { one: { hostFile: join(root, 'one-host.json') } } })
  const { p, send, reply, stderr } = await mcpSession(t, n)
  send(2, 'tools/list')
  const listed = (await reply(2)).result.tools
  assert.equal(listed.length, 22, '未开启会话的 tools/list 仍是 22 个非 shell 产品工具')
  assert.equal(
    listed.some((x) => x.name === 'agent_mesh_shell_exec'),
    false,
  )
  assert.equal(
    listed.some((x) => x.name === 'agent_mesh_shell_transfer'),
    false,
  )
  send(3, 'tools/call', { name: 'agent_mesh_shell_exec', arguments: { to: 'x', command: 'id' } })
  const denied = await reply(3)
  assert.equal(denied.error.code, -32602, stderr())
  assert.match(denied.error.message, /Unknown tool/)
  send(4, 'tools/call', { name: 'agent_mesh_shell_transfer', arguments: { to: 'x', direction: 'push', local: '/tmp/a', remote: '/tmp/b' } })
  const deniedTransfer = await reply(4)
  assert.equal(deniedTransfer.error.code, -32602, stderr())
  assert.match(deniedTransfer.error.message, /Unknown tool/)
  p.stdin.end()
})

test('MCP stdio：shellExec:true 的会话可见 shell_exec 与 shell_transfer 且参数有界校验生效', async (t) => {
  const root = tmpRoot('mesh-mcp-shell-')
  const n = await node(t, { root, agents: { one: { plugin: 'fake', cwd: process.cwd(), shellExec: true, hostFile: join(root, 'one-host.json') } } })
  const { p, send, reply, stderr } = await mcpSession(t, n)
  send(2, 'tools/list')
  const listed = (await reply(2)).result.tools
  assert.equal(listed.length, 24, stderr())
  const def = listed.find((x) => x.name === 'agent_mesh_shell_exec')
  assert.ok(def, '开启会话的 tools/list 必须含 agent_mesh_shell_exec')
  assert.deepEqual(def.inputSchema.required, ['to', 'command'])
  const transferDef = listed.find((x) => x.name === 'agent_mesh_shell_transfer')
  assert.ok(transferDef, '开启会话的 tools/list 必须含 agent_mesh_shell_transfer')
  assert.deepEqual(transferDef.inputSchema.required, ['to', 'direction', 'local', 'remote'])
  assert.deepEqual(transferDef.inputSchema.properties.direction.enum, ['push', 'pull'])
  // 缺必填 → -32602 语义（isError 结果面，文案为 Missing <key>）。
  send(3, 'tools/call', { name: 'agent_mesh_shell_exec', arguments: { to: 'x' } })
  const missing = (await reply(3)).result
  assert.equal(missing.isError, true, stderr())
  assert.match(missing.content[0].text, /Missing command/)
  // timeoutMs 越界钉死 1000..600000 有界上限（下限与上限各探一针）。
  send(4, 'tools/call', { name: 'agent_mesh_shell_exec', arguments: { to: 'x', command: 'id', timeoutMs: 600001 } })
  send(5, 'tools/call', { name: 'agent_mesh_shell_exec', arguments: { to: 'x', command: 'id', timeoutMs: 999 } })
  const over = (await reply(4)).result,
    under = (await reply(5)).result
  assert.equal(over.isError, true, stderr())
  assert.equal(under.isError, true, stderr())
  assert.equal(over.content[0].text, 'integer must be 1000..600000')
  assert.equal(under.content[0].text, 'integer must be 1000..600000')

  // agent_mesh_shell_transfer 参数校验：缺 direction、direction 非法值、多余键 foo、timeoutMs 越界（1000..3600000）
  send(6, 'tools/call', { name: 'agent_mesh_shell_transfer', arguments: { to: 'x', local: '/tmp/a', remote: '/tmp/b' } })
  send(7, 'tools/call', { name: 'agent_mesh_shell_transfer', arguments: { to: 'x', direction: 'copy', local: '/tmp/a', remote: '/tmp/b' } })
  send(8, 'tools/call', { name: 'agent_mesh_shell_transfer', arguments: { to: 'x', direction: 'push', local: '/tmp/a', remote: '/tmp/b', foo: 1 } })
  send(9, 'tools/call', { name: 'agent_mesh_shell_transfer', arguments: { to: 'x', direction: 'push', local: '/tmp/a', remote: '/tmp/b', timeoutMs: 3600001 } })
  send(10, 'tools/call', { name: 'agent_mesh_shell_transfer', arguments: { to: 'x', direction: 'push', local: '/tmp/a', remote: '/tmp/b', timeoutMs: 999 } })
  const tMissing = (await reply(6)).result
  const tBadDir = (await reply(7)).result
  const tExtra = (await reply(8)).result
  const tOver = (await reply(9)).result
  const tUnder = (await reply(10)).result
  for (const res of [tMissing, tBadDir, tExtra, tOver, tUnder]) assert.equal(res.isError, true, stderr())
  assert.match(tMissing.content[0].text, /Missing direction/)
  assert.match(tBadDir.content[0].text, /direction must be push or pull/)
  assert.match(tExtra.content[0].text, /Unknown argument foo/)
  assert.equal(tOver.content[0].text, 'integer must be 1000..3600000')
  assert.equal(tUnder.content[0].text, 'integer must be 1000..3600000')

  // 同时在命令分发层确认以上 4 类非法参数均抛出 -32602
  for (const badArgs of [
    { to: 'x', local: '/tmp/a', remote: '/tmp/b' },
    { to: 'x', direction: 'copy', local: '/tmp/a', remote: '/tmp/b' },
    { to: 'x', direction: 'push', local: '/tmp/a', remote: '/tmp/b', foo: 1 },
    { to: 'x', direction: 'push', local: '/tmp/a', remote: '/tmp/b', timeoutMs: 3600001 },
  ]) {
    await assert.rejects(n.host.command(operator, 'shell.transfer', badArgs), { code: -32602 })
  }
  p.stdin.end()
})

const withKeygen = keygenAvailable() ? test : test.skip
// PATH 前置假 ssh：登录时（-M）建好控制套接字文件并保持运行，其余把最后一个参数（要执行的命令）在本机真跑。
const fakeSsh = () => {
  const bin = join(tmpRoot(), 'bin')
  mkdirSync(bin, { recursive: true })
  writeFileSync(
    join(bin, 'ssh'),
    `#!/bin/sh
for last; do :; done
case " $* " in
  *" -M "*) while [ "$1" != -S ]; do shift; done; : > "$2"; exec sleep 300 ;;
esac
exec sh -c "$last"
`,
  )
  chmodSync(join(bin, 'ssh'), 0o755)
  return bin
}
/** 命令结束后只剩保持着的连接。 */
const modes = async (n) => (await n.host.command(operator, 'shell.sessions', {})).sessions.map(({ mode }) => mode)
const withPath = async (bin, fn) => {
  const old = process.env.PATH
  process.env.PATH = `${bin}:${old}`
  try {
    return await fn()
  } finally {
    process.env.PATH = old
  }
}

withKeygen('MCP agent_mesh_shell_exec 端到端：fake ssh 真跑，远端非零退出码进结果而非 MCP 错误', async (t) => {
  const root = tmpRoot('a-')
  const a = await node(t, {
    root,
    agents: { one: { plugin: 'fake', cwd: process.cwd(), shellExec: true, hostFile: join(root, 'one-host.json') } },
    config: { nodeId: 'mac-primary', alias: 'mac' },
  })
  const b = await node(t, {
    config: {
      nodeId: 'cloud-primary',
      alias: 'cloud',
      peers: { 'mac-primary': { alias: 'mac', inboundSecretEnv: 'TEST_TOKEN' } },
      shell: { enabled: true, sshd: { host: '100.64.0.9', port: 2222 }, grants: [{ from: 'mac-primary/one', unixUser: 'root', modes: ['exec'] }] },
    },
  })
  link(a, 'cloud', b)
  const bin = fakeSsh()
  await withPath(bin, async () => {
    const { p, send, reply, stderr } = await mcpSession(t, a)
    send(2, 'tools/call', { name: 'agent_mesh_shell_exec', arguments: { to: 'cloud', command: 'printf hi; exit 42' } })
    const r = (await reply(2)).result
    assert.equal(r.isError, undefined, `远端 42 不得抛 MCP 错误: ${stderr()}`)
    assert.equal(r.structuredContent.exitCode, 42)
    assert.equal(r.structuredContent.stdout, 'hi')
    assert.match(r.structuredContent.sessionId, /^lease-.+~1$/)
    assert.ok(Number.isFinite(r.structuredContent.durationMs))
    assert.equal(r.structuredContent.exitReason, 'exited')
    const exited = new Promise((done) => p.once('exit', done))
    p.stdin.end()
    await exited
    assert.deepEqual(await modes(a), ['exec-lease'])
  })
})

withKeygen('MCP agent_mesh_shell_transfer 端到端：fake ssh push/pull 合成二进制文件且摘要字段齐全', async (t) => {
  const root = tmpRoot('a-')
  const a = await node(t, {
    root,
    agents: { one: { plugin: 'fake', cwd: process.cwd(), shellExec: true, hostFile: join(root, 'one-host.json') } },
    config: { nodeId: 'mac-primary', alias: 'mac' },
  })
  const b = await node(t, {
    config: {
      nodeId: 'cloud-primary',
      alias: 'cloud',
      peers: { 'mac-primary': { alias: 'mac', inboundSecretEnv: 'TEST_TOKEN' } },
      shell: { enabled: true, sshd: { host: '100.64.0.9', port: 2222 }, grants: [{ from: 'mac-primary/one', unixUser: 'root', modes: ['exec'] }] },
    },
  })
  link(a, 'cloud', b)
  const synthetic = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff]), Buffer.alloc(128 * 1024 + 13, 0xab)])
  const srcLocal = join(a.test.directory, 'src.bin')
  const remoteFile = join(a.test.directory, 'remote-dst.bin')
  const pulledLocal = join(a.test.directory, 'pulled.bin')
  writeFileSync(srcLocal, synthetic)
  const bin = fakeSsh()
  await withPath(bin, async () => {
    const { p, send, reply, stderr } = await mcpSession(t, a)
    send(2, 'tools/call', { name: 'agent_mesh_shell_transfer', arguments: { to: 'cloud', direction: 'push', local: srcLocal, remote: remoteFile } })
    const rPush = (await reply(2)).result
    assert.equal(rPush.isError, undefined, `push 不得抛 MCP 错误: ${stderr()}`)
    assert.match(rPush.structuredContent.transferId, /^xfr-/)
    assert.equal(rPush.structuredContent.direction, 'push')
    assert.equal(rPush.structuredContent.node, 'cloud-primary')
    assert.equal(rPush.structuredContent.localPath, srcLocal)
    assert.equal(rPush.structuredContent.remotePath, remoteFile)
    assert.equal(rPush.structuredContent.bytes, synthetic.length)
    assert.ok(Number.isFinite(rPush.structuredContent.durationMs))
    assert.deepEqual(readFileSync(remoteFile), synthetic)

    send(3, 'tools/call', { name: 'agent_mesh_shell_transfer', arguments: { to: 'cloud', direction: 'pull', local: pulledLocal, remote: remoteFile } })
    const rPull = (await reply(3)).result
    assert.equal(rPull.isError, undefined, `pull 不得抛 MCP 错误: ${stderr()}`)
    assert.match(rPull.structuredContent.transferId, /^xfr-/)
    assert.equal(rPull.structuredContent.direction, 'pull')
    assert.equal(rPull.structuredContent.node, 'cloud-primary')
    assert.equal(rPull.structuredContent.localPath, pulledLocal)
    assert.equal(rPull.structuredContent.remotePath, remoteFile)
    assert.equal(rPull.structuredContent.bytes, synthetic.length)
    assert.ok(Number.isFinite(rPull.structuredContent.durationMs))
    assert.deepEqual(readFileSync(pulledLocal), synthetic)

    const exited = new Promise((done) => p.once('exit', done))
    p.stdin.end()
    await exited
    assert.deepEqual(await modes(a), ['exec-lease'])
  })
})

test('MCP 请求预算与桥接层超时/取消透传（fake peer 断言）', async () => {
  const requests = []
  const currentPeer = {
    closed: false,
    request: async (method, params, timeoutMs, signal) => {
      requests.push({ method, params, timeoutMs, signal, aborted: signal?.aborted })
      if (params.method === 'session.info') return { tools: sessionTools({ shellExec: true, requestInput: false }) }
      if (signal) {
        signal.addEventListener('abort', () => {
          const req = requests.find((r) => r.signal === signal)
          if (req) req.aborted = true
        })
      }
      return { ok: true }
    },
  }

  const bridgeCommand = createBridgeCommand(async () => currentPeer, { role: 'operator' })

  const input = new PassThrough()
  const output = new PassThrough()
  const mcpPromise = serveMcp(bridgeCommand, input, output)

  input.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }) + '\n')
  input.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')

  // 1. task_send waitMs=300000 -> reqTimeout = max(0, 300000, 60000) + 35000 = 335000
  input.write(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'agent_mesh_task_send', arguments: { to: 'peer/one', text: 'hi', waitMs: 300000 } },
    }) + '\n',
  )

  // 2. shell_exec timeoutMs=120000 -> 155000
  input.write(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'agent_mesh_shell_exec', arguments: { to: 'peer', command: 'ls', timeoutMs: 120000 } },
    }) + '\n',
  )

  // 3. task_wait timeoutMs=600000 -> 635000
  input.write(
    JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'agent_mesh_task_wait', arguments: { ref: 'task:1', timeoutMs: 600000 } } }) +
      '\n',
  )

  // 4. 取消信号透传：发送 task_wait 并发出 notifications/cancelled
  input.write(
    JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'agent_mesh_task_wait', arguments: { ref: 'task:2', timeoutMs: 600000 } } }) +
      '\n',
  )
  input.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 5 } }) + '\n')

  const calls = () => requests.filter(({ params }) => params.method !== 'session.info')
  await until(() => calls().length >= 4, 5000)
  input.end()
  await mcpPromise

  // 工具清单按默认时限取
  assert.equal(requests[0].params.method, 'session.info')
  assert.equal(requests[0].timeoutMs, 70000)
  assert.deepEqual(
    calls().map(({ params, timeoutMs, aborted }) => [params.method, timeoutMs, aborted]),
    [
      ['task.send', 335000, false],
      ['shell.exec', 155000, false],
      ['task.wait', 635000, false],
      ['task.wait', 635000, true],
    ],
  )
})

test('工具清单每次向守护现取：守护升级后不用重启就能看到新工具，守护停着时用上一份', async () => {
  const tool = (name) => ({ name, method: name, description: name, inputSchema: { type: 'object', properties: {}, required: [], additionalProperties: false } })
  let session = { tools: [tool('one')], instructions: '说明' }
  const command = async (method) => {
    if (method !== 'session.info') return { ran: method }
    if (!session) throw new Error('IPC disconnected')
    return session
  }
  const input = new PassThrough()
  const output = new PassThrough()
  const replies = new Map()
  output.on('data', (chunk) => {
    for (const line of String(chunk).trim().split('\n')) replies.set(JSON.parse(line).id, JSON.parse(line))
  })
  const served = serveMcp(command, input, output)
  let id = 0
  const ask = async (method, params) => {
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params })}\n`)
    return until(() => replies.get(id), 5000)
  }
  assert.equal((await ask('initialize')).result.instructions, '说明')
  input.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`)
  const names = async () => (await ask('tools/list')).result.tools.map(({ name }) => name)
  assert.deepEqual(await names(), ['one'])

  session = { tools: [tool('two')] }
  assert.deepEqual(await names(), ['two'])
  assert.equal((await ask('tools/call', { name: 'one' })).error.message, 'Unknown tool')
  assert.deepEqual((await ask('tools/call', { name: 'two' })).result.structuredContent, { ran: 'two' })

  session = undefined
  assert.deepEqual(await names(), ['two'])
  // 旧版守护不给清单：有上一份就用上一份，没有就说明原因。
  session = { shellExec: true }
  assert.deepEqual(await names(), ['two'])
  input.end()
  await served

  const old = new PassThrough()
  const answer = new Promise((resolve) => output.once('data', (chunk) => resolve(JSON.parse(chunk))))
  const again = serveMcp(command, old, output)
  old.write(`${JSON.stringify({ jsonrpc: '2.0', id: 'old', method: 'initialize' })}\n`)
  assert.match((await answer).error.message, /daemon is older than this command/)
  old.end()
  await again
})

test('createBridgeCommand：host 角色透传与 p.closed 重连保持超时与信号', async () => {
  let openCount = 0
  const calls = []
  const makePeer = (closed = false) => ({
    closed,
    request: async (method, params, timeoutMs, signal) => {
      calls.push({ method, params, timeoutMs, signal })
      return { ok: true }
    },
  })

  let current = makePeer(true)
  const reopen = async () => {
    openCount++
    current = makePeer(false)
    return current
  }

  const bridgeHost = createBridgeCommand(async () => (current.closed ? reopen() : current), { role: 'host', agentId: 'host-1' })

  const ac = new AbortController()
  const res = await bridgeHost('task.wait', { ref: 'task:1' }, 630000, ac.signal)
  assert.deepEqual(res, { ok: true })
  assert.equal(openCount, 1, 'closed peer 触发了 reopen')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].method, 'host.command')
  assert.equal(calls[0].params.agentId, 'host-1')
  assert.equal(calls[0].params.method, 'task.wait')
  assert.equal(calls[0].timeoutMs, 630000)
  assert.equal(calls[0].signal, ac.signal)
})
