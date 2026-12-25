// provenance: synthetic — 手写的轮次和附件；验证附件清单、旧记录、路径不外露、取文件的边界和 HTTP 分段。
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createConnection, createServer as createNetServer } from 'node:net'
import { join } from 'node:path'
import test from 'node:test'
import { RpcPeer } from '@agent-mesh/infra/ipc'
import { MeshError } from '@agent-mesh/kernel/errors'
import { serveAssistantFile } from '@agent-mesh/sdk'
import { hidePaths, sentFiles, shownInput, turnFiles } from '../packages/assistant/assistant/lib/attachments.js'
import { publicFiles, readFilePiece, recordFile } from '../packages/assistant/assistant/lib/io/files.js'
import { publicTurn, said, turnImages } from '../packages/assistant/assistant/lib/turns.js'
import { tmpRoot } from './helpers.mjs'

const PNG = Buffer.from('89504e470d0a1a0a00000000', 'hex')
const channel = { kind: 'feishu', ref: 'chat', messageId: 'om_1' }

function media() {
  const stateDir = tmpRoot()
  const dir = join(stateDir, 'assistant', 'media', 'feishu', '2026-12-25')
  mkdirSync(dir, { recursive: true })
  const put = (name, data) => {
    writeFileSync(join(dir, name), data)
    return join(dir, name)
  }
  return { stateDir, dir, put }
}
const shown = (turn) => publicTurn({ id: 't', origin: 'user', at: 1, reply: '', quiet: false, ...turn }, {}, publicFiles)

test('图片、文件和语音记成同一种清单：页面拿到编号、类型、名字和大小，拿不到路径', () => {
  const f = media()
  const image = recordFile({ kind: 'image', name: '图片.png', path: f.put('om_1-1-image.png', PNG) })
  const doc = recordFile({ kind: 'file', name: '年 报.pdf', path: f.put('om_1-年 报.pdf', '%PDF') })
  const voice = recordFile({ kind: 'audio', name: '语音.ogg', path: f.put('om_1-voice.ogg', 'OggS'), seconds: 3 })
  const turn = {
    channel,
    input: `看这张\n[图片] ${image.path}\n再看文件\n[文件] 年 报.pdf ${doc.path}\n[语音转写] 你好`,
    files: [image, doc, voice],
  }
  const view = shown(turn)
  assert.equal(view.input, '看这张\n再看文件\n[语音转写] 你好')
  assert.deepEqual(view.files, [
    { id: image.id, kind: 'image', name: '图片.png', size: PNG.length },
    { id: doc.id, kind: 'file', name: '年 报.pdf', size: 4 },
    { id: voice.id, kind: 'audio', name: '语音.ogg', seconds: 3, size: 4 },
  ])
  assert.equal(new Set(view.files.map((x) => x.id)).size, 3)
  assert.doesNotMatch(JSON.stringify(view), /media/)
  // 给模型的正文不变：路径已经在原位置，不重复写；语音只有转写的文字。
  assert.equal(said(turn), turn.input)
  assert.deepEqual(turnImages(turn), [image.path])
})

test('没有清单的旧记录也认得：渠道附件从正文里认，网页附件只标了是不是图片，助理发出的从回复里认', () => {
  const f = media()
  const image = f.put('om_x100-1-image.jpg', PNG)
  const doc = f.put('om_x101-说 明.pdf', '%PDF')
  assert.deepEqual(turnFiles({ channel, input: `[图片] ${image}\n[文件] 说 明.pdf ${doc}\n[图片] 下载失败` }), [
    { id: 'in-0', kind: 'image', name: '1-image.jpg', path: image },
    { id: 'in-1', kind: 'file', name: '说 明.pdf', path: doc },
  ])
  assert.deepEqual(shown({ channel, input: `[图片] ${image}` }).input, '')
  // 网页上打出来的同样几个字不是附件。
  assert.deepEqual(turnFiles({ input: `[图片] ${image}` }), [])
  assert.deepEqual(turnFiles({ input: '', files: [{ id: 'u', name: 'a.txt', image: false, path: doc }] }), [
    { id: 'u', kind: 'file', name: 'a.txt', path: doc },
  ])
  const reply = `发过来了（原图在 \`${image}\`），放在 ${image}。配置在 /etc/hosts`
  assert.deepEqual(sentFiles({ input: '', reply }), [{ id: 'out-0', kind: 'image', name: '1-image.jpg', path: image }])
  assert.equal(hidePaths(reply), '发过来了（原图在 `1-image.jpg`），放在 1-image.jpg。配置在 /etc/hosts')
  assert.deepEqual(sentFiles({ input: '', reply, sent: [] }), [])
  // 认错的和已经不在的不显示，也不影响整页；渠道消息写了空清单就不再猜。
  const odd = [`${image}/`, `${image}/b.png`, `${image}${'很长'.repeat(200)}`, `${image.replace('.jpg', '')}(1).jpg`]
  for (const path of odd) assert.equal(shown({ channel, input: '看', reply: `在 ${path}` }).sent, undefined, path)
  assert.equal(shown({ channel, input: '看', reply: `**${image}**、${doc.replace(/ /g, '')}` }).sent.length, 1)
  assert.deepEqual(turnFiles({ channel, input: `<quote>\n[图片] ${image}</quote>`, files: [] }), [])
})

test('文件清理以后清单还在，标明已过期；大小用记下的', () => {
  const f = media()
  const file = recordFile({ kind: 'file', name: 'a.txt', path: f.put('om_1-a.txt', 'hello') })
  rmSync(file.path)
  assert.deepEqual(shown({ channel, input: '看', files: [file] }).files, [{ id: file.id, kind: 'file', name: 'a.txt', size: 5, expired: true }])
  assert.equal(shownInput({ channel, input: `[文件] a.txt ${file.path}`, files: [file] }), '')
})

test('取文件只读附件目录里的普通文件，分段读，过期和越界各有说法', async () => {
  const f = media()
  const data = Buffer.concat([PNG, Buffer.alloc(600 * 1024, 5)])
  const file = { id: 'a', kind: 'image', name: '图.png', path: f.put('om_1-图.bin', data) }
  const first = await readFilePiece(f.stateDir, file, 0)
  const rest = await readFilePiece(f.stateDir, file, 512 * 1024)
  assert.deepEqual([first.type, first.size, rest.type], ['image/png', data.length, 'image/png'])
  assert.deepEqual(Buffer.concat([first, rest].map((x) => Buffer.from(x.data, 'base64'))), data)
  await assert.rejects(readFilePiece(f.stateDir, file, data.length + 1), { code: -32602 })
  const outside = join(f.stateDir, 'operator.json')
  writeFileSync(outside, 'secret')
  symlinkSync(outside, join(f.dir, 'link.txt'))
  for (const path of [outside, join(f.dir, 'link.txt'), join(f.dir, '..', '..', '..', '..', 'operator.json'), f.dir, join(f.dir, 'gone.png')])
    await assert.rejects(readFilePiece(f.stateDir, { ...file, path }, 0), { code: -32001 }, path)
  // 网页和脚本一律当下载，不在控制台的域名下打开。
  for (const name of ['a.html', 'a.svg', 'a.js'])
    assert.equal((await readFilePiece(f.stateDir, { ...file, path: f.put(name, '<b>') }, 0)).type, 'application/octet-stream')
})

test('HTTP：整份和分段、下载还是直接看、过期、断线', async (t) => {
  const f = media()
  const data = Buffer.from(Array.from({ length: 1_200_000 }, (_, i) => i % 251))
  const files = {
    big: { name: "a'b 图.png", path: f.put('big.png', data) },
    page: { name: 'x.html', path: f.put('x.html', '<script>') },
    empty: { name: '空.txt', path: f.put('空.txt', '') },
  }
  let online = true
  const asked = []
  const server = createServer((req, res) =>
    serveAssistantFile(
      req,
      res,
      online
        ? async (method, args) => {
            asked.push(args.offset)
            if (args.fileId === 'lost') throw new MeshError(-32050, 'IPC disconnected', 'CONNECTION_LOST')
            assert.equal(method, 'assistant.file')
            return readFilePiece(f.stateDir, files[args.fileId] ?? { name: 'gone', path: join(f.dir, 'gone') }, args.offset)
          }
        : undefined,
    ).catch(() => res.writeHead(500).end()),
  ).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const get = (file, headers = {}) => fetch(`http://127.0.0.1:${server.address().port}/api/assistant/file?turn=t1&file=${file}`, { headers })

  const whole = await get('big')
  assert.deepEqual([whole.status, whole.headers.get('content-type'), whole.headers.get('x-content-type-options')], [200, 'image/png', 'nosniff'])
  assert.match(whole.headers.get('cache-control'), /^private/)
  assert.equal(whole.headers.get('content-disposition'), `inline; filename*=UTF-8''a%27b%20${encodeURIComponent('图')}.png`)
  assert.deepEqual(Buffer.from(await whole.arrayBuffer()), data)
  assert.deepEqual(asked, [0, 524288, 1048576])

  for (const [range, from, to] of [
    ['bytes=0-1', 0, 2],
    ['bytes=600000-600009', 600000, 600010],
    ['bytes=1199990-', 1199990, 1200000],
    ['bytes=-5', 1199995, 1200000],
    ['bytes=1199999-9999999', 1199999, 1200000],
  ]) {
    const part = await get('big', { range })
    assert.deepEqual([part.status, part.headers.get('content-range')], [206, `bytes ${from}-${to - 1}/1200000`], range)
    assert.deepEqual(Buffer.from(await part.arrayBuffer()), data.subarray(from, to), range)
  }
  assert.equal((await get('big', { range: 'bytes=1200000-' })).status, 416)

  const page = await get('page')
  assert.match(page.headers.get('content-disposition'), /^attachment/)
  assert.equal(page.headers.get('content-type'), 'application/octet-stream')
  assert.equal(await (await get('empty')).text(), '')
  const gone = await get('gone')
  assert.deepEqual([gone.status, gone.headers.get('cache-control'), await gone.json()], [404, 'no-store', { error: '附件已过期' }])
  assert.equal((await get('lost')).status, 503)
  online = false
  assert.equal((await get('big')).status, 503)
})

test('一屏几十张大图同时取，都取得到，到守护的连接不会堵死', async (t) => {
  const f = media()
  const data = Buffer.alloc(3_000_000, 7)
  const path = f.put('big.png', data)
  const daemon = createNetServer()
  daemon.listen(join(f.stateDir, 's.sock'))
  await once(daemon, 'listening')
  const accepted = once(daemon, 'connection')
  const client = new RpcPeer(createConnection(join(f.stateDir, 's.sock')))
  let most = 0
  const [socket] = await accepted
  const host = new RpcPeer(socket, async (_method, args) => {
    most = Math.max(most, socket.writableLength)
    return readFilePiece(f.stateDir, { name: 'big.png', path }, args.offset)
  })
  const server = createServer((req, res) => serveAssistantFile(req, res, (method, args) => client.request(method, args)).catch(() => res.writeHead(500).end()))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.close()
    server.closeAllConnections()
    client.close()
    daemon.close()
  })
  const get = async () => (await fetch(`http://127.0.0.1:${server.address().port}/api/assistant/file?turn=t1&file=big`)).arrayBuffer()
  const got = await Promise.all(Array.from({ length: 30 }, get))
  assert.ok(got.every((one) => one.byteLength === data.length))
  assert.ok(most < 4 * 1024 * 1024, String(most))
  assert.equal(host.closed, false)
})
