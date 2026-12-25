import assert from 'node:assert/strict'
import test from 'node:test'
import { decodeFrame, encodeFrame, FRAME_METHOD_CONTROL, FRAME_METHOD_DATA, frameHeadersToRecord } from '../../../packages/channel/channel-feishu/lib/frame.js'

test('matches fixed protobuf wire bytes for ping control frame and full data frame', () => {
  // Hand-verified pbbp2.Frame proto2 wire encoding:
  // SeqID=0 (08 00), LogID=0 (10 00), service=33554433 (18 81 80 80 10), method=0 (20 00),
  // headers=[{key:"type", value:"ping"}] (2a 0c 0a 04 "type" 12 04 "ping")
  const pingHex = '08001000188180801020002a0c0a0474797065120470696e67'
  const pingBytes = Buffer.from(pingHex, 'hex')

  const decodedPing = decodeFrame(pingBytes)
  assert.deepEqual(decodedPing, {
    SeqID: 0n,
    LogID: 0n,
    service: 33554433,
    method: FRAME_METHOD_CONTROL,
    headers: [{ key: 'type', value: 'ping' }],
  })
  assert.equal(Buffer.from(encodeFrame(decodedPing)).toString('hex'), pingHex)

  // Full data frame with optional fields:
  // SeqID=1, LogID=2, service=100, method=1, headers=[{type:event}],
  // payloadEncoding="utf-8", payloadType="application/json", payload='{"ok":true}', LogIDNew="log-1"
  const dataHex =
    '0801' +
    '1002' +
    '1864' +
    '2001' +
    '2a0d0a047479706512056576656e74' +
    '32057574662d38' +
    '3a106170706c69636174696f6e2f6a736f6e' +
    '420b7b226f6b223a747275657d' +
    '4a056c6f672d31'
  const dataBytes = Buffer.from(dataHex, 'hex')

  const decodedData = decodeFrame(dataBytes)
  assert.equal(decodedData.SeqID, 1n)
  assert.equal(decodedData.LogID, 2n)
  assert.equal(decodedData.service, 100)
  assert.equal(decodedData.method, FRAME_METHOD_DATA)
  assert.deepEqual(decodedData.headers, [{ key: 'type', value: 'event' }])
  assert.equal(decodedData.payloadEncoding, 'utf-8')
  assert.equal(decodedData.payloadType, 'application/json')
  assert.equal(Buffer.from(decodedData.payload).toString('utf8'), '{"ok":true}')
  assert.equal(decodedData.LogIDNew, 'log-1')
  assert.equal(Buffer.from(encodeFrame(decodedData)).toString('hex'), dataHex)
})

test('round-trips uint64 BigInt, negative int32, multiple headers, and binary payload', () => {
  const payload = Uint8Array.from([0, 1, 2, 127, 128, 255])
  const original = {
    SeqID: 0xffff_ffff_ffff_fffen,
    LogID: 9007199254740993123n,
    service: -42,
    method: FRAME_METHOD_DATA,
    headers: [
      { key: 'type', value: 'event' },
      { key: 'message_id', value: 'msg-中文-1' },
      { key: 'sum', value: '2' },
      { key: 'seq', value: '0' },
      { key: 'empty', value: '' },
    ],
    payloadEncoding: 'none',
    payloadType: 'binary',
    payload,
    LogIDNew: '202612190001',
  }

  const encoded = encodeFrame(original)
  const decoded = decodeFrame(encoded)
  assert.equal(decoded.SeqID, original.SeqID)
  assert.equal(decoded.LogID, original.LogID)
  assert.equal(decoded.service, original.service)
  assert.equal(decoded.method, original.method)
  assert.deepEqual(decoded.headers, original.headers)
  assert.equal(decoded.payloadEncoding, original.payloadEncoding)
  assert.equal(decoded.payloadType, original.payloadType)
  assert.deepEqual(Array.from(decoded.payload), Array.from(payload))
  assert.equal(decoded.LogIDNew, original.LogIDNew)
  assert.deepEqual(frameHeadersToRecord(decoded.headers), {
    type: 'event',
    message_id: 'msg-中文-1',
    sum: '2',
    seq: '0',
    empty: '',
  })
})

test('skips unknown protobuf fields cleanly and rejects malformed buffers', () => {
  const base = encodeFrame({
    SeqID: 7n,
    LogID: 8n,
    service: 9,
    method: 1,
    headers: [{ key: 'k', value: 'v' }],
  })
  // Append unknown fields: field 10 varint (50 2a), field 11 64-bit (59 + 8 bytes),
  // field 12 ldelim (62 02 aa bb), field 13 32-bit (6d + 4 bytes)
  const extra = Buffer.from([0x50, 0x2a, 0x59, 1, 2, 3, 4, 5, 6, 7, 8, 0x62, 0x02, 0xaa, 0xbb, 0x6d, 9, 10, 11, 12])
  const decoded = decodeFrame(Buffer.concat([Buffer.from(base), extra]))
  assert.equal(decoded.SeqID, 7n)
  assert.equal(decoded.LogID, 8n)
  assert.equal(decoded.service, 9)
  assert.equal(decoded.method, 1)
  assert.deepEqual(decoded.headers, [{ key: 'k', value: 'v' }])

  // Truncated varint
  assert.throws(() => decodeFrame(Uint8Array.from([0x08, 0x80])), /Unexpected end/)
  // Truncated length-delimited payload
  assert.throws(() => decodeFrame(Uint8Array.from([0x42, 0x05, 0x01, 0x02])), /Unexpected end/)
  // Invalid wire type for field 1 (length-delimited instead of varint)
  assert.throws(() => decodeFrame(Uint8Array.from([0x0a, 0x01, 0x00])), /Invalid wire type/)
})
