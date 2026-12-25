// 守护版本的比较。节点的版本在 info 的 result.version 里。

/** 比较两个版本号：1 表示 a 更新，-1 表示 a 更旧，0 一样。开头的 v 和预发布后缀不算。 */
export function compareSemver(a, b) {
  const parse = (v) =>
    String(v || '')
      .replace(/^v/, '')
      .split('-')[0]
      .split('.')
      .map((x) => parseInt(x, 10) || 0)

  const pa = parse(a)
  const pb = parse(b)
  const len = Math.max(pa.length, pb.length, 3)
  for (let i = 0; i < len; i++) {
    const na = pa[i] || 0
    const nb = pb[i] || 0
    if (na > nb) return 1
    if (na < nb) return -1
  }
  return 0
}

/** 版本落后：读到的节点里有比它更新的，本机也一样算。 */
export function isBehind(mesh, meshes) {
  const version = mesh?.ok && mesh.result?.version
  return Boolean(version) && (meshes ?? []).some((other) => other?.ok && other.result?.version && compareSemver(version, other.result.version) < 0)
}
