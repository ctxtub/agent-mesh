/** 有界执行一个本机进程：输出按字节截断，超时或取消时终止整个进程组。 */
import { type ChildProcess, spawn } from 'node:child_process'
import { createReadStream, createWriteStream } from 'node:fs'

export interface RunOptions {
  file: string
  args: string[]
  /** 缺省时继承本进程的环境。 */
  env?: Record<string, string>
  cwd?: string
  timeoutMs: number
  /** 标准输出和错误输出各自保留的字节数，超出的丢掉并标记。 */
  capBytes: number
  capErrBytes: number
  /** 写完后关闭标准输入；不能与两个文件流同时使用。 */
  stdin?: Buffer
  stdinFile?: string
  stdoutFile?: string
  signal?: AbortSignal
  /** 进程已启动；抛错时进程被终止，执行按失败返回。 */
  onSpawn?: (pid: number) => void
  /** SIGTERM 到 SIGKILL 的宽限。 */
  killGraceMs?: number
  spawn?: typeof spawn
}

export interface RunResult {
  code: number | null
  signal: string | null
  stdout: string
  stderr: string
  truncatedStdout: boolean
  truncatedStderr: boolean
  /** 流过的总字节数，包括截断丢掉的部分。 */
  bytesIn: number
  bytesOut: number
  bytesErr: number
  timedOut: boolean
  canceled: boolean
  ioError?: string
}

/** 进程退出后最多再等这么久收尾部输出：后台进程可能一直占着管道。 */
const DRAIN_MS = 2000
/** 超时或取消后只收已经到了的输出。共用连接的 ssh 停了，保持连接的那个进程还占着管道，等不到它关闭。 */
const STOP_DRAIN_MS = 200

/** 启动不了时抛错，其余结果如实返回。 */
export function run(opts: RunOptions): Promise<RunResult> {
  if (opts.stdin !== undefined && (opts.stdinFile !== undefined || opts.stdoutFile !== undefined)) {
    throw new Error('stdin and file streams are mutually exclusive')
  }
  const spawnFn = opts.spawn ?? spawn
  return new Promise<RunResult>((resolve, reject) => {
    const hasStdin = opts.stdin !== undefined || opts.stdinFile !== undefined
    let child: ChildProcess
    try {
      child = spawnFn(opts.file, opts.args, {
        detached: true,
        stdio: [hasStdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
        ...(opts.env ? { env: opts.env } : {}),
        ...(opts.cwd ? { cwd: opts.cwd } : {}),
      })
    } catch (e) {
      reject(e)
      return
    }
    const killGroup = (signal: NodeJS.Signals) => {
      if (typeof child.pid !== 'number') return
      try {
        process.kill(-child.pid, signal)
      } catch {}
    }
    if (hasStdin && child.stdin) {
      child.stdin.on('error', () => {
        // EPIPE：命令没读完标准输入就退出，不算失败。
      })
      if (opts.stdinFile === undefined) child.stdin.end(opts.stdin)
    }
    const out: Buffer[] = []
    const err: Buffer[] = []
    let outLen = 0,
      errLen = 0,
      bytesIn = opts.stdin?.length ?? 0,
      bytesOut = 0,
      bytesErr = 0,
      truncatedStdout = false,
      truncatedStderr = false,
      timedOut = false,
      canceled = false,
      settled = false
    let ioError: string | undefined
    const input = opts.stdinFile !== undefined ? createReadStream(opts.stdinFile) : undefined
    const output = opts.stdoutFile !== undefined ? createWriteStream(opts.stdoutFile) : undefined
    const ioFailure = (error: Error) => {
      ioError ??= error.message
      input?.destroy()
      output?.destroy()
      killGroup('SIGKILL')
    }
    // exit 先于管道 EOF；后代进程可能一直占着描述符。
    const watchPipe = (stream: ChildProcess['stdout']) => {
      let done!: () => void
      const closed = new Promise<void>((resolve) => {
        done = resolve
      })
      if (!stream || stream.readableEnded || stream.destroyed) done()
      else {
        stream.once('end', done)
        stream.once('close', done)
      }
      return {
        closed,
        dispose: () => {
          stream?.off('end', done)
          stream?.off('close', done)
        },
      }
    }
    const stdoutClosed = watchPipe(child.stdout),
      stderrClosed = watchPipe(child.stderr)
    const inputClosed = input ? new Promise<void>((done) => input.once('close', done)) : Promise.resolve()
    const outputClosed = output ? new Promise<void>((done) => output.once('close', done)) : Promise.resolve()
    input?.on('error', ioFailure)
    output?.on('error', ioFailure)
    input?.on('data', (chunk) => {
      bytesIn += chunk.length
    })
    if (input && child.stdin) {
      child.stdin.once('error', () => input.destroy())
      child.stdin.once('close', () => input.destroy())
      input.pipe(child.stdin)
    }
    if (output) child.stdout?.pipe(output)
    child.stdout?.on('data', (chunk: Buffer) => {
      bytesOut += chunk.length
      if (output) return
      if (outLen < opts.capBytes) {
        const take = Math.min(chunk.length, opts.capBytes - outLen)
        out.push(chunk.subarray(0, take))
        outLen += take
        if (take < chunk.length) truncatedStdout = true
      } else truncatedStdout = true
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      bytesErr += chunk.length
      if (errLen < opts.capErrBytes) {
        const take = Math.min(chunk.length, opts.capErrBytes - errLen)
        err.push(chunk.subarray(0, take))
        errLen += take
        if (take < chunk.length) truncatedStderr = true
      } else truncatedStderr = true
    })
    const onAbort = () => {
      canceled = true
      killGroup('SIGKILL')
    }
    if (opts.signal?.aborted) onAbort()
    else opts.signal?.addEventListener('abort', onAbort, { once: true })

    let timer: NodeJS.Timeout | undefined
    let killer: NodeJS.Timeout | undefined
    const settle = (): boolean => {
      if (settled) return false
      settled = true
      clearTimeout(timer)
      clearTimeout(killer)
      opts.signal?.removeEventListener('abort', onAbort)
      return true
    }
    const fail = async (e: unknown) => {
      if (!settle()) return
      stdoutClosed.dispose()
      stderrClosed.dispose()
      input?.destroy()
      output?.destroy()
      await Promise.all([inputClosed, outputClosed])
      reject(e)
    }
    const finish = async (code: number | null, signal: string | null) => {
      if (!settle()) return
      if (timedOut || canceled) {
        killGroup('SIGKILL')
        await new Promise((r) => setTimeout(r, 50))
      }
      input?.destroy()
      await inputClosed
      let drainTimer: NodeJS.Timeout | undefined
      let drained = false
      await Promise.race([
        Promise.all([stdoutClosed.closed, stderrClosed.closed]).then(() => {
          drained = true
        }),
        new Promise<void>((done) => {
          drainTimer = setTimeout(done, timedOut || canceled ? STOP_DRAIN_MS : DRAIN_MS)
        }),
      ])
      clearTimeout(drainTimer)
      stdoutClosed.dispose()
      stderrClosed.dispose()
      if (!drained) {
        if (output) child.stdout?.unpipe?.(output)
        child.stdout?.destroy?.()
        child.stderr?.destroy?.()
        output?.end()
      }
      // 退出时最后几块输出可能还没落盘，等文件关闭。
      if (output) await outputClosed
      resolve({
        code,
        signal,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
        truncatedStdout,
        truncatedStderr,
        bytesIn,
        bytesOut,
        bytesErr,
        timedOut,
        canceled,
        ...(ioError !== undefined ? { ioError } : {}),
      })
    }
    child.on('error', fail)
    child.on('exit', finish)
    if (typeof child.pid === 'number') {
      try {
        opts.onSpawn?.(child.pid)
      } catch (e) {
        killGroup('SIGKILL')
        void fail(e)
        return
      }
    }
    timer = setTimeout(() => {
      timedOut = true
      killGroup('SIGTERM')
    }, opts.timeoutMs)
    killer = setTimeout(() => killGroup('SIGKILL'), opts.timeoutMs + (opts.killGraceMs ?? 2000))
    timer.unref?.()
    killer.unref?.()
  })
}
