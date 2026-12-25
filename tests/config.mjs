// 测试用的配置校验：缺省带上默认插件清单的全部配置段。
import { configSections } from '@agent-mesh/base'
import { validateConfig as validate } from '@agent-mesh/infra/config'
import { parseSections } from '@agent-mesh/infra/config/sections'

export const validateConfig = (input, env, options) => validate(input, env, { sections: configSections, ...options })
/** 只归一化 automation 段。 */
export function validateAutomation(input, topology, sections = configSections) {
  const config = { topology, agents: {}, peers: {}, warnings: [], automation: input }
  parseSections(config, sections, () => ({}))
  return config.automation
}
