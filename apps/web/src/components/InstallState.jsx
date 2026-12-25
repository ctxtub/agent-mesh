// 技能或 MCP 在一个 Agent 上装着的版本；与库里不一致时带状态。
import Status from './Status.jsx'
import Version from './Version.jsx'

export default function InstallState({ version, state, error }) {
  return (
    <span className="inline-flex shrink-0 items-center gap-1.5">
      <Version value={version} />
      {state === 'ok' ? null : <Status domain="install" value={state} title={error ?? ''} />}
    </span>
  )
}
