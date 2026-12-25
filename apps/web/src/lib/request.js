// 访问控制台服务端：断网、登录过期和没有正常返回时统一给出提示，服务端给出的错误原样抛出。
import { signedIn, signInExpired } from './sign-in.js'

export class RequestError extends Error {
  constructor(message, { status = 0, code } = {}) {
    super(message)
    this.name = 'RequestError'
    this.status = status
    this.code = code
  }
}

async function exchange(path, init, fetchImpl = fetch) {
  // 带上这个头，登录过期时公网入口回 401，不带则把请求转去登录页，页面读不到
  const headers = { 'x-requested-with': 'XMLHttpRequest', ...init?.headers }
  const response = await fetchImpl(path, { ...init, headers }).catch(() => {
    throw new RequestError('连不上控制台，请检查网络后重试')
  })
  const { status } = response
  if (status === 401) {
    signInExpired()
    throw new RequestError('登录已过期，请重新登录', { status })
  }
  const data = await response.json().catch(() => null)
  if (!response.ok || !data || data.error) throw new RequestError(data?.error || `控制台没有正常返回（HTTP ${status}）`, { status, code: data?.code })
  signedIn()
  return { data, tag: response.headers?.get('x-result') }
}

export const request = async (path, init, fetchImpl) => (await exchange(path, init, fetchImpl)).data

const jsonPost = (body, headers) => ({ method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) })
export const postJson = (path, body, { headers, fetchImpl } = {}) => request(path, jsonPost(body, headers), fetchImpl)

/** 反复查询的结果留一份：内容没变时服务端只回一个标记，不再重传。 */
const LAST_MAX = 40
const last = new Map()
export async function pollJson(path, body, { headers, fetchImpl } = {}) {
  const key = JSON.stringify([path, body])
  const known = last.get(key)
  const { data, tag } = await exchange(path, jsonPost(body, { ...headers, ...(known ? { 'x-known-result': known.tag } : {}) }), fetchImpl)
  const result = known && data.unchanged === true ? known : { tag, data }
  last.delete(key)
  if (result.tag) last.set(key, result)
  if (last.size > LAST_MAX) last.delete(last.keys().next().value)
  return result.data
}
