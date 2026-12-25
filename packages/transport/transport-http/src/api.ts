import type {} from '@agent-mesh/host'
import type { A2AServer } from './index.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** A2A 入站服务。 */
    meshHttp: A2AServer
  }
}
