// 任务与待决策条目：总览和任务列表共用。

import { ItemRow } from '../../components/DetailKit.jsx'
import { fmtElapsed, fmtShort } from '../../lib/format.js'
import { plainText } from '../../lib/plain-text.js'
import { orderedTimeline, pendingEntryHref, pendingEntryMeta, workDetailHref, workMeta, workNote, workTag } from './assistant-model.js'

const lastText = (work) => orderedTimeline(Array.isArray(work?.timeline) ? work.timeline : [])[0]?.text ?? ''
// 列表摘要压成纯文本一行，去掉 Markdown 标记
const plainSummary = (text) => plainText(text).slice(0, 200)
// 待决策条目的摘要：有任务时沿用任务简介（动作标题与任务标题不同时用动作标题），没有任务的孤立决策用动作的说明
function pendingSummary({ work, action }) {
  if (!work) return action?.brief ? plainSummary(action.brief) : ''
  return plainSummary(action?.title && action.title !== work.title ? action.title : work.brief)
}

// tagged：各种状态混排时把状态写成标题旁的标签，摘要里不再重复
export function WorkItem({ work, now, ended = false, mixed = false, tagged = false }) {
  const meta = workMeta(work, now)
  const tag = tagged ? workTag(work) : null
  const text = plainSummary(work.recheck?.text || (ended && work.conclusion) || lastText(work) || work.brief)
  return (
    <ItemRow
      href={workDetailHref(work)}
      tone={meta.tone}
      status={tag?.label ?? meta.label}
      tag={tag}
      title={work.title}
      summary={[work.recheck || tagged ? '' : workNote(work, now, mixed), text].filter(Boolean).join(' · ')}
      meta={work.recheck ? meta.label : ended ? fmtShort(work.updatedAt, now) : fmtElapsed(work.createdAt, now)}
    />
  )
}

export function PendingItem({ entry, now }) {
  const meta = pendingEntryMeta(entry)
  return (
    <ItemRow
      href={pendingEntryHref(entry)}
      tone={meta.tone}
      status={meta.label}
      title={entry.work?.title || entry.action?.title || '未命名任务'}
      summary={pendingSummary(entry)}
      meta={fmtElapsed(entry.work?.createdAt ?? entry.action?.createdAt, now)}
    />
  )
}
