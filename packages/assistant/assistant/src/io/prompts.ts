/** 助理的人设与规则：文件只表示用户的自定义，没有就用内置默认，不落盘。 */
import { chmod, mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ensure } from '@agent-mesh/kernel/errors'
import { persona } from '../defaults/persona.ts'
import { rules } from '../defaults/rules.ts'

const missing = (e: unknown) => (e as NodeJS.ErrnoException).code === 'ENOENT'

export class PromptFiles {
  readonly #dir: string
  constructor(stateDir: string) {
    this.#dir = join(stateDir, 'assistant')
  }

  path(key: string) {
    return join(this.#dir, key === 'persona' ? 'SOUL.md' : 'rules.md')
  }

  async init() {
    await mkdir(this.#dir, { recursive: true, mode: 0o700 })
    for (const key of ['persona', 'rules']) {
      await chmod(this.path(key), 0o600).catch((e) => {
        if (!missing(e)) throw e
      })
    }
  }

  async read(key: string): Promise<{ text: string; custom: boolean }> {
    ensure(key === 'persona' || key === 'rules', '未知助理设置')
    try {
      return { text: await readFile(this.path(key), 'utf8'), custom: true }
    } catch (e) {
      if (!missing(e)) throw e
      return { text: key === 'persona' ? persona : rules, custom: false }
    }
  }
}
