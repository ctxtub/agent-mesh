/** 在本节点上执行：直接启动进程，不签证书，也不经过 SSH。授权、登记、终止和审计与别的节点来的会话一样。 */
import { uid } from '@agent-mesh/kernel/crypto'
import { SELF_KEY, type ShellContext } from './context.ts'
import { commandLine, type ExecJob, type ExecOutcome, exitReasonOf, outcomeOf, runLimits } from './exec.ts'
import type { SessionRegistry } from './sessions.ts'

/** 守护异常退出后，没跑完的命令最多再留这么久，由下次启动的回收终止。 */
const GRACE_MS = 60000

export class LocalExec {
  readonly #x: ShellContext
  readonly #registry: SessionRegistry
  readonly #stop = new AbortController()
  readonly #running = new Set<Promise<unknown>>()

  constructor(context: ShellContext, registry: SessionRegistry) {
    this.#x = context
    this.#registry = registry
  }

  run(job: ExecJob): Promise<ExecOutcome> {
    const running = this.#run(job)
    this.#running.add(running)
    const done = () => this.#running.delete(running)
    running.then(done, done)
    return running
  }

  async #run(job: ExecJob): Promise<ExecOutcome> {
    const { ports, nodeId } = this.#x
    this.#x.pullConfig()
    const who = { node: nodeId, caller: job.caller, principal: SELF_KEY }
    const { grant, matchType } = this.#x.authorize(who, 'exec')
    const shell = ports.localShell()
    if (grant.unixUser !== shell.user)
      this.#x.deny(who, `Commands on this node run as ${shell.user}, but the grant is for ${grant.unixUser}`, 'user-mismatch', {
        target: { nodeId, mode: 'exec' },
      })
    const sessionId = `shl-${uid()}`
    const startedAt = this.#x.now()
    let finish: ReturnType<SessionRegistry['begin']> | undefined
    const run = await ports.run({
      ...shell.start(commandLine(job)),
      ...runLimits(job),
      signal: job.signal ? AbortSignal.any([job.signal, this.#stop.signal]) : this.#stop.signal,
      onSpawn: (pid) => {
        finish = this.#registry.begin({
          sessionId,
          from: `${nodeId}/${job.caller}`,
          grant: grant.from,
          grantMatchType: matchType,
          unixUser: shell.user,
          mode: 'exec',
          pid,
          pgid: pid,
          command: job.command,
          startedAt: new Date(startedAt).toISOString(),
          maxSessionMs: job.timeoutMs + GRACE_MS,
        })
      },
    })
    const durationMs = Math.max(0, this.#x.now() - startedAt)
    const outcome = outcomeOf(sessionId, run, this.#x.killed.has(sessionId) ? 'killed' : exitReasonOf(run), durationMs, { totalMs: durationMs })
    finish?.({
      exitCode: outcome.exitCode,
      exitReason: this.#stop.signal.aborted && run.canceled ? 'shutdown' : outcome.exitReason,
      endedAt: new Date(startedAt + durationMs).toISOString(),
      bytesOut: run.bytesOut,
      bytesErr: run.bytesErr,
    })
    return outcome
  }

  /** 停机时终止还在跑的命令，等它们写完登记。 */
  async close(): Promise<void> {
    this.#stop.abort()
    await Promise.allSettled(this.#running)
  }
}
