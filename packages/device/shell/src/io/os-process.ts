/** 用 /bin/ps 查看本机进程。查不到时返回 null，调用方按「无法判断」处理。 */
import { execFile } from 'node:child_process'

/** Live pid set from one /bin/ps batch; null when inspection fails (conservative). */
export function listPids(): Promise<Set<number> | null> {
  return new Promise((resolve) => {
    execFile('/bin/ps', ['-eo', 'pid='], { timeout: 1000 }, (error, stdout) => {
      if (error) {
        resolve(null)
        return
      }
      resolve(
        new Set(
          stdout
            .split('\n')
            .map((line) => Number(line.trim()))
            .filter(Number.isSafeInteger),
        ),
      )
    })
  })
}

/** Process comm inspection for a single pid; null when inspection fails or not found. */
export function procName(pid: number): Promise<string | null> {
  return new Promise((resolve) => {
    execFile('/bin/ps', ['-o', 'comm=', '-p', String(pid)], { timeout: 1000 }, (error, stdout) => {
      if (error || !stdout) {
        resolve(null)
        return
      }
      resolve(stdout.trim() || null)
    })
  })
}
