// 对话附件：选中即上传，按顺序逐个传；可移除、可重试，发送时一次取走。
import { useCallback, useEffect, useRef, useState } from 'react'
import { uploadAssistantFile } from './assistant-api.js'
import { admitFiles } from './assistant-chat-model.js'

/** 传上去的图片在这个页面里一直用本地预览，按附件编号找。 */
export const previews = new Map()

function release(item) {
  item.controller.abort()
  if (item.preview) URL.revokeObjectURL(item.preview)
}

export function useAttachments() {
  const [items, setItems] = useState([])
  const [notice, setNotice] = useState('')
  const itemsRef = useRef([])
  const seqRef = useRef(0)
  const chainRef = useRef(Promise.resolve())

  const commit = useCallback((next) => {
    itemsRef.current = next
    setItems(next)
  }, [])
  const patch = useCallback((key, change) => commit(itemsRef.current.map((item) => (item.key === key ? { ...item, ...change } : item))), [commit])

  const upload = useCallback(
    (key) => {
      chainRef.current = chainRef.current.then(async () => {
        const item = itemsRef.current.find((one) => one.key === key)
        if (!item) return
        patch(key, { status: 'uploading', progress: 0 })
        try {
          const done = await uploadAssistantFile(item.file, { signal: item.controller.signal, onProgress: (progress) => patch(key, { progress }) })
          patch(key, { status: 'done', progress: 1, id: done.id, image: done.image === true })
        } catch {
          if (!item.controller.signal.aborted) patch(key, { status: 'failed' })
        }
      })
    },
    [patch],
  )

  const add = useCallback(
    (files) => {
      const { accepted, reason } = admitFiles([...files], itemsRef.current.length)
      setNotice(reason)
      if (accepted.length === 0) return
      const added = accepted.map((file) => ({
        key: `file-${++seqRef.current}`,
        file,
        name: file.name || '图片',
        size: file.size,
        preview: file.type.startsWith('image/') ? URL.createObjectURL(file) : '',
        image: file.type.startsWith('image/'),
        status: 'waiting',
        progress: 0,
        controller: new AbortController(),
      }))
      commit([...itemsRef.current, ...added])
      for (const item of added) upload(item.key)
    },
    [commit, upload],
  )

  const remove = useCallback(
    (key) => {
      const item = itemsRef.current.find((one) => one.key === key)
      if (item) release(item)
      setNotice('')
      commit(itemsRef.current.filter((one) => one.key !== key))
    },
    [commit],
  )

  // 发送时取走全部附件；失败用 restore 放回，成功用 keep 把预览留给对话
  const take = useCallback(() => {
    const taken = itemsRef.current
    setNotice('')
    commit([])
    return taken
  }, [commit])
  const restore = useCallback((taken) => commit([...taken, ...itemsRef.current]), [commit])
  const keep = useCallback((taken) => {
    for (const { id, preview, image } of taken) {
      if (image && preview) previews.set(id, preview)
      else if (preview) URL.revokeObjectURL(preview)
    }
  }, [])

  useEffect(() => () => itemsRef.current.forEach(release), [])

  return { items, notice, add, remove, retry: upload, take, restore, keep }
}
