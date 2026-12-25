/** 子命令处理函数的约定。 */
import type { Flags } from './args.ts'
import type { Command, Credentials } from './session.ts'

export interface CliIO {
  out: (line: string) => void
  write: (text: string) => void
  stdin: NodeJS.ReadableStream & { isTTY?: boolean }
}
export interface CliCall {
  action?: string
  ref?: string
  extra?: string
  flags: Flags
  io: CliIO
  /** `shell exec` 的 `--` 之后和每个 --env。 */
  exec?: { argv: string[] | null; env: string[] }
}
export interface CliSession {
  identity: Credentials
  command: Command
}
/** 发给守护的一条命令，结果按 JSON 打印。 */
export interface CliRequest {
  method: string
  args?: Flags
  timeoutMs?: number
}
/** 要多次往返或自己打印结果的命令，返回退出码。 */
export type CliScript = (session: CliSession) => Promise<number>
/** 先完成参数检查再连守护，参数写错时不需要凭据就能看到原因。 */
export type CliGroup = (call: CliCall) => CliRequest | CliScript | Promise<CliRequest | CliScript>

const FAILED = 20
const UNCERTAIN = 21
const UNFINISHED = 10
export function exitCode(result: Flags, method: string): number {
  switch (result.disposition) {
    case 'uncertain':
      return UNCERTAIN
    case 'pending':
    case 'input-required':
    case 'auth-required':
      return UNFINISHED
    case 'failed':
      return FAILED
    case 'canceled':
      return method === 'task.cancel' ? 0 : FAILED
    default:
      return 0
  }
}
