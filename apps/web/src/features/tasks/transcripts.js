// 最近看过的任务过程：重新打开时先显示已经取到的，再从上次的位置往后取。
import { fetchApi } from '../../lib/api.js'
import { mergeTranscriptPage } from '../../model/transcript-model.js'

const KEPT = 20
const kept = new Map()

/** 一份过程：events 已取到的事件，cursor 取到的位置，gap 中间有缺，loaded 取到过。 */
export function transcriptOf(mesh, taskId) {
  const key = JSON.stringify([mesh, taskId])
  const transcript = kept.get(key) ?? { mesh, taskId, events: [], cursor: 0, gap: false, loaded: false, loading: null }
  kept.delete(key)
  kept.set(key, transcript)
  if (kept.size > KEPT) kept.delete(kept.keys().next().value)
  return transcript
}

/** 并入一页，返回位置有没有往前走。 */
export function addPage(transcript, page) {
  const { rows, cursor, gap } = mergeTranscriptPage(transcript.events, transcript.cursor, page)
  const advanced = cursor > transcript.cursor
  Object.assign(transcript, { events: rows, cursor, gap: transcript.gap || gap, loaded: true })
  return advanced
}

/** 往后取一页，返回位置有没有往前走。同一时刻只取一次：预先取的和页面自己取的共用。 */
export function nextPage(transcript) {
  const { mesh, taskId, cursor } = transcript
  const load = async () => {
    const meshes = await fetchApi('transcript', { taskId, after: cursor }, mesh)
    const page = meshes?.find((item) => item.ok)?.result
    if (!Array.isArray(page?.events)) throw new Error('没有取到过程')
    return addPage(transcript, page)
  }
  transcript.loading ??= load().finally(() => {
    transcript.loading = null
  })
  return transcript.loading
}

/** 打开任务时和任务记录一起取，不等记录回来再开始。 */
export function preloadTranscript(mesh, taskId) {
  const transcript = transcriptOf(mesh, taskId)
  if (!transcript.loaded) void nextPage(transcript).catch(() => {})
}
