export type * from './config.ts'

import type {} from '@agent-mesh/host'
import type { ShellService } from './service.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** 在其他节点上执行命令、传文件和打开终端。 */
    meshShell: ShellService
  }
}

export type { ShellService } from './service.ts'
