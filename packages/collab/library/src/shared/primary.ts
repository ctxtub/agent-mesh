import type { PeerClient } from '@agent-mesh/infra/peer-client'
import { now } from '@agent-mesh/kernel/crypto'
import { ensure } from '@agent-mesh/kernel/errors'

export const SWEEP_INTERVAL = 60000

type Loose = Record<string, any>
export type PeerRpc = Pick<PeerClient, 'rpc'>

/** 随停机一起取消的节点间请求；否则同步途中停机，要等对方应答或请求超时。 */
export function untilStopped(peer: PeerRpc, stop: AbortSignal): PeerRpc {
  return {
    rpc: (target, method, params, signal, maxBytes, timeoutMs) =>
      peer.rpc(target, method, params, signal ? AbortSignal.any([stop, signal]) : stop, maxBytes, timeoutMs),
  }
}

export async function proxyPrimary(
  lib: { peer: PeerRpc; c: Loose; peerKey: string },
  method: string,
  timeoutMs: number,
  maxBytes: number,
  op: string,
  args: Loose,
  origin?: Loose,
): Promise<unknown> {
  ensure(lib.peer, 'Peer transport is unavailable', -32004)
  const key = lib.peerKey
  ensure(lib.c.peers && lib.c.peers[key], `Peer ${key} is not configured`, -32004)
  return lib.peer.rpc(key, method, { op, args, origin }, AbortSignal.timeout(timeoutMs), maxBytes)
}

export function libraryOrigin(config: Loose, source?: Loose) {
  const id = config.nodeId
  return {
    nodeId: id,
    ...(source?.agentId ? { agentId: source.agentId } : {}),
    ...(source?.localAgentId ? { localAgentId: source.localAgentId } : {}),
    ...(source?.taskId ? { taskId: source.taskId } : {}),
    writtenAt: now(),
  }
}
