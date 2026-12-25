/** 本机命令怎么启动：环境与经 sshd 登录时一致，不带守护自己的环境变量，那里面有密钥。 */
import { existsSync, readFileSync } from 'node:fs'
import { userInfo } from 'node:os'
import { parseEnvFile } from '@agent-mesh/infra/secrets'

export interface LocalShell {
  /** 命令以这个系统账号运行，也就是守护自己的账号。 */
  user: string
  /** 启动一条命令行。 */
  start(command: string): { file: string; args: string[]; env: Record<string, string>; cwd: string }
}

const envFile = (path: string): Record<string, string> => {
  try {
    return Object.fromEntries(parseEnvFile(readFileSync(path, 'utf8')))
  } catch {
    return {}
  }
}

/** sshd 在 Linux 上由 PAM 读这两个文件，并给出用户总线的地址，`systemctl --user` 要用它。 */
const linuxEnv = (uid: number): Record<string, string> => {
  const runtime = `/run/user/${uid}`
  return {
    PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    ...envFile('/etc/default/locale'),
    ...envFile('/etc/environment'),
    ...(existsSync(runtime) ? { XDG_RUNTIME_DIR: runtime } : {}),
    ...(existsSync(`${runtime}/bus`) ? { DBUS_SESSION_BUS_ADDRESS: `unix:path=${runtime}/bus` } : {}),
  }
}
const macEnv = (): Record<string, string> => ({
  PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
  ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}),
})

/**
 * 守护是 systemd 服务时，重启会终止服务里的全部进程。
 * 命令放进自己的 scope，它留在后台的进程就和经 SSH 启动的一样，不随守护重启结束。
 */
const scopeArgv = (uid: number): string[] => {
  if (process.platform !== 'linux' || !process.env.INVOCATION_ID) return []
  let group = ''
  try {
    group = readFileSync('/proc/self/cgroup', 'utf8')
  } catch {}
  const user = /\/user@\d+\.service\//.test(group)
  return user || uid === 0 ? ['systemd-run', ...(user ? ['--user'] : []), '--scope', '--quiet', '--collect', '--'] : []
}

export function localShell(): LocalShell {
  const { username, homedir, shell, uid } = userInfo()
  const file = shell || '/bin/sh'
  const env = { ...(process.platform === 'darwin' ? macEnv() : linuxEnv(uid)), HOME: homedir, USER: username, LOGNAME: username, SHELL: file }
  return {
    user: username,
    start: (command) => {
      const [head, ...args] = [...scopeArgv(uid), file, '-c', command]
      return { file: head, args, env, cwd: homedir }
    },
  }
}
