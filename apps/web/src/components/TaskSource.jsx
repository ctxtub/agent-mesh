import { sourceName } from '../model/conversation-model.js'
import AgentRef from './AgentRef.jsx'

// 任务来源：Agent、助理、管理员和本机命令行同一种写法。
export default function TaskSource({ from, display = 'adaptive' }) {
  return <AgentRef display={display} node={from?.node} agent={sourceName(from) || undefined} />
}
