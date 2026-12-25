import assert from 'node:assert/strict'
import test from 'node:test'
import { detectNodeDevice } from '@agent-mesh/host/node-device'

test('Linux and unknown platforms do not query the hardware model', () => {
  const readModel = () => assert.fail('unexpected hardware query')
  assert.equal(detectNodeDevice('linux', readModel), 'server')
  assert.equal(detectNodeDevice('win32', readModel), undefined)
})

test('macOS distinguishes MacBooks from desktop Macs', () => {
  assert.equal(
    detectNodeDevice('darwin', () => 'MacBookPro18,3\n'),
    'laptop',
  )
  assert.equal(
    detectNodeDevice('darwin', () => 'Macmini9,1\n'),
    'desktop',
  )
})

test('unavailable macOS hardware models omit the type', () => {
  assert.equal(
    detectNodeDevice('darwin', () => {
      throw new Error('sysctl failed')
    }),
    undefined,
  )
  assert.equal(
    detectNodeDevice('darwin', () => ' \n'),
    undefined,
  )
})
