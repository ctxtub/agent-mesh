/** 最小的驱动示例：在进程内把任务文本原样交回。真实适配要等宿主给出终态才能返回 hostFinal。 */
export class EchoDriver {
  constructor(options = {}) {
    this.options = options
    this.online = true
  }

  describe() {
    return {
      apiVersion: 'mesh.driver/2',
      kind: 'echo-example',
      inputModes: ['text/plain'],
      outputModes: ['text/plain'],
      resume: false,
      input: false,
      cancel: false,
      models: false,
      modelSelection: false,
    }
  }

  health() {
    return { online: this.online, status: this.online ? 'ready' : 'offline', basis: 'in-process-example' }
  }

  async run(job) {
    job.signal.throwIfAborted()
    return { state: 'completed', text: job.text, hostFinal: true }
  }

  async close() {
    this.online = false
  }
}
