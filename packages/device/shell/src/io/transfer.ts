/** 传一个文件：先写临时文件，字节数核对无误后改名；失败时清理两侧的临时文件。 */
import { randomBytes } from 'node:crypto'
import { mkdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { dirname, isAbsolute } from 'node:path'
import { uid } from '@agent-mesh/kernel/crypto'
import { ensure, integer, MeshError, str } from '@agent-mesh/kernel/errors'
import { SELF_KEY, type ShellContext } from '../context.ts'
import { type ExecJob, type ExecOutcome, quoteSh, SHELL_OUTPUT_BUDGET } from '../exec.ts'

type Loose = Record<string, any>

export async function transfer(
  context: ShellContext,
  run: (job: ExecJob) => Promise<ExecOutcome>,
  scope: Loose,
  args: Loose,
  signal?: AbortSignal,
): Promise<Loose> {
  const startedAt = new Date().toISOString()
  const entryT = Date.now()
  const transferId = `xfr-${uid()}`
  let bytes = 0
  let sessionId: string | null = null
  let outcome = 'failed'
  let error: string | undefined
  let cleanup: string | undefined
  let tmp: string | undefined
  let job: ExecJob | undefined
  let targetNode: string | undefined
  let from: string | undefined
  const { direction, local: localPath, remote: remotePath } = args
  try {
    const to = str(args.to, 'to', 128)
    ensure(direction === 'push' || direction === 'pull', 'direction must be push or pull', -32602)
    ensure(typeof localPath === 'string' && isAbsolute(localPath), 'local path must be absolute', -32602)
    ensure(typeof remotePath === 'string' && remotePath.startsWith('/'), 'Remote path must be absolute', -32602)
    // NUL 在交给文件系统或远端 shell 之前就拒绝。
    str(localPath, 'local', 32768)
    str(remotePath, 'remote', 32768)
    ensure(!localPath.includes('\0') && !remotePath.includes('\0'), 'path must not contain NUL', -32602)
    const timeoutMs = integer(args.timeoutMs as number | undefined, 600000, 1000, 3600000)
    const caller = context.callerOf(scope)
    const target = context.peerKeyFor(to)
    targetNode = target === SELF_KEY ? context.nodeId : target
    from = `${context.nodeId}/${caller}`
    const suffix = randomBytes(4).toString('hex')
    let expected = 0
    let command: string
    if (direction === 'push') {
      const stat = statSync(localPath)
      ensure(stat.isFile(), 'Local file must be a regular file', -32602)
      expected = stat.size
      tmp = `${remotePath}.mesh-push.${suffix}`
      command = `mkdir -p -- "$(dirname -- ${quoteSh(remotePath)})" && cat > ${quoteSh(tmp)} && n=$(wc -c < ${quoteSh(tmp)} | tr -d ' ') && [ "$n" = "${expected}" ] && mv -f -- ${quoteSh(tmp)} ${quoteSh(remotePath)} || { rm -f -- ${quoteSh(tmp)}; exit 70; }`
    } else {
      mkdirSync(dirname(localPath), { recursive: true })
      tmp = `${localPath}.mesh-pull.${suffix}`
      command = `n=$(wc -c < ${quoteSh(remotePath)} | tr -d ' ') && printf 'MESH-SIZE:%s\\n' "$n" >&2 && exec cat -- ${quoteSh(remotePath)}`
    }
    if (signal?.aborted) throw new MeshError(-32006, 'Transfer aborted')
    job = {
      target,
      caller,
      bulk: true,
      command,
      timeoutMs,
      maxOutputBytes: SHELL_OUTPUT_BUDGET,
      signal,
      ...(direction === 'push' ? { stdinFile: localPath } : { stdoutFile: tmp }),
    }
    const result = await run(job)
    sessionId = result.sessionId
    bytes = direction === 'push' ? result.bytesIn : result.bytesOut
    ensure(!signal?.aborted && result.exitReason !== 'canceled', 'Transfer aborted', -32006)
    ensure(!result.ioError, `Transfer IO failed: ${result.ioError}`, -32006)
    ensure(result.exitReason !== 'timeout', 'Transfer timed out', -32006)
    // MESH-SIZE 那一行是给下面核对大小用的，不是报错
    const complaint = Buffer.from(result.stderr.replace(/^MESH-SIZE:.*\n?/m, ''))
      .subarray(0, 500)
      .toString('utf8')
      .trim()
    ensure(
      result.exitCode === 0,
      `Remote transfer failed with ${result.exitCode === null ? result.exitReason : `exit code ${result.exitCode}`}${complaint && `: ${complaint}`}`,
      -32006,
    )
    if (direction === 'pull') {
      const match = /^MESH-SIZE:(\d+)\r?$/m.exec(result.stderr)
      ensure(match && Number.isSafeInteger(Number(match[1])), 'Missing or invalid MESH-SIZE', -32006)
      expected = Number(match?.[1])
    }
    ensure(bytes === expected, `Transfer size mismatch: expected ${expected}, got ${bytes}`, -32006)
    if (direction === 'pull') renameSync(tmp, localPath)
    outcome = 'ok'
    return { transferId, direction, node: targetNode, remotePath, localPath, bytes, durationMs: Date.now() - entryT, sessionId }
  } catch (e) {
    outcome = signal?.aborted ? 'aborted' : 'failed'
    error = (e as Error).message ?? String(e)
    if (tmp && direction === 'push' && job) {
      try {
        const { target, caller, bulk, maxOutputBytes } = job
        const result = await run({ target, caller, bulk, maxOutputBytes, command: `rm -f -- ${quoteSh(tmp)}`, timeoutMs: 15000 })
        cleanup = result.exitCode === 0 ? 'ok' : 'failed'
      } catch {
        cleanup = 'failed'
      }
    }
    if (e instanceof MeshError) throw e
    throw new MeshError(-32006, error)
  } finally {
    if (tmp && direction === 'pull' && outcome !== 'ok') {
      try {
        rmSync(tmp, { force: true })
      } catch (e) {
        cleanup = 'failed'
        error ??= (e as Error).message
      }
    }
    const endedAt = new Date().toISOString()
    context.ports.audit.append({
      event: 'transfer',
      transferId,
      direction,
      from,
      node: targetNode,
      remotePath,
      localPath,
      bytes,
      outcome,
      ...(error ? { error } : {}),
      ...(cleanup ? { cleanup } : {}),
      sessionId,
      startedAt,
      endedAt,
      durationMs: Date.now() - entryT,
    })
  }
}
