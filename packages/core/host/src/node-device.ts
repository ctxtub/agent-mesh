import { execFileSync } from 'node:child_process'

export type NodeDevice = 'server' | 'desktop' | 'laptop'

export function detectNodeDevice(
  platform: string = process.platform,
  readModel = () => execFileSync('/usr/sbin/sysctl', ['-n', 'hw.model'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 1000 }),
): NodeDevice | undefined {
  if (platform === 'linux') return 'server'
  if (platform !== 'darwin') return undefined
  try {
    const model = readModel().trim()
    if (model) return model.includes('MacBook') ? 'laptop' : 'desktop'
  } catch {
    // 设备型号不可读时，观察段省略设备类型。
  }
}

let cached: { device: NodeDevice | undefined } | undefined

export function nodeDevice(): NodeDevice | undefined {
  cached ??= { device: detectNodeDevice() }
  return cached.device
}
