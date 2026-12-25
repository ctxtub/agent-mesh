import { BlockRow, CopyValue, EmptyCard, PropRow, Section, TextBlock } from '../../components/DetailKit.jsx'
import PageLoading from '../../components/PageLoading.jsx'
import Status from '../../components/Status.jsx'
import Version from '../../components/Version.jsx'
import { useMeshes } from '../../hooks/useMeshes.js'
import { meshValue } from '../../lib/api.js'
import { fmtTime } from '../../lib/format.js'
import { agentSettings } from './settings-model.js'

export default function AgentSettings({ row, tick }) {
  const { meshes, settled, error } = useMeshes('settings', {}, meshValue(row.mesh), tick)
  const selected = meshes[0]
  if (!settled && !selected) return <PageLoading inline />
  if (!selected?.ok) return <div className="notice error">{error || selected?.error || '设定读取失败'}</div>
  const settings = agentSettings(selected.result, row.agent)
  if (!settings) return <EmptyCard>未分发全局设定</EmptyCard>
  const { current } = settings
  return (
    <>
      <Section>
        <PropRow label="状态" value={<Status domain="settingsSync" value={settings.status} title="" />} />
        <PropRow label="版本" value={settings.version ? <Version value={settings.version} /> : null} />
        <PropRow label="下发时间" value={settings.distributedAt ? fmtTime(settings.distributedAt) : null} />
        <BlockRow label="说明文件">
          <CopyValue text={settings.path} />
        </BlockRow>
      </Section>
      {current ? (
        <Section title="全局设定" action={<Version value={current.version} />}>
          <TextBlock text={current.text} />
        </Section>
      ) : null}
    </>
  )
}
