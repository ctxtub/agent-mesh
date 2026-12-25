import { definePlugin } from '@agent-mesh/host'
import { defaults, voiceSection, voices } from './config.ts'
import * as context from './context.ts'
import * as store from './store.ts'
import { toolSummary } from './summary.ts'

export { createVoiceBridge } from './bridge.ts'
export { MAX_BROWSER_FRAME_BYTES } from './browser.ts'

/** 助理语音：配置的取值范围、通话记录、开场上下文和工具摘要。 */
export default definePlugin({
  name: 'mesh-voice-gemini',
  config: [voiceSection],
  extensions: { voice: { ...store, ...context, toolSummary, voices, defaults } },
})
