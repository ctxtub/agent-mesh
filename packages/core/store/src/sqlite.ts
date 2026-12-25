/**
 * better-sqlite3 的封装：打开、同步事务、单实例锁。其他文件不直接接触驱动。
 *
 * - 驱动默认忙等约 5 秒。这里由调用方显式给超时：任务库 3000，单实例锁 0（立即失败）。
 * - 语句不得开启 safeIntegers：整数会读成 BigInt，JSON 序列化和比较都会走样。
 * - 语句只用 ? 位置参数，不用命名参数。
 */

import { chmodSync, existsSync, lstatSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { ensure } from '@agent-mesh/kernel/errors'
import Database from 'better-sqlite3'

export type SqliteDb = Database.Database

export interface OpenOptions {
  /** 忙等毫秒数；缺省 0，立即失败。 */
  timeout?: number
  readonly?: boolean
}

/** 打开数据库，不存在则创建。不建目录、不改权限、不建表。 */
export function openDatabase(path: string, opts: OpenOptions = {}): SqliteDb {
  return new Database(path, { timeout: opts.timeout ?? 0, readonly: opts.readonly ?? false })
}

const DEPTH = new WeakMap<SqliteDb, number>()

/**
 * 同步事务，嵌套调用并入外层事务。fn 抛错时回滚并原样抛出。
 * fn 不能返回 Promise：事务跨越 await 会让提交和其他语句交错，破坏原子性。
 */
export function tx<T>(db: SqliteDb, fn: () => T): T {
  if (DEPTH.get(db)) return fn()
  db.exec('BEGIN IMMEDIATE')
  DEPTH.set(db, 1)
  try {
    const value = fn()
    ensure(!(value as { then?: unknown })?.then, 'Transactions must be synchronous')
    db.exec('COMMIT')
    return value
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  } finally {
    DEPTH.set(db, 0)
  }
}

/** 单实例锁：持有一个独立数据库的排他事务，进程退出时由系统释放。已被占用时立即抛错，不等待。 */
export class InstanceLock {
  private db: SqliteDb | null

  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    if (existsSync(path)) ensure(lstatSync(path).isFile() && !lstatSync(path).isSymbolicLink(), 'Instance lock must be a regular file')
    this.db = openDatabase(path, { timeout: 0 })
    try {
      this.db.exec('PRAGMA busy_timeout=0; CREATE TABLE IF NOT EXISTS singleton(id INTEGER); BEGIN EXCLUSIVE;')
      chmodSync(path, 0o600)
    } catch {
      this.db.close()
      throw new Error('A Mesh instance already owns this device service lock')
    }
  }

  close(): void {
    if (this.db) {
      this.db.exec('ROLLBACK')
      this.db.close()
      this.db = null
    }
  }
}
