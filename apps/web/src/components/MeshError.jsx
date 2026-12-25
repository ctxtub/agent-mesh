// mesh 级观察失败提示列表：数据来自 api.js 的 errorBoxes。
import { CircleAlert } from 'lucide-react'
import { errorBoxes, meshLabel, offlineBoxes } from '../lib/api.js'
import NodeRef from './NodeRef.jsx'

const notice = (m, text) => ({ node: m.alias ? m : (m.nodeId ?? m.mesh ?? '未知节点'), key: meshLabel(m), text })

export default function MeshError({ meshes }) {
  const boxes = [...errorBoxes(meshes, notice), ...offlineBoxes(meshes, notice)]
  if (boxes.length === 0) return null
  return (
    <>
      {boxes.map((b) => (
        <div key={`${b.key}|${b.text}`} className="notice error flex items-start gap-2">
          <CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
          <span>
            <NodeRef size="md" node={b.node} /> {b.text}
          </span>
        </div>
      ))}
    </>
  )
}
