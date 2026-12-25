// 宿主索引的运行时存储：api.js 在每次 info 观察返回时登记，Avatar 订阅读取。
// 变化时通知订阅者，头像先于 info 渲染时也能随后换成宿主图标。
import { indexAgentHosts } from './agent-hosts.js'

let index = new Map()
const listeners = new Set()

export const agentHostIndex = () => index
export const subscribeAgentHosts = (listener) => {
  listeners.add(listener)
  return () => listeners.delete(listener)
}
export function registerAgentHosts(meshes) {
  index = indexAgentHosts(index, meshes)
  for (const l of listeners) l()
}
