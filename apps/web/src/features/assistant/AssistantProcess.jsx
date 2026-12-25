// 助理一轮的处理过程：步数随对话给出，展开后才读取明细；处理中直接显示正在做的一步。
import { useState } from 'react'
import ProcessFold from '../../components/session/Process.jsx'
import { useAssistantProcess } from './useAssistantProcess.js'

export default function AssistantProcess({ id, steps, live = false }) {
  const [open, setOpen] = useState(false)
  const [loaded, setLoaded] = useState(false)
  // version 里带上 live：轮次结束后重取一次，拿到收尾状态
  const active = open || live || loaded
  const { turn, truncated, error } = useAssistantProcess(id, { active, version: `${live}:${steps}` })
  return (
    <ProcessFold
      turn={turn}
      total={steps}
      isRunning={live}
      truncated={truncated}
      loading={!turn && !error}
      error={error}
      onOpenChange={(next) => {
        setOpen(next)
        if (next) setLoaded(true)
      }}
    />
  )
}
