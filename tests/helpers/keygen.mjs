/** 本机有没有 ssh-keygen：只看 ENOENT，其余退出码都算有。没有时签证书的用例跳过。 */
import { spawnSync } from 'node:child_process'

export const keygenAvailable = () => spawnSync('ssh-keygen', ['-?'], { stdio: 'ignore' }).error?.code !== 'ENOENT'
