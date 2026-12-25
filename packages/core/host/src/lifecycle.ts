/**
 * 插件生命周期的小工具，全部挂在调用方插件的 fiber 上，插件卸载时自动撤销。
 *
 * Cordis 保证依赖方先于被依赖方卸载；同一插件内的清理在这里按登记的相反顺序逐个等待，
 * 单个清理出错只记诊断，不影响其余。
 */
import type { Context, Events } from '@deepseek-ai/cordis'
import type { Sweep } from './plugin.ts'
import type { Scope } from './scopes.ts'

const stacks = new WeakMap<object, (() => unknown)[]>()

/** 关闭时按登记的相反顺序逐个等待。 */
export function onClose(ctx: Context, cleanup: () => unknown): void {
  const { fiber, mesh } = ctx
  const existing = stacks.get(fiber)
  if (existing) return void existing.push(cleanup)
  const stack = [cleanup]
  stacks.set(fiber, stack)
  ctx.effect(
    () => async () => {
      stacks.delete(fiber)
      for (;;) {
        const next = stack.pop()
        if (!next) return
        try {
          await next()
        } catch (error) {
          mesh.diagnose(error)
        }
      }
    },
    'mesh:cleanup',
  )
}

/** 周期执行；上一轮没结束就跳过，关闭时等当前一轮结束，所以轮次里的请求要跟随 `ctx.mesh.signal`。 */
export function every(ctx: Context, ms: number, run: () => unknown): void {
  const { signal, diagnose } = ctx.mesh
  let current: Promise<void> | undefined
  const timer = setInterval(() => {
    if (current || signal.aborted) return
    current = Promise.resolve()
      .then(run)
      .then(() => {}, diagnose)
      .finally(() => {
        current = undefined
      })
  }, ms)
  timer.unref()
  onClose(ctx, () => {
    clearInterval(timer)
    return current
  })
}

/** 登记一项过期数据清理，启动时和之后每天执行。 */
export function sweep(ctx: Context, run: Sweep): void {
  const { sweeps } = ctx.mesh
  ctx.effect(() => {
    sweeps.add(run)
    return () => void sweeps.delete(run)
  }, 'mesh:sweep')
}

/** 命令执行前的统一检查（例如执行能力是否过期），抛错即拒绝。 */
export function guardCommands(ctx: Context, check: (scope: Scope, method: string) => void): void {
  const { guards } = ctx.mesh
  ctx.effect(() => {
    guards.add(check)
    return () => void guards.delete(check)
  }, 'mesh:guard')
}

type NoticeEvent = Extract<keyof Events, `mesh/${string}`>
/**
 * 发出只用于通知的事件。存储事务是同步的，微任务一定在当前事务提交或回滚之后执行，
 * 所以监听方读到的都是已提交的数据；监听方出错只记诊断，不影响发出方。
 */
export function notify<K extends NoticeEvent>(ctx: Context, name: K, ...args: Parameters<Events[K]>): void {
  const { mesh, events } = ctx
  queueMicrotask(() => {
    if (mesh.signal.aborted) return
    for (const listener of events.dispatch('emit', [name, ...args]))
      try {
        listener(...args)
      } catch (error) {
        mesh.diagnose(error)
      }
  })
}
