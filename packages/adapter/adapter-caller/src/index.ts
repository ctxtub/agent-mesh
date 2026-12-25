import { adapterPlugin } from '@agent-mesh/adapter-kit'
import { manifest } from './manifest.ts'

export default adapterPlugin('caller', manifest)
