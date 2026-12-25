/** 只有守护用户能进的状态子目录。 */
import { chmodSync, lstatSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { MeshError } from '@agent-mesh/kernel/errors'

export function privateDir(path: string): string {
  mkdirSync(path, { recursive: true, mode: 0o700 })
  if (!lstatSync(path).isDirectory()) throw new MeshError(-32004, '助理状态目录无效')
  chmodSync(path, 0o700)
  return path
}

/** 渠道和设备共用的状态目录与各自的媒体目录。 */
export function channelPaths(stateDir: string, kind: string): { stateDir: string; mediaDir: string } {
  privateDir(join(stateDir, 'assistant'))
  const media = privateDir(join(stateDir, 'assistant', 'media'))
  return {
    stateDir: privateDir(join(stateDir, 'assistant', 'channels')),
    mediaDir: privateDir(join(media, kind)),
  }
}
