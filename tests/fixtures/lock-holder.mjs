// provenance: synthetic — cross-process lock contention, release and interrupted lock-holder lifecycle.
import { InstanceLock } from '@agent-mesh/store'

const lock = new InstanceLock(process.argv[2])
console.log('locked')
setInterval(() => {}, 1000)
process.on('SIGTERM', () => {
  lock.close()
  process.exit(0)
})
