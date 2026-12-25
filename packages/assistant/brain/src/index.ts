import { join } from 'node:path'
import { $clock, definePlugin, onClose, usePort } from '@agent-mesh/host'
import { $assistantBrain } from './api.ts'
import { brainSection } from './config.ts'
import { BrainService } from './service.ts'

export * from './api.ts'
export type { BrainConfig, BrainModelApi, BrainThinkingLevel } from './config.ts'

export default definePlugin({
  name: 'mesh-brain',
  config: [brainSection],
  provide: ['meshBrain'],
  enabled: (config) => config.automation?.enabled === true,
  disabledMessage: 'Assistant disabled',
  storage: [['assistant/brain/', '目录', '自有', '长期保留', '助理主会话（DSH 的 JSONL 日志）和会话里还在用的图片，目录 0700']],
  apply(ctx) {
    const { mesh } = ctx
    const root = join(mesh.config.stateDir, 'assistant', 'brain')
    const brain = new BrainService({
      ctx,
      root: join(root, 'sessions'),
      imageRoot: join(root, 'images'),
      env: mesh.env,
      signal: mesh.signal,
      now: usePort(ctx, $clock)?.now,
      override: usePort(ctx, $assistantBrain),
    })
    onClose(ctx, () => brain.close())
    ctx.provide('meshBrain', brain)
  },
})
