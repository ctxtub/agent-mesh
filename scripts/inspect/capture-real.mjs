import { createHash } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const fixtureRoot = fileURLToPath(new URL('../../tests/fixtures/real/', import.meta.url))
export function files(root, suffix) {
  return readdirSync(root)
    .sort()
    .flatMap((name) => {
      const path = join(root, name)
      return statSync(path).isDirectory() ? files(path, suffix) : path.endsWith(suffix) ? [path] : []
    })
}
// Works with the exported three-node directory and a live state's transcripts/.
// Never opens a database or writes to the input directory.
export const replayPlugins = ['t3']
const t3CaptureAgents = new Set(['cloud/claude', 'cloud/antigravity'])

export function captureOptions(args) {
  const t3Agents = new Set()
  for (let i = 0; i < args.length; i += 2) {
    if (args[i] !== '--t3-agent' || !t3CaptureAgents.has(args[i + 1]))
      throw Error('Use --t3-agent cloud/claude or --t3-agent cloud/antigravity for the staged capture')
    t3Agents.add(args[i + 1])
  }
  return { t3Agents }
}

export function recordings(root, { t3Agents = new Set() } = {}) {
  let activity = {}
  try {
    activity = JSON.parse(readFileSync(join(root, 't3-activity.json'), 'utf8'))
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  return files(root, '.jsonl').flatMap((path) => {
    const lines = readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)
    const header = lines.find((row) => row.kind === 'header')
    if (header?.schema !== 'mesh.transcript/2') return []
    const taskFile = resolve(path, '../../tasks.json')
    let tasks = []
    try {
      tasks = JSON.parse(readFileSync(taskFile, 'utf8'))
    } catch (e) {
      if (e.code !== 'ENOENT') throw e
    }
    const task = tasks.find((task) => task.taskId === header.taskId)
    const ticks = activity[header.taskId]
    const fields = ['type', 'id', 'nativeType', 'data', 'seq', 'turn', ...(ticks ? ['truncated'] : [])]
    const rows = lines
      .filter((row) => row !== header)
      .map((row) => Object.fromEntries(fields.filter((key) => row[key] !== undefined).map((key) => [key, row[key]])))
    const agent = String(task?.agent ?? header.agentId)
    const id = agent.split('/').pop()
    const qualified = agent.includes('/') ? agent : task?.node ? `${task.node}/${id}` : header.agentId
    const cloudRef = String(qualified).replace(/^cloud-primary\//, 'cloud/')
    const explicit = t3Agents.has(cloudRef) || (!cloudRef.includes('/') && t3Agents.has(`cloud/${id}`))
    return [
      {
        meta: {
          plugin: explicit ? 't3' : id,
          ...(explicit ? { provenance: 'real' } : {}),
          agentId: header.agentId,
          node: task?.node ?? header.nodeId,
          productVersion: task?.productVersion ?? 'unknown',
          capturedAt: header.createdAt,
          state: task?.state ?? rows.findLast((row) => row.type === 'turn/end')?.data?.reason,
          reply: task?.reply ?? null,
        },
        rows,
        ...(explicit && ticks ? { activity: ticks } : {}),
        sourceId: header.taskId,
        originalRows: lines.filter((row) => row !== header),
      },
    ]
  })
}
const uuid = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi
const home = /(?:\/|(?<![\w/]))(?:Users\/[^/\s"'`<>]+|home\/(?!user(?:\b|\/))[^/\s"'`<>]+)|\/root\b/g
// Some hosts' project-cache references can contain a bare flattened home prefix.
// Anonymize that prefix only, preserving the following project/path spelling.
const encodedHome = /(?<![\w])(?:Users-[^/\s"'`<>-]+-|home-(?!user-)[^/\s"'`<>-]+-)/g
const address = /\b(?:100(?:\.\d{1,3}){3}|10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2})\b/g
const email = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi
const credential = /(?:\b(?:sk-|ghp_|gho_)[A-Za-z0-9_-]+|\bBearer\s+[^\s"'`<>]+|\btoken=[^\s&"'`<>]+)/g
const opaque = /\b[A-Za-z0-9+_=]{32,}(?![A-Za-z0-9+_=])/g
// Paths and file names are evidence, not credentials. Only opaque standalone
// hex/base64 candidates qualify; separators/extensions exclude path fragments.
function redactCredentials(value) {
  return value.replace(credential, '<redacted>').replace(opaque, (token, index, text) => {
    let start = index,
      end = index + token.length
    while (start > 0 && !/[\s"'`<>]/.test(text[start - 1])) start--
    while (end < text.length && !/[\s"'`<>]/.test(text[end])) end++
    const word = text.slice(start, end)
    if (word.includes('/') || word.includes('\\') || /\.[A-Za-z0-9]{1,12}[),;:]*$/.test(word)) return token
    const hex = /^[a-f0-9]+$/i.test(token)
    const base64 = /[A-Z]/.test(token) && /[a-z]/.test(token) && /[0-9+_=]/.test(token)
    return hex || base64 ? '<redacted>' : token
  })
}
const host = /\b(?:[\w-]+\.(?:local|internal|ts\.net)|(?:laptop|mac|cloud)-primary)\b/gi
export function sanitizer() {
  const ids = new Map()
  const id = (value) => {
    if (!ids.has(value)) ids.set(value, `00000000-0000-4000-8000-${String(ids.size + 1).padStart(12, '0')}`)
    return ids.get(value)
  }
  function clean(value, key = '') {
    if (Array.isArray(value)) return value.map((item) => clean(item, key))
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [clean(k), clean(v, k)]))
    if (typeof value !== 'string') return value
    if (/^(?:hostname|host|node)$/i.test(key)) return `<host-${createHash('sha256').update(value).digest('hex').slice(0, 8)}>`
    let result = value.replace(uuid, (match) => id(match.toLowerCase()))
    if (/^(?:id|.*(?:task|session|context|conversation|execution).*id)$/i.test(key)) result = id(value)
    result = result
      .replace(home, '/home/user')
      .replace(encodedHome, 'home-user-')
      .replace(address, '<private-ip>')
      .replace(email, 'user@example.com')
      .replace(host, '<host>')
    // Preserve the generated UUIDs while redacting other long opaque strings.
    result = result
      .split(/(00000000-0000-4000-8000-\d{12}|\/home\/user)/)
      .map((part) => (/^(?:00000000-0000-4000-8000-\d{12}|\/home\/user)$/.test(part) ? part : redactCredentials(part)))
      .join('')
    // Credential removal must not turn a >8 KiB output into a non-truncated one.
    if (Buffer.byteLength(value) > 8192 && Buffer.byteLength(result) <= 8192) result += '\n[redacted padding]\n' + '· '.repeat(2800)
    if (Buffer.byteLength(result) > 16384)
      result =
        Buffer.from(result)
          .subarray(0, 16384)
          .toString('utf8')
          .replace(/\uFFFD$/, '') + '[truncated]'
    return result
  }
  return clean
}
export function check(root = fixtureRoot) {
  const paths = files(root, '.json')
  for (const path of paths) {
    const visit = (value) => {
      if (Array.isArray(value)) return value.forEach(visit)
      if (value && typeof value === 'object')
        return Object.entries(value).forEach(([key, item]) => {
          visit(key)
          visit(item)
        })
      if (typeof value !== 'string') return
      for (const re of [home, encodedHome, address, host]) {
        re.lastIndex = 0
        if (re.test(value)) throw Error(`Sensitive pattern ${re} in ${path}`)
      }
      for (const match of value.matchAll(uuid)) if (!/^00000000-0000-4000-8000-\d{12}$/.test(match[0])) throw Error(`Unmapped UUID in ${path}`)
      const scrubbed = value
        .replaceAll('user@example.com', '')
        .replaceAll('/home/user', '')
        .replace(/00000000-0000-4000-8000-\d{12}/g, '')
      email.lastIndex = 0
      if (email.test(scrubbed) || redactCredentials(scrubbed) !== scrubbed) throw Error(`Sensitive credential/email in ${path}`)
    }
    visit(JSON.parse(readFileSync(path, 'utf8')))
  }
  console.log(JSON.stringify({ ok: true, files: paths.length }))
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === '--check') check()
  else {
    if (!process.argv[2]) throw Error('Usage: capture-real.mjs <raw-root> [--t3-agent cloud/claude] [--t3-agent cloud/antigravity] | --check')
    const counts = new Map()
    const bundles = new Map()
    for (const recording of recordings(resolve(process.argv[2]), captureOptions(process.argv.slice(3)))) {
      const prompt = JSON.stringify(recording.rows.find((row) => row.type === 'user/message')?.data) ?? ''
      const scene = /sleep 120/.test(prompt) ? 'cancel' : /2.*10|1024/.test(prompt) ? 'plain' : /head -3/.test(prompt) ? 'tools' : 'daily'
      const plugin = recording.meta.plugin
      if (!replayPlugins.includes(plugin)) continue
      if (recording.activity) {
        const { meta, rows, activity } = recording
        if (!/^Mesh .*回放测试/.test(rows.find((row) => row.type === 'user/message')?.data?.content?.[0]?.text ?? ''))
          throw Error('T3 activity capture requires a dedicated test task')
        if (!['claude', 'antigravity'].includes(meta.agentId) || !['plain', 'tools', 'long', 'cancel'].includes(activity.scene))
          throw Error('Unrecognized T3 activity recording')
        const scene = ['plain', 'tools'].includes(activity.scene) ? 'conversation' : activity.scene
        const bundleKey = `activity-${meta.agentId}-${scene}`
        const bundle = bundles.get(bundleKey) ?? []
        const reply = Buffer.from(meta.reply ?? '')
        const visibleReply =
          reply.length > 8192
            ? reply
                .subarray(0, 8192)
                .toString('utf8')
                .replace(/\uFFFD$/, '')
            : meta.reply
        bundle.push({ meta: { ...meta, reply: visibleReply }, rows, activity })
        bundles.set(bundleKey, bundle)
        continue
      }
      const output = sanitizer()({ meta: recording.meta, rows: recording.rows })
      // Bound daily samples so the raw corpus plus display/process goldens fits 1.5 MiB.
      if (scene === 'daily' && Buffer.byteLength(JSON.stringify(output)) > 256 * 1024) continue
      const n = counts.get(plugin) ?? 0
      if (n >= 6) continue
      counts.set(plugin, n + 1)
      const short = createHash('sha256').update(recording.sourceId).digest('hex').slice(0, 8)
      const directory = join(fixtureRoot, plugin)
      mkdirSync(directory, { recursive: true })
      writeFileSync(join(directory, `${scene}-${short}.json`), JSON.stringify(output) + '\n')
    }
    for (const [name, records] of bundles) {
      records.sort((a, b) => a.meta.capturedAt.localeCompare(b.meta.capturedAt))
      const directory = join(fixtureRoot, 't3')
      mkdirSync(directory, { recursive: true })
      writeFileSync(join(directory, name + '.json'), JSON.stringify(sanitizer()({ records })) + '\n')
    }
    check()
  }
}
