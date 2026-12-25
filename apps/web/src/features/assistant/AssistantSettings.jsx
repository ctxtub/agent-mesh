// 助理「设置」面板（#/assistant/settings[/<项>]）：首页分「助理配置」「连接渠道」「运行记录」「当前设备」四组，每项一行，点开是同样的属性行。
// 新增渠道或选项只在这里加一行。改动立即生效并留下修改记录；「当前设备」里的通知保存在当前浏览器。
import { useContext, useEffect, useState, useSyncExternalStore } from 'react'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { ItemRow, PropRow, Section, TextBlock, Timeline } from '../../components/DetailKit.jsx'
import ModelName from '../../components/ModelName.jsx'
import Pager from '../../components/Pager.jsx'
import { fmtCount, fmtShort } from '../../lib/format.js'
import { Fields, FormPage, SelectRow, SwitchRow, useSaving } from './AssistantForm.jsx'
import { DetailPage, MissingPage, PanelContext, PanelEmpty, PanelError, PanelLayers, PanelLoading, ToolRow } from './AssistantKit.jsx'
import { changeAssistantSettings, fetchAssistantPanel, restoreAssistantSettings } from './assistant-api.js'
import { assistantHref, panelLoading } from './assistant-model.js'
import { getNotifySnapshot, requestNotifyPermission, sendTestNotification, subscribeNotify, testNotifySound, updateNotifyPrefs } from './assistant-notify.js'
import {
  brainStateLabel,
  channelStateLabel,
  groupTools,
  LOG_FILTERS,
  normalizeLogsPanel,
  normalizeSettingsOptions,
  normalizeSettingsPanel,
  PANEL_PAGE_SIZE,
  RECALL_BUDGET_LABELS,
  settingName,
  settingValue,
  toolLabel,
  toolOrigins,
  VOICE_BARGE_IN_LABELS,
} from './assistant-panels-model.js'
import { useAssistantPanel } from './useAssistantPanel.js'

const settingHref = (...path) => assistantHref('settings', ...path)
const onOff = (value) => (value ? '已开启' : '已关闭')
const sourceLabel = (custom) => (custom ? '已自定义' : '默认')
const executorName = (executor) => (executor === 'auto' ? '自动选择' : executor)

// ── 助理配置 ──

const PERSONA_TEXTS = { persona: ['人设', 'persona'], rules: ['对话规则', 'rules'], execution: ['派发规则', 'executionRules'] }

const MAX_TEXT = 60000

function TextForm({ title, field, text, save }) {
  const { leave } = useContext(PanelContext)
  const [origin] = useState(text)
  const [value, setValue] = useState(text)
  const submit = async () => {
    if (await save.run({ [field]: value })) leave()
  }
  return (
    <FormPage title={`编辑${title}`} dirty={value !== origin} saving={save.saving} error={save.error} onSubmit={submit}>
      <Fields>
        <Textarea
          aria-label={title}
          required
          maxLength={MAX_TEXT}
          value={value}
          onChange={(e) => setValue(e.target.value)}
          className="min-h-80 leading-relaxed"
        />
      </Fields>
    </FormPage>
  )
}

function PersonaPage({ settings, part, editing, save }) {
  const text = PERSONA_TEXTS[part]
  if (text) {
    const [title, field] = text
    // 派发规则随版本更新，不能改
    const fixed = part === 'execution'
    if (editing && !fixed) return <TextForm title={title} field={field} text={settings[field]} save={save} />
    return (
      <DetailPage
        title={title}
        footer={
          fixed ? null : (
            <>
              <Button asChild size="sm" variant="outline">
                <a href={settingHref('persona', part, 'edit')}>编辑</a>
              </Button>
              {settings[`${field}Custom`] ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={save.saving}
                  onClick={() => window.confirm(`确定把${title}恢复成默认内容？`) && void save.run({ [field]: null })}
                >
                  恢复默认
                </Button>
              ) : null}
            </>
          )
        }
      >
        <PanelError>{save.error}</PanelError>
        <Section>
          <TextBlock text={settings[field]} />
        </Section>
      </DetailPage>
    )
  }
  return (
    <DetailPage title="人设与规则">
      <Section>
        <PropRow label="人设" value={sourceLabel(settings.personaCustom)} href={settingHref('persona', 'persona')} />
        <PropRow label="对话规则" value={sourceLabel(settings.rulesCustom)} href={settingHref('persona', 'rules')} />
        <PropRow label="派发规则" value="默认" href={settingHref('persona', 'execution')} />
      </Section>
    </DetailPage>
  )
}

// 可选的模型、执行者和音色，打开对应页面时取一次；取不到时只列当前值
function useSettingsOptions() {
  const [options, setOptions] = useState(() => normalizeSettingsOptions(null))
  useEffect(() => {
    let alive = true
    fetchAssistantPanel('options')
      .then((raw) => alive && setOptions(normalizeSettingsOptions(raw)))
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [])
  return options
}
const named = (list) => list.map((item) => [item, item])
const labelled = (key, values) => values.map((value) => [value, settingValue(key, value)])

function BrainPage({ settings: { brain, memory, model }, save }) {
  const options = useSettingsOptions()
  return (
    <DetailPage title="模型与记忆">
      <PanelError>{save.error || (brain.state === 'error' ? brain.reason : '')}</PanelError>
      <Section title="模型">
        <PropRow label="状态" value={save.saving ? '正在保存…' : brainStateLabel(brain.state)} tone={brain.state === 'error' ? 'bad' : ''} />
        <SelectRow
          id="brain-model"
          label="使用模型"
          value={model || brain.model}
          options={named(options.models)}
          disabled={save.saving}
          onChange={(value) => save.run({ 'brain.model.id': value })}
        />
        {brain.contextTokens !== null ? <PropRow label="对话长度" value={`${fmtCount(brain.contextTokens)} tokens`} /> : null}
        {brain.compactedAt ? <PropRow label="上次整理对话" value={fmtShort(brain.compactedAt)} /> : null}
        <PropRow label="引擎" value={brain.version ? `DSH ${brain.version}` : 'DSH'} />
      </Section>
      <Section title="长期记忆">
        <SwitchRow
          id="memory-enabled"
          label="启用"
          checked={memory.enabled}
          disabled={save.saving}
          onCheckedChange={(enabled) => save.run({ 'memory.enabled': enabled })}
        />
        {memory.enabled ? (
          <>
            <SelectRow
              id="memory-budget"
              label="每次回忆"
              value={memory.recallBudget}
              options={Object.entries(RECALL_BUDGET_LABELS)}
              disabled={save.saving}
              onChange={(value) => save.run({ 'memory.recallBudget': value })}
            />
            <PropRow label="记忆库" value={memory.mcp} />
          </>
        ) : null}
      </Section>
    </DetailPage>
  )
}

function DispatchPage({ settings, save }) {
  const options = useSettingsOptions()
  const row = (id, label, key, value, list, convert = Number) => (
    <SelectRow
      id={id}
      label={label}
      value={value}
      options={list.some(([v]) => v === value) ? list : [[value, settingValue(key, value)], ...list]}
      disabled={save.saving}
      onChange={(next) => save.run({ [key]: convert(next) })}
    />
  )
  return (
    <DetailPage title="派发方式">
      <PanelError>{save.error}</PanelError>
      <Section>
        {row('dispatch-executor', '默认交给', 'executor', settings.executor, [['auto', '自动选择'], ...named(options.executors)], String)}
        {row('dispatch-max', '同时进行', 'maxRunning', settings.maxRunning, labelled('maxRunning', [1, 2, 3, 4, 5, 6, 8, 10]))}
        {row('dispatch-stall', '多久没进展提醒', 'stallMinutes', settings.stallMinutes, labelled('stallMinutes', [10, 20, 30, 60, 120]))}
      </Section>
    </DetailPage>
  )
}

function ToolsPage({ settings }) {
  return (
    <DetailPage title="助理工具">
      {groupTools(settings.tools).map(({ group, items }) => (
        <Section key={group} title={group} count={items.length}>
          {items.map((tool) => (
            <ToolRow key={tool.name} label={toolLabel(tool.name)} name={tool.name} description={tool.description} usage={toolOrigins(tool.origins)} />
          ))}
        </Section>
      ))}
    </DetailPage>
  )
}

// ── 连接渠道 ──

// 连接只启停；地址、账号和密钥在主节点配置文件里。
function ConnectionSwitch({ setting, name, settings, save }) {
  const enabled = settings.switches[setting]
  if (enabled === undefined) return null
  return (
    <SwitchRow
      id="connection-enabled"
      label="启用"
      checked={enabled}
      disabled={save.saving}
      onCheckedChange={(next) => (next || window.confirm(`确认停用${name}？`)) && void save.run({ [setting]: next })}
    />
  )
}

// 只有这个渠道才有的工具，没有时不显示
function OwnTools({ tools }) {
  return tools.length > 0 ? (
    <Section title="专属工具" count={tools.length}>
      {tools.map((tool) => (
        <ToolRow key={tool.name} label={toolLabel(tool.name)} name={tool.name} description={tool.description} />
      ))}
    </Section>
  ) : null
}

function ChannelPage({ channel, settings, save }) {
  const { name } = channel
  const setting = `channels.${channel.kind}.enabled`
  return (
    <DetailPage title={name}>
      <PanelError>{save.error}</PanelError>
      <Section title="状态">
        {setting in settings.switches ? (
          <ConnectionSwitch setting={setting} name={name} settings={settings} save={save} />
        ) : (
          <PropRow label="启用" value={onOff(channel.enabled)} />
        )}
        <PropRow label="连接" value={channelStateLabel(channel)} tone={channel.state === 'error' ? 'bad' : ''} />
        <PropRow label="最后收到" value={fmtShort(channel.lastInboundAt) || '还没有收到过'} />
        {channel.lastError ? <PropRow label="最后错误" value={channel.lastError} tone="bad" /> : null}
      </Section>
      <OwnTools tools={settings.tools.filter((tool) => tool.group === name)} />
    </DetailPage>
  )
}

const voiceState = (voice) => (voice.inCall ? '通话中' : onOff(voice.enabled))

function VoicePage({ voice, settings, save }) {
  const { voices } = useSettingsOptions()
  const locked = save.saving || voice.inCall
  return (
    <DetailPage title="语音通话">
      <PanelError>{save.error}</PanelError>
      <Section title="通话">
        {voice.inCall ? <PropRow label="状态" value="通话中" /> : <ConnectionSwitch setting="voice.enabled" name="语音通话" settings={settings} save={save} />}
        {voice.hasApiKey ? null : <PropRow label="密钥" value="未配置" tone="bad" />}
        <SelectRow
          id="voice-name"
          label="音色"
          value={voice.voice}
          options={named(voices)}
          disabled={locked}
          onChange={(value) => save.run({ 'voice.voice': value })}
        />
        <SelectRow
          id="voice-barge"
          label="说话时打断"
          value={voice.bargeIn}
          options={Object.entries(VOICE_BARGE_IN_LABELS)}
          disabled={locked}
          onChange={(value) => save.run({ 'voice.bargeIn': value })}
        />
        <PropRow label="模型" value={voice.model ? <ModelName model={voice.model} /> : null} />
      </Section>
    </DetailPage>
  )
}

// ── 当前设备 ──

const PERMISSION_LABELS = { granted: '已允许', default: '未授权', denied: '已拒绝', unsupported: '不支持' }
const NOTIFY_EVENTS = [
  ['decision', '等你决定'],
  ['reply', '助理回复'],
  ['complete', '任务结束'],
]
const notifyOn = (prefs) => prefs.notification || prefs.sound

function NotifyPage() {
  const { prefs, permission } = useSyncExternalStore(subscribeNotify, getNotifySnapshot)
  const [feedback, setFeedback] = useState({ bad: false, text: '' })
  const report = (res, text) => setFeedback(res.ok ? { bad: false, text } : { bad: true, text: res.reason })
  const askPermission = async () => {
    if ((await requestNotifyPermission()) === 'denied') setFeedback({ bad: true, text: '浏览器已拒绝通知权限，请在站点设置中允许' })
  }

  return (
    <DetailPage
      title="通知"
      footer={
        <>
          <Button type="button" variant="outline" size="sm" onClick={async () => report(await sendTestNotification(), '已发送测试通知')}>
            发送测试通知
          </Button>
          <Button type="button" variant="outline" size="sm" onClick={async () => report(await testNotifySound('decision'), '已播放提示音')}>
            试听
          </Button>
          {feedback.text ? (
            <output className={feedback.bad ? 'text-ui-caption text-bad' : 'text-ui-caption text-muted-foreground'}>{feedback.text}</output>
          ) : null}
        </>
      }
    >
      <Section title="提醒方式">
        <SwitchRow
          id="notify-system"
          label="系统通知"
          value={prefs.notification && permission !== 'granted' ? PERMISSION_LABELS[permission] : ''}
          tone="bad"
          checked={prefs.notification}
          disabled={permission === 'unsupported' && !prefs.notification}
          onCheckedChange={(checked) => updateNotifyPrefs({ notification: checked })}
        />
        {permission === 'default' && prefs.notification ? (
          <PropRow label="通知权限">
            <Button type="button" variant="outline" size="sm" onClick={() => void askPermission()}>
              申请权限
            </Button>
          </PropRow>
        ) : null}
        <SwitchRow id="notify-sound" label="提示音" checked={prefs.sound} onCheckedChange={(checked) => updateNotifyPrefs({ sound: checked })} />
        {prefs.sound ? (
          <PropRow label="音量" htmlFor="notify-volume" value={`${prefs.volume}%`}>
            <input
              id="notify-volume"
              type="range"
              min={0}
              max={100}
              step={5}
              value={prefs.volume}
              onChange={(e) => updateNotifyPrefs({ volume: Number(e.target.value) })}
              className="assistant-range h-1.5 w-36 cursor-pointer accent-brand"
            />
          </PropRow>
        ) : null}
      </Section>
      <Section title="提醒哪些事">
        {NOTIFY_EVENTS.map(([key, label]) => (
          <SwitchRow
            key={key}
            id={`notify-event-${key}`}
            label={label}
            checked={prefs.events[key]}
            onCheckedChange={(checked) => updateNotifyPrefs({ events: { [key]: checked } })}
          />
        ))}
      </Section>
    </DetailPage>
  )
}

// ── 运行记录 ──

function LogList({ level, page, onPage }) {
  const { data, loading, error } = useAssistantPanel('logs', { page, level: level === 'all' ? undefined : level, normalize: normalizeLogsPanel })
  return (
    <>
      <PanelError>{error}</PanelError>
      {!data && loading ? <PanelLoading /> : null}
      {data?.items.length === 0 ? <PanelEmpty>没有日志</PanelEmpty> : null}
      {data?.items.length > 0 ? (
        <Section>
          <Timeline items={data.items} />
        </Section>
      ) : null}
      <div className="px-4">
        <Pager size={PANEL_PAGE_SIZE} page={page} pages={data?.pages ?? 1} onPage={onPage} />
      </div>
    </>
  )
}

function LogsPage() {
  const [{ level, page }, setView] = useState({ level: 'all', page: 1 })
  return (
    <DetailPage title="运行日志">
      <Section>
        <SelectRow id="log-level" label="等级" value={level} options={LOG_FILTERS} onChange={(next) => setView({ level: next, page: 1 })} />
      </Section>
      <LogList key={`${level}:${page}`} level={level} page={page} onPage={(next) => setView({ level, page: next })} />
    </DetailPage>
  )
}

const changesTitle = (entry, channels) => entry.changes.map((c) => settingName(c.key, channels)).join('、')

function HistoryPage({ settings, current, id, save }) {
  const { history, channels } = settings
  if (!id) {
    return (
      <DetailPage title="修改记录">
        {history.length === 0 ? (
          <PanelEmpty>还没有改过设置</PanelEmpty>
        ) : (
          <Section>
            {history.map((entry) => (
              <ItemRow
                key={entry.id}
                href={settingHref('history', entry.id)}
                tone="na"
                title={changesTitle(entry, channels)}
                summary={entry.changes.map((c) => `从${settingValue(c.key, c.from)}改成${settingValue(c.key, c.to)}`).join('，')}
                meta={fmtShort(entry.at)}
              />
            ))}
          </Section>
        )}
      </DetailPage>
    )
  }
  const entry = history.find((item) => item.id === id)
  if (!entry) {
    return (
      <MissingPage title="修改记录" shape="props" current={current}>
        找不到这条修改记录
      </MissingPage>
    )
  }
  return (
    <DetailPage
      title={changesTitle(entry, channels)}
      footer={
        <>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={save.saving}
            onClick={() => window.confirm('确定改回这次修改之前的内容？') && void save.restore(entry.id)}
          >
            {save.saving ? '正在保存…' : '改回之前的'}
          </Button>
          {save.restored === entry.id ? <output className="text-ui-caption text-muted-foreground">已改回</output> : null}
        </>
      }
    >
      <PanelError>{save.error}</PanelError>
      <Section>
        <PropRow label="修改时间" value={fmtShort(entry.at)} />
      </Section>
      {entry.changes.map((c) => (
        <Section key={c.key} title={settingName(c.key, channels)}>
          <PropRow label="修改前" value={settingValue(c.key, c.from)} />
          <PropRow label="修改后" value={settingValue(c.key, c.to)} />
        </Section>
      ))}
    </DetailPage>
  )
}

// ── 首页 ──

// 改完立即取一次最新设置；换页时上一页的报错不带过去
function useSettingsSave(refresh, page) {
  const { saving, error, run } = useSaving()
  const [last, setLast] = useState({ page: '', restored: '' })
  const send = (request, restored = '') => {
    setLast({ page, restored: '' })
    return run(async () => {
      await request()
      await refresh()
      setLast({ page, restored })
    })
  }
  return {
    saving,
    error: last.page === page ? error : '',
    restored: last.restored,
    run: (changes) => send(() => changeAssistantSettings(changes)),
    restore: (id) => send(() => restoreAssistantSettings(id), id),
  }
}

export default function AssistantSettings({ detail }) {
  const { data, loading, current, error, unavailable, refresh } = useAssistantPanel('settings', { normalize: normalizeSettingsPanel })
  const { prefs } = useSyncExternalStore(subscribeNotify, getNotifySnapshot)
  const save = useSettingsSave(refresh, detail.join('/'))

  if (unavailable) return <PanelEmpty>助理未启用</PanelEmpty>

  const settings = data ?? normalizeSettingsPanel(null)
  // 只有主节点本机控制台能用语音，其他控制台收不到这一段
  const voice = settings.voice?.enabled || settings.voice?.hasApiKey ? settings.voice : null
  const channelBad = (channel) => channel.enabled && channel.state === 'error'

  const page = () => {
    const [key, part, mode] = detail
    if (key === 'notify') return <NotifyPage />
    if (key === 'logs') return <LogsPage />
    if (!data) {
      return (
        <DetailPage title={panelLoading('settings', detail).title}>
          <PanelError>{error}</PanelError>
          {loading ? <PanelLoading shape={panelLoading('settings', detail).shape} /> : null}
        </DetailPage>
      )
    }
    if (key === 'persona') return <PersonaPage settings={settings} part={part} editing={mode === 'edit'} save={save} />
    if (key === 'brain') return <BrainPage settings={settings} save={save} />
    if (key === 'dispatch') return <DispatchPage settings={settings} save={save} />
    if (key === 'tools') return <ToolsPage settings={settings} />
    if (key === 'history') return <HistoryPage settings={settings} current={current} id={part} save={save} />
    if (key === 'voice' && voice) return <VoicePage voice={voice} settings={settings} save={save} />
    const channel = key === 'channel' ? settings.channels.find((item) => item.kind === part) : null
    if (channel) return <ChannelPage channel={channel} settings={settings} save={save} />
    return (
      <MissingPage title="设置" shape="props" current={current} error={error}>
        没有这一项设置
      </MissingPage>
    )
  }

  return (
    <PanelLayers detail={detail.length > 0 ? page() : null}>
      <PanelError>{error}</PanelError>
      {!data && loading ? <PanelLoading shape="props" /> : null}
      {data ? (
        <>
          <Section title="助理配置">
            <PropRow label="人设与规则" value={sourceLabel(settings.personaCustom || settings.rulesCustom)} href={settingHref('persona')} />
            <PropRow
              label="模型与记忆"
              value={brainStateLabel(settings.brain.state)}
              tone={settings.brain.state === 'error' ? 'bad' : ''}
              href={settingHref('brain')}
            />
            <PropRow label="派发方式" value={executorName(settings.executor)} href={settingHref('dispatch')} />
            <PropRow label="助理工具" value={`${settings.tools.length} 个`} href={settingHref('tools')} />
          </Section>
          {settings.channels.length > 0 || voice ? (
            <Section title="连接渠道">
              {settings.channels.map((channel) => (
                <PropRow
                  key={channel.kind}
                  label={channel.name}
                  value={channelStateLabel(channel)}
                  tone={channelBad(channel) ? 'bad' : ''}
                  href={settingHref('channel', channel.kind)}
                />
              ))}
              {voice ? (
                <PropRow
                  label="语音通话"
                  value={voice.hasApiKey ? voiceState(voice) : '未配置密钥'}
                  tone={voice.hasApiKey ? '' : 'bad'}
                  href={settingHref('voice')}
                />
              ) : null}
            </Section>
          ) : null}
        </>
      ) : null}
      {data ? (
        <Section title="运行记录">
          <PropRow label="运行日志" href={settingHref('logs')} />
          <PropRow label="修改记录" value={settings.history.length > 0 ? fmtShort(settings.history[0].at) : '没有改过'} href={settingHref('history')} />
        </Section>
      ) : null}
      {data || !loading ? (
        <Section title="当前设备">
          <PropRow label="通知" value={onOff(notifyOn(prefs))} href={settingHref('notify')} />
        </Section>
      ) : null}
    </PanelLayers>
  )
}
