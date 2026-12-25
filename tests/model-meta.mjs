import { readFileSync } from 'node:fs'

const bytes = readFileSync(new URL('./fixtures/protocol/models-dev.json', import.meta.url))
export const modelMetaFixture = JSON.parse(bytes)
export const modelMetaConfig = { url: 'data:application/json;base64,' + bytes.toString('base64') }
