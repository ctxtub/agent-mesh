/**
 * 技能版本号的校验与递增。比 SemVer 宽松：prerelease 和 build 段只校验字符集，不拒绝空标识符和前导零。
 */

/** SemVer 校验正则（宽松子集：x.y.z + 可选 -prerelease + 可选 +build）。 */
export const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/

/**
 * 判定输入是否为合法 SemVer 字符串（先 trim 再匹配）。
 * 副作用：无。失败方式：不抛错；非字符串或不匹配返回 false。
 */
export function isValidSemver(v: unknown): boolean {
  return typeof v === 'string' && SEMVER.test(v.trim())
}

/**
 * 递增 patch 位并保留 prerelease/build 后缀；无法解析一律回落 '1.0.1'。
 * 副作用：无。失败方式：不抛错。
 */
export function bumpPatch(ver: unknown): string {
  if (typeof ver === 'string') {
    const m = /^(\d+)\.(\d+)\.(\d+)(.*)$/.exec(ver.trim())
    if (m) return `${m[1]}.${m[2]}.${Number(m[3]) + 1}${m[4] || ''}`
  }
  return '1.0.1'
}
