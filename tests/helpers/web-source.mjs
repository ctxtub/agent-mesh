import { readFileSync } from 'node:fs'

const compact = (code) =>
  code
    .replace(/["`]/g, "'")
    .replace(/[\s;]+/g, '')
    .replace(/,(?=[)\]}])/g, '')

/** 控制台前端源码，路径相对 apps/web/src。 */
export const webSource = (path) => readFileSync(new URL(`../../apps/web/src/${path}`, import.meta.url), 'utf8')

/** 源码是否含有这段代码；空白、换行、分号、引号种类和尾逗号不参与比较。 */
export const hasCode = (source, code) => compact(source).includes(compact(code))
