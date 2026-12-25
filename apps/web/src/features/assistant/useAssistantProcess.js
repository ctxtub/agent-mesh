// 助理一轮的处理过程：展开时读取，处理中的轮次随步数变化更新。
import { useEffect, useMemo, useState } from 'react'
import { assembleProcess } from '../../model/transcript-model.js'
import { fetchAssistantPanel } from './assistant-api.js'

export function useAssistantProcess(id, { active, version }) {
  const [state, setState] = useState({ events: [], truncated: false, error: '' })
  // biome-ignore lint/correctness/useExhaustiveDependencies: version 变化表示又有新步骤，需要重取
  useEffect(() => {
    if (!active) return undefined
    let current = true
    fetchAssistantPanel('process', { id }).then(
      ({ events = [], truncated = false }) => current && setState({ events, truncated, error: '' }),
      (error) => current && setState((previous) => ({ ...previous, error: error?.message ?? '加载失败' })),
    )
    return () => {
      current = false
    }
  }, [id, active, version])
  const turn = useMemo(() => assembleProcess(state.events).turns[0] ?? null, [state.events])
  return { turn, truncated: state.truncated, error: state.error }
}
