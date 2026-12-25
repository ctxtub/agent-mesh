export type * from './config.ts'

import type {} from '@agent-mesh/host'
import type { McpLibrary } from './mcp/library.ts'
import type { SettingsLibrary } from './settings/library.ts'
import type { SkillLibrary } from './skill/index.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** 共享技能、MCP 与全局设定：主节点保存，各节点分发安装。 */
    meshSkills: SkillLibrary
    meshMcps: McpLibrary
    meshSettings: SettingsLibrary
  }
}

export { httpSession } from './mcp/http-session.ts'
export type { McpLibrary } from './mcp/library.ts'
export type { Definition } from './mcp/package.ts'
export { toolAllowed } from './mcp/tool-policy.ts'
export type { SettingsLibrary } from './settings/library.ts'
export type { SkillLibrary } from './skill/index.ts'
