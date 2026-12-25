import assert from 'node:assert/strict'
import { existsSync, lstatSync } from 'node:fs'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { MESH_BIN, REPO_ROOT, SKILLS_ROOT, WEB_DIST } from '@agent-mesh/infra/paths'

const HERE = resolve(fileURLToPath(new URL('..', import.meta.url)))

test('paths: REPO_ROOT 向上定位到含 package.json 的仓库根', () => {
  assert.equal(REPO_ROOT, HERE)
  assert.ok(existsSync(join(REPO_ROOT, 'package.json')))
})

// 期望值一律由测试本地的 HERE（仓库根字面量）推导，不复用被测的 REPO_ROOT，
// 使根或固定子路径任一侧漂移都会断言失败而非恒真。
test('paths: 产物路径与对外固定路径均落在仓库内', () => {
  assert.equal(MESH_BIN, join(HERE, 'bin/agent-mesh.mjs'))
  assert.ok(existsSync(MESH_BIN))
  assert.equal(WEB_DIST, join(HERE, 'apps/web/dist'))
  assert.ok(lstatSync(WEB_DIST).isDirectory())
})

test('paths: 技能种子目录存在', () => {
  assert.equal(SKILLS_ROOT, join(HERE, 'skills'))
  assert.ok(lstatSync(SKILLS_ROOT).isDirectory())
  assert.ok(existsSync(join(SKILLS_ROOT, 'agent-mesh', 'SKILL.md')))
})
