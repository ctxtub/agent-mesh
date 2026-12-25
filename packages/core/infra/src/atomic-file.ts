import { randomBytes } from 'node:crypto'
import { renameSync } from 'node:fs'
import { chmod, rename, rm, writeFile } from 'node:fs/promises'

export async function atomicWrite(
  path: string,
  data: string | Uint8Array,
  options: {
    mode?: number
    beforeRename?: () => void
  } = {},
): Promise<void> {
  const tmp = `${path}.tmp-${randomBytes(8).toString('hex')}`
  try {
    await writeFile(tmp, data, { flag: 'wx', mode: 0o600 })
    if (options.mode !== undefined) await chmod(tmp, options.mode)
    if (options.beforeRename) {
      options.beforeRename()
      renameSync(tmp, path)
    } else {
      await rename(tmp, path)
    }
  } finally {
    await rm(tmp, { force: true })
  }
}
