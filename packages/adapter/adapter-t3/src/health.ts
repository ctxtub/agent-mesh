import { addAbortListener } from 'node:events'
import { statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { object } from '@agent-mesh/kernel/errors'
import { openDatabase } from '@agent-mesh/store'
import { readCredential } from './auth.ts'
import { type McpCredential, type RuntimeMode, runtimeModes, T3_ORIGIN, T3Error, T3McpClient } from './mcp-client.ts'

export type Target = { t3ProjectId: string; t3InstanceId: string; runtimeMode: RuntimeMode }
type ProbeGrant = McpCredential & { generation?: string }
const PROBE_TIMEOUT_MS = 2800

type Probe = {
  controller: AbortController
  waiters: number
  discovered: boolean
  result: Promise<Awaited<ReturnType<typeof capabilities>>>
}
const probes = new Map<string, Probe>()

function projectRoot(projectId: string): string {
  try {
    const db = openDatabase(join(homedir(), '.t3', 'userdata', 'statev2.sqlite'), { readonly: true })
    try {
      const row: unknown = db.prepare('SELECT workspace_root FROM projection_projects WHERE project_id = ? AND deleted_at IS NULL').get(projectId)
      if (object(row) && typeof row.workspace_root === 'string' && isAbsolute(row.workspace_root) && statSync(row.workspace_root).isDirectory())
        return row.workspace_root
    } finally {
      db.close()
    }
  } catch {
    // Do not publish database errors or details about other projects.
  }
  throw new T3Error('project', 'Configured T3 project or its workspace root is unavailable')
}

async function capabilities(client: T3McpClient, signal: AbortSignal) {
  const result = await client.call('orchestrator_capabilities', {}, signal)
  if (
    !object(result) ||
    !runtimeModes.includes(result.runtimeMode as RuntimeMode) ||
    !Array.isArray(result.providers) ||
    !object(result.features) ||
    result.features.cancellation !== true ||
    result.features.asyncPolling !== true ||
    result.features.incrementalThreadRead !== true
  )
    throw new T3Error('tools', 'T3 orchestration capability contract or permissions changed')
  return { mode: result.runtimeMode as RuntimeMode, providers: result.providers }
}

type Health = {
  credential: string
  tools: string
  instances: Record<string, string>
  project: string
  projectRoot?: string
  transport?: string
}

export function recordFailure(health: Health, error: unknown) {
  if (error instanceof T3Error && ['credential', 'tools', 'project', 'transport'].includes(error.kind)) {
    Object.assign(health, { [error.kind]: error.message })
  } else {
    health.transport = 'T3 health check failed'
  }
}

function checkGrant(grant: ProbeGrant, signal: AbortSignal, isCurrent?: () => boolean) {
  signal.throwIfAborted()
  if (isCurrent?.() === false) throw new T3Error('credential', 'T3 authorization generation changed')
  if (grant.expiresAt <= Date.now()) throw new T3Error('credential', 'T3 authorization expired')
}

async function probeCapabilities(origin: string, grant: ProbeGrant, health: Health, signal: AbortSignal) {
  const key = `${origin}\0${grant.generation ?? ''}\0${grant.token}`
  let pending = probes.get(key)
  if (!pending || pending.controller.signal.aborted) {
    const client = new T3McpClient(origin, grant)
    const controller = new AbortController()
    const bounded = AbortSignal.any([controller.signal, AbortSignal.timeout(PROBE_TIMEOUT_MS)])
    const probe: Probe = {
      controller,
      waiters: 0,
      discovered: false,
      result: client
        .discover(bounded)
        .then(() => {
          probe.discovered = true
          return capabilities(client, bounded)
        })
        .finally(() => {
          if (probes.get(key) === probe) probes.delete(key)
          // DELETE has its own deadline and does not hold up the probe result.
          void client.close()
        }),
    }
    probes.set(key, probe)
    pending = probe
  }
  const probe = pending
  probe.waiters++
  let listener: ReturnType<typeof addAbortListener> | undefined
  const aborted = new Promise<never>((_, reject) => {
    listener = addAbortListener(signal, () => reject(signal.reason))
  })
  try {
    return await Promise.race([probe.result, aborted])
  } finally {
    listener?.[Symbol.dispose]()
    if (--probe.waiters === 0 && signal.aborted) probe.controller.abort()
    if (probe.discovered) {
      health.credential = 'ok'
      health.tools = 'ok'
    }
  }
}

export async function probeEnvironment(
  grant: ProbeGrant,
  targets: Target[],
  health: Health,
  signal: AbortSignal,
  isCurrent?: () => boolean,
  origin = T3_ORIGIN,
) {
  checkGrant(grant, signal, isCurrent)
  const { mode, providers } = await probeCapabilities(origin, grant, health, signal)
  checkGrant(grant, signal, isCurrent)
  health.projectRoot = projectRoot(targets[0].t3ProjectId)
  health.project = 'ok'
  for (const target of targets) {
    const provider = providers.find((row) => object(row) && row.providerInstanceId === target.t3InstanceId)
    if (runtimeModes.indexOf(mode) < runtimeModes.indexOf(target.runtimeMode)) {
      health.instances[target.t3InstanceId] = 'T3 approved mode is below configured runtimeMode'
    } else {
      health.instances[target.t3InstanceId] =
        object(provider) && provider.canRunChildTask === true && (!Array.isArray(provider.runtimeModes) || provider.runtimeModes.includes(target.runtimeMode))
          ? 'ok'
          : 'Configured T3 instance or runtimeMode is unavailable'
    }
  }
  return mode
}

export function newHealth(targets: Target[]): Health {
  return {
    credential: 'unchecked',
    tools: 'unchecked',
    project: 'unchecked',
    instances: Object.fromEntries(targets.map((target) => [target.t3InstanceId, 'unchecked'])),
  }
}

export function activeGeneration(stateDir: string, generation: string) {
  return () => {
    try {
      return readCredential(stateDir)?.generation === generation
    } catch {
      return false
    }
  }
}
