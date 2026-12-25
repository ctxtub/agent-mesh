// 页面上的一份查询：先回来的节点先显示，都答过一遍才算问全。
//   meshes   各节点的结果
//   settled  要问的节点都答过一遍，上次打开时答的也算。为假时没有的可能还在路上，不能写“没有”“0 个”
//   current  这次打开页面、回到前台或保存改动之后问过一遍。为假时不能写“找不到某一条”，它可能刚建好
//   error    整次没取到的原因，留到下次取到为止
import { api, cachedApi, isCurrent, registerNodeAliases } from './api.js'
import { mergeNodeResult, orderedNodes, shouldSubscribePartial } from './progressive-meshes.js'
import { requestCache, requestKey } from './request-cache.js'

/** 开头的状态：有上次的完整结果就先用它。 */
export function openQuery(section, params, mesh) {
  const last = cachedApi(section, params, mesh)
  return { meshes: last ?? [], settled: last !== undefined, current: isCurrent(section, params, mesh), error: '' }
}

/**
 * 问一遍，有结果就用 update 改状态。done 在问完时完成，stop 之后不再改状态。
 * progressive 为假时不给半截结果，等全部回来一次换上。
 */
export function runQuery(section, params, mesh, { progressive = true, update }) {
  let alive = true
  // 上次没取到的继续写着原因，不来回变
  if (!isCurrent(section, params, mesh)) update((s) => (s.current && !s.error ? { ...s, current: false } : s))
  const answered = api(section, params, mesh)
  const unsubscribe = shouldSubscribePartial(mesh, progressive)
    ? requestCache.subscribe(requestKey(section, params, mesh), (partial) => {
        if (!alive) return
        registerNodeAliases(partial, section)
        // 先回来的节点换上新的，其余沿用旧的
        const nodes = orderedNodes(cachedApi('info', {}, 'all') ?? partial)
        update((s) => ({ ...s, meshes: partial.reduce((rows, m) => mergeNodeResult(nodes, rows, m, m), s.meshes), error: '' }))
      })
    : () => {}
  const done = answered.then(
    (meshes) => {
      registerNodeAliases(meshes, section)
      if (alive) update(() => ({ meshes, settled: true, current: true, error: '' }))
    },
    (e) => {
      if (alive) update((s) => ({ ...s, settled: true, current: true, error: e?.message ?? String(e) }))
    },
  )
  return {
    done,
    stop() {
      alive = false
      unsubscribe()
    },
  }
}
