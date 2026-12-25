export function agentSettings(result, agent) {
  const installed = result?.installations?.find((row) => row.agent === agent)
  if (!installed) return null
  const current = result.current
  let status = 'pending'
  if (installed.drifted) status = 'drifted'
  else if (current && installed.eligible && installed.version === current.version) status = 'synced'
  return { path: installed.path, version: installed.version, distributedAt: installed.distributedAt, status, current }
}
