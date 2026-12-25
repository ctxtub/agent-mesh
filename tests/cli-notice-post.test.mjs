// provenance: synthetic — notice post 命令（--text / --text-file / stdin、--admin-file 门禁、幂等与冲突）；进程内调用 transport main（真实 IPC 连守护），不为参数解析拉起 CLI 子进程。
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { cliMain, node, operator } from './helpers.mjs'

test('CLI notice post（进程内）：走现有 operator IPC，支持 --text、--text-file 与 stdin，缺 --admin-file 报错', async (t) => {
  const mesh = await node(t, { config: { automation: { enabled: true, tickMs: 300000 } } })
  const adminFile = join(mesh.config.stateDir, 'operator.json')
  const hostFile = join(mesh.config.stateDir, 'one-host.json')
  // 守护地址来自 MESH_SOCKET 环境变量（未传 --socket 时的回落路径）。
  const previousSocket = process.env.MESH_SOCKET
  process.env.MESH_SOCKET = mesh.socket
  t.after(() => {
    if (previousSocket === undefined) delete process.env.MESH_SOCKET
    else process.env.MESH_SOCKET = previousSocket
  })
  const cli = (...args) => cliMain(['notice', 'post', ...args])

  // 缺 --admin-file 报错（不带凭据或只带 --host-file 都拒）。
  await assert.rejects(cli('--source', 's', '--title', 't', '--text', 'body'), /notice post requires --admin-file/)
  await assert.rejects(cli('--source', 's', '--title', 't', '--text', 'body', '--host-file', hostFile), /notice post requires --admin-file/)

  // 1. --text 写入并输出 JSON。
  const r1 = JSON.parse((await cli('--source', 'cron', '--title', '日报', '--text', '第一条正文', '--admin-file', adminFile)).stdout)
  assert.equal(r1.created, true)
  assert.match(r1.deliveryId, /^post:/)
  const n1 = await mesh.host.command(operator, 'notice.read', { id: r1.id })
  assert.equal(n1.text, '第一条正文')
  assert.equal(n1.format, 'plain')
  assert.equal(n1.urgency, 'normal')
  assert.deepEqual(n1.channels, { inbox: 'delivered' })

  // 2. --text-file + --urgency urgent + --markdown + --delivery-id：幂等与冲突。
  const file = join(mesh.test.directory, 'body.md')
  writeFileSync(file, '# 标题\n文件正文')
  const r2 = JSON.parse(
    (
      await cli(
        '--source',
        'gmail',
        '--title',
        '邮件汇总',
        '--text-file',
        file,
        '--urgency',
        'urgent',
        '--markdown',
        '--delivery-id',
        'cli-file-1',
        '--admin-file',
        adminFile,
      )
    ).stdout,
  )
  assert.equal(r2.created, true)
  assert.equal(r2.deliveryId, 'cli-file-1')
  const n2 = await mesh.host.command(operator, 'notice.read', { id: r2.id })
  assert.equal(n2.text, '# 标题\n文件正文')
  assert.equal(n2.format, 'markdown')
  assert.equal(n2.urgency, 'urgent')
  assert.deepEqual(n2.channels, { inbox: 'delivered' })

  // 同 deliveryId 同内容幂等。
  const r2Again = JSON.parse(
    (
      await cli(
        '--source',
        'gmail',
        '--title',
        '邮件汇总',
        '--text-file',
        file,
        '--urgency',
        'urgent',
        '--markdown',
        '--delivery-id',
        'cli-file-1',
        '--admin-file',
        adminFile,
      )
    ).stdout,
  )
  assert.deepEqual(r2Again, { id: r2.id, deliveryId: 'cli-file-1', created: false, channels: { inbox: 'delivered' } })

  // 同 deliveryId 不同内容冲突。
  await assert.rejects(
    cli('--source', 'gmail', '--title', '邮件汇总', '--text', '改了正文', '--urgency', 'urgent', '--delivery-id', 'cli-file-1', '--admin-file', adminFile),
    /delivery-id conflict/,
  )

  // 同时提供 --text 和 --text-file 报错。
  await assert.rejects(
    cli('--source', 'gmail', '--title', 't', '--text', 'a', '--text-file', file, '--admin-file', adminFile),
    /at most one of --text or --text-file/,
  )

  // --file 换成绝对路径记在通知上；同 deliveryId 换了文件算冲突。宿主读通知只看摘要，不含文件路径。
  const withFile = (path) =>
    cli('--source', 's', '--title', '周报', '--text', '见附件', '--file', path, '--delivery-id', 'cli-attach-1', '--admin-file', adminFile)
  const attached = JSON.parse((await withFile(relative(process.cwd(), file))).stdout)
  assert.deepEqual((await mesh.host.command(operator, 'notice.read', { id: attached.id })).files, [file])
  assert.equal('files' in JSON.parse((await cliMain(['notice', 'read', attached.id, '--host-file', hostFile])).stdout), false)
  await assert.rejects(withFile(`${file}.other`), /delivery-id conflict/)

  // 3. 正文走 stdin。
  const r3 = JSON.parse(
    (
      await cliMain(['notice', 'post', '--source', 'pipe', '--title', '标准输入', '--delivery-id', 'cli-stdin-1', '--admin-file', adminFile], {
        stdin: Readable.from(['来自 stdin 的正文\n第二行']),
      })
    ).stdout,
  )
  assert.equal(r3.created, true)
  assert.equal(r3.deliveryId, 'cli-stdin-1')
  const n3 = await mesh.host.command(operator, 'notice.read', { id: r3.id })
  assert.equal(n3.text, '来自 stdin 的正文\n第二行')
  assert.deepEqual(n3.channels, { inbox: 'delivered' })
})
