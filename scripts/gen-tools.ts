// 从 contracts/commands 的唯一契约生成 tools.json；--check 只核对。
import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { TOOLS } from '@agent-mesh/contracts/commands'

const target = fileURLToPath(new URL('../tools.json', import.meta.url))
const generated = `${JSON.stringify(TOOLS, null, 2)}\n`
if (!process.argv.includes('--check')) writeFileSync(target, generated)
else if (readFileSync(target, 'utf8') !== generated) {
  console.error('tools.json 与契约不一致：请运行 npm run gen-tools')
  process.exitCode = 1
}
