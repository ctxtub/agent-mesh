import { useEffect, useState } from 'react'
import { begin } from '../../lib/loading-bus.js'
import { addPage, nextPage, transcriptOf } from './transcripts.js'

const POLL_MS = 3000
/** 过程流连上后这么久没有内容，就改用轮询。 */
const STREAM_WAIT_MS = 3500
const MAX_PAGES = 100
const EMPTY = { events: [], status: 'idle', truncated: false, loaded: false }

/** 任务过程。live 为真时持续更新：先用过程流，不通时轮询。 */
export default function useTranscript({ mesh, taskId, live = true }) {
  const transcript = taskId ? transcriptOf(mesh, taskId) : null
  const [snapshot, setSnapshot] = useState(EMPTY)

  useEffect(() => {
    if (!transcript) return
    let alive = true
    let es
    let timer
    let pages = 0
    const end = transcript.loaded ? () => {} : begin()
    const publish = (status, truncated = transcript.gap) => {
      if (!alive) return
      setSnapshot({ transcript, events: transcript.events, status, truncated, loaded: true })
      end()
    }

    const poll = async () => {
      try {
        while (alive && (live || pages < MAX_PAGES)) {
          const advanced = await nextPage(transcript)
          if (!alive) return
          pages++
          publish(live ? 'polling' : 'streaming', transcript.gap || (!live && advanced && pages >= MAX_PAGES))
          if (!advanced) break
        }
      } catch {
        publish(transcript.events.length ? 'polling' : 'failed', true)
        if (alive && !live) timer = setTimeout(poll, POLL_MS)
      }
      if (alive && live) timer = setTimeout(poll, POLL_MS)
    }

    const stream = () => {
      let streamed = false
      let polling = false
      // 断开后 EventSource 按 Last-Event-ID 接着收
      const query = new URLSearchParams({ mesh: mesh ?? 'local', taskId, after: transcript.cursor })
      es = new EventSource(`api/transcript?${query}`)
      es.addEventListener('transcript', (e) => {
        try {
          const frame = JSON.parse(e.data)
          const seq = frame.seq ?? Number(e.lastEventId)
          if (!alive || !frame.event || !Number.isSafeInteger(seq)) return
          streamed = true
          addPage(transcript, { events: [{ seq, event: frame.event }] })
          publish('streaming')
        } catch {}
      })
      const fallback = () => {
        if (!alive || polling) return
        polling = true
        es.close()
        clearTimeout(timer)
        void poll()
      }
      timer = setTimeout(() => {
        if (!streamed) fallback()
      }, STREAM_WAIT_MS)
      es.onerror = () => {
        if (!streamed || es.readyState === EventSource.CLOSED) fallback()
      }
    }

    const start = async () => {
      // 预先取的那一页先用上，后面的从它的位置接着取
      await transcript.loading?.catch(() => {})
      if (!alive) return
      if (transcript.loaded) publish('streaming')
      if (live && typeof EventSource === 'function') stream()
      else void poll()
    }
    void start()

    return () => {
      alive = false
      end()
      es?.close()
      clearTimeout(timer)
    }
  }, [transcript, mesh, taskId, live])

  if (snapshot.transcript === transcript && transcript) return snapshot
  return transcript?.loaded ? { events: transcript.events, status: 'streaming', truncated: transcript.gap, loaded: true } : EMPTY
}
