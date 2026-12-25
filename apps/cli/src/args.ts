/** 命令行参数：选项表、解析和取值换算。 */
import { isAbsolute, join } from 'node:path'
import { ensure, integer } from '@agent-mesh/kernel/errors'

export type Flags = Record<string, any>

const switches = new Set([
  'accept',
  'json',
  'refresh',
  'no-refresh',
  'delete',
  'stdin',
  'compact',
  'raw',
  'timings',
  'dry-run',
  'confirm-unsent',
  'no-deliver',
  'markdown',
  'public',
])
const values = new Set([
  'config',
  'socket',
  'admin-file',
  'host-file',
  'agent',
  'to',
  'text',
  'text-file',
  'input',
  'conversation',
  'wait',
  'timeout',
  'id',
  'cursor',
  'directory',
  'question',
  'model',
  'provider',
  'effort',
  'approval-id',
  'decision',
  'name',
  'target',
  'description',
  'file',
  'package',
  'port',
  'limit',
  'level',
  'page',
  'state',
  'title',
  'urgency',
  'dedupe-key',
  'delivery-id',
  'channel',
  'version',
  'mesh-id',
  'agent-id',
  'node-dir',
  'state-dir',
  'session',
  'cwd',
  'steps',
  'after',
  'max-output',
  'note',
  'complete',
  'before',
  'slot',
  'source',
  'since',
  'status',
])

/** 宿主插件命令自己的选项：switches 不带值，values 带一个值。 */
export interface OwnOptions {
  switches?: readonly string[]
  values?: readonly string[]
}

const takesValue = (arg?: string) => arg?.startsWith('--') === true && values.has(arg.slice(2))

/** 子命令名和它后面的词，公共选项和选项的值不算。 */
export const commandWords = (argv: string[]) => argv.filter((arg, i) => !arg.startsWith('-') && !takesValue(argv[i - 1]))

export function parse(argv: string[], own: OwnOptions = {}) {
  const flags: Flags = {},
    positionals: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const value = argv[i]
    if (!value.startsWith('--')) {
      positionals.push(value)
      continue
    }
    const key = value.slice(2)
    const isSwitch = switches.has(key) || own.switches?.includes(key)
    ensure(isSwitch || values.has(key) || own.values?.includes(key), `Unknown option: ${value}`)
    if (isSwitch) flags[key] = true
    else {
      ensure(argv[i + 1] !== undefined && !argv[i + 1].startsWith('--'), `Missing value for ${value}`)
      flags[key] = argv[++i]
    }
  }
  return { flags, positionals }
}

/** 全局选项写在子命令前面时挪到后面，`--` 之后的内容不动。 */
export function hoistGlobals(argv: string[]): string[] {
  let count = 0
  while (['--host-file', '--admin-file', '--socket'].includes(argv[count])) {
    ensure(argv[count + 1] !== undefined && !argv[count + 1].startsWith('--'), `Missing value for ${argv[count]}`)
    count += 2
  }
  if (count === 0) return argv
  const rest = argv.slice(count)
  const separator = rest.indexOf('--')
  const at = separator < 0 ? rest.length : separator
  return [...rest.slice(0, at), ...argv.slice(0, count), ...rest.slice(at)]
}

/** 时长：500ms、30s、10m，不带单位按毫秒。 */
export function milliseconds(value: string | undefined, fallback: number) {
  if (value === undefined) return fallback
  const m = /^(\d+)(ms|s|m)?$/.exec(value)
  ensure(m, 'Use an integer duration such as 500ms, 30s or 10m')
  const unit = m?.[2]
  return Number(m![1]) * (unit === 'm' ? 60000 : unit === 's' ? 1000 : 1)
}

/** 必须是数字的选项；没有给时返回 undefined。 */
export const integerFlag = (value: unknown, min: number, max: number): number | undefined =>
  value === undefined ? undefined : integer(Number(value), min, min, max)

export const absolute = (path: string): string => (isAbsolute(path) ? path : join(process.cwd(), path))

/** 去掉没有给的选项；对端按「键不存在」取默认值。 */
export const defined = (args: Flags): Flags => Object.fromEntries(Object.entries(args).filter(([, value]) => value !== undefined))

/** 读完标准输入，超过上限报错。 */
export async function readAll(stdin: AsyncIterable<unknown>, max: number, message: string): Promise<Buffer> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of stdin) {
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string)
    total += data.length
    ensure(total <= max, message)
    chunks.push(data)
  }
  return Buffer.concat(chunks)
}

/** 过程步骤选项，task get 与 task wait 共用。 */
export function stepArgs(flags: Flags): Flags {
  const steps = flags.steps === 'all' ? 'all' : flags.steps === undefined ? undefined : integer(Number(flags.steps), 0, 1, Number.MAX_SAFE_INTEGER)
  ensure(flags.after === undefined || steps === 'all', '--after requires --steps all')
  return {
    ...(steps !== undefined ? { steps } : {}),
    ...(flags.after !== undefined ? { after: integer(Number(flags.after), 0, 0, Number.MAX_SAFE_INTEGER) } : {}),
    ...(flags.raw ? { raw: true } : {}),
  }
}
