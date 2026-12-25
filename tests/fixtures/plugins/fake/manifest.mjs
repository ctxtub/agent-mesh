// provenance: synthetic — 合成测试宿主（引擎通用测试用），形状是 adapter-kit 的 PluginManifest，
// 由测试经 MeshNode 的 plugins 参数传入，默认插件清单里没有它。
import { realpathSync } from 'node:fs'
import { str } from '@agent-mesh/kernel/errors'

/** 不起子进程的驱动：默认回显任务内容，要别的行为时传入 run。 */
export class FixtureDriver {
  online = true
  constructor(run) {
    // 守护按清单建实例时传的是 Agent 配置，不是函数。
    if (typeof run === 'function') this.run = run
  }
  async run(job) {
    return { state: 'completed', text: `echo: ${job.text}` }
  }
  describe() {
    return {
      kind: 'fixture',
      apiVersion: 'mesh.driver/2',
      inputModes: ['text/plain'],
      outputModes: ['text/plain'],
      resume: true,
      input: true,
      cancel: true,
      models: typeof this.models === 'function',
      modelSelection: true,
    }
  }
  health() {
    return { online: this.online }
  }
  async close() {}
}

export const manifest = {
  Driver: FixtureDriver,
  modelProvider: 'forbidden',
  // 默认不探测额度；需要健康额度的用例自行覆盖 QuotaManager 的 probes.fake 或 agent 配置。
  quota: { support: 'probeable', probe: async () => ({ ok: false, reason: 'fixture probe disabled' }) },
  configure(agent) {
    if (agent.cwd !== undefined) agent.cwd = realpathSync(str(agent.cwd, 'agent cwd', 4096))
  },
}
