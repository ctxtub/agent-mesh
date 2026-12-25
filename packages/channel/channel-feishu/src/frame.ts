/**
 * 飞书长连接 `pbbp2.Frame` 的最小 protobuf 编解码器（零第三方依赖）。
 * 对应 Lark SDK `pbbp2.proto`：
 *   message Header { required string key = 1; required string value = 2; }
 *   message Frame {
 *     required uint64 SeqID = 1;
 *     required uint64 LogID = 2;
 *     required int32 service = 3;
 *     required int32 method = 4;
 *     repeated Header headers = 5;
 *     optional string payload_encoding = 6;
 *     optional string payload_type = 7;
 *     optional bytes payload = 8;
 *     optional string LogIDNew = 9;
 *   }
 */

export const FRAME_METHOD_CONTROL = 0
export const FRAME_METHOD_DATA = 1

export interface FrameHeader {
  key: string
  value: string
}

export interface Frame {
  SeqID: bigint
  LogID: bigint
  service: number
  method: number
  headers: FrameHeader[]
  payloadEncoding?: string
  payloadType?: string
  payload?: Uint8Array
  LogIDNew?: string
}

export interface FrameInput {
  SeqID?: bigint | number
  LogID?: bigint | number
  service?: number
  method?: number
  headers?: readonly FrameHeader[]
  payloadEncoding?: string
  payloadType?: string
  payload?: Uint8Array
  LogIDNew?: string
}

const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: false })

const WIRE_VARINT = 0
const WIRE_64BIT = 1
const WIRE_LDELIM = 2
const WIRE_32BIT = 5

const MAX_UINT64 = 0xffff_ffff_ffff_ffffn

function toUint64(value: bigint | number | undefined, field: string): bigint {
  if (value === undefined) return 0n
  const big = typeof value === 'bigint' ? value : BigInt(Math.trunc(value))
  if (big < 0n || big > MAX_UINT64) {
    throw new RangeError(`${field} must be a uint64`)
  }
  return big
}

function writeVarint(out: number[], value: bigint): void {
  let v = value
  while (v > 0x7fn) {
    out.push(Number((v & 0x7fn) | 0x80n))
    v >>= 7n
  }
  out.push(Number(v))
}

function writeUint32Varint(out: number[], value: number): void {
  let v = value >>> 0
  while (v > 0x7f) {
    out.push((v & 0x7f) | 0x80)
    v >>>= 7
  }
  out.push(v)
}

function writeInt32Varint(out: number[], value: number): void {
  const signed = value | 0
  if (signed >= 0) {
    writeUint32Varint(out, signed)
  } else {
    writeVarint(out, BigInt.asUintN(64, BigInt(signed)))
  }
}

function writeTag(out: number[], fieldNumber: number, wireType: number): void {
  writeUint32Varint(out, (fieldNumber << 3) | wireType)
}

function writeBytesField(out: number[], fieldNumber: number, bytes: Uint8Array): void {
  writeTag(out, fieldNumber, WIRE_LDELIM)
  writeUint32Varint(out, bytes.byteLength)
  for (let i = 0; i < bytes.byteLength; i += 1) {
    out.push(bytes[i])
  }
}

function writeStringField(out: number[], fieldNumber: number, value: string): void {
  writeBytesField(out, fieldNumber, encoder.encode(value))
}

function encodeHeader(header: FrameHeader): Uint8Array {
  const out: number[] = []
  writeStringField(out, 1, header.key)
  writeStringField(out, 2, header.value)
  return Uint8Array.from(out)
}

export function encodeFrame(input: FrameInput): Uint8Array {
  const out: number[] = []
  // proto2 required 字段 1–4 始终写出，与 Lark SDK 保持一致
  writeTag(out, 1, WIRE_VARINT)
  writeVarint(out, toUint64(input.SeqID, 'SeqID'))
  writeTag(out, 2, WIRE_VARINT)
  writeVarint(out, toUint64(input.LogID, 'LogID'))
  writeTag(out, 3, WIRE_VARINT)
  writeInt32Varint(out, input.service ?? 0)
  writeTag(out, 4, WIRE_VARINT)
  writeInt32Varint(out, input.method ?? 0)

  if (input.headers) {
    for (const header of input.headers) {
      writeBytesField(out, 5, encodeHeader(header))
    }
  }
  if (input.payloadEncoding !== undefined) {
    writeStringField(out, 6, input.payloadEncoding)
  }
  if (input.payloadType !== undefined) {
    writeStringField(out, 7, input.payloadType)
  }
  if (input.payload !== undefined) {
    writeBytesField(out, 8, input.payload)
  }
  if (input.LogIDNew !== undefined) {
    writeStringField(out, 9, input.LogIDNew)
  }
  return Uint8Array.from(out)
}

class Reader {
  readonly buf: Uint8Array
  pos: number
  readonly end: number

  constructor(buf: Uint8Array, start = 0, end = buf.byteLength) {
    this.buf = buf
    this.pos = start
    this.end = end
  }

  readVarint(): bigint {
    let result = 0n
    let shift = 0n
    for (let i = 0; i < 10; i += 1) {
      if (this.pos >= this.end) {
        throw new Error('Unexpected end of protobuf frame while reading varint')
      }
      const byte = this.buf[this.pos++]
      if (i === 9 && byte > 1) {
        throw new Error('Protobuf varint overflow')
      }
      result |= BigInt(byte & 0x7f) << shift
      if ((byte & 0x80) === 0) return result
      shift += 7n
    }
    throw new Error('Protobuf varint exceeds 10 bytes')
  }

  readUint32(): number {
    const val = this.readVarint()
    if (val > 0xffff_ffffn) throw new Error('Protobuf uint32 overflow')
    return Number(val)
  }

  readInt32(): number {
    return Number(BigInt.asIntN(32, this.readVarint()))
  }

  readBytes(): Uint8Array {
    const len = this.readUint32()
    if (this.pos + len > this.end) {
      throw new Error('Unexpected end of protobuf frame while reading bytes')
    }
    const view = this.buf.subarray(this.pos, this.pos + len)
    this.pos += len
    return view
  }

  readString(): string {
    return decoder.decode(this.readBytes())
  }

  skip(wireType: number): void {
    switch (wireType) {
      case WIRE_VARINT:
        this.readVarint()
        return
      case WIRE_64BIT:
        if (this.pos + 8 > this.end) throw new Error('Unexpected end of protobuf frame while skipping 64-bit field')
        this.pos += 8
        return
      case WIRE_LDELIM:
        this.readBytes()
        return
      case WIRE_32BIT:
        if (this.pos + 4 > this.end) throw new Error('Unexpected end of protobuf frame while skipping 32-bit field')
        this.pos += 4
        return
      default:
        throw new Error(`Unsupported protobuf wire type: ${wireType}`)
    }
  }
}

function expectWire(actual: number, expected: number, field: number): void {
  if (actual !== expected) {
    throw new Error(`Invalid wire type ${actual} for field ${field}`)
  }
}

function decodeHeader(buf: Uint8Array): FrameHeader {
  const reader = new Reader(buf)
  let key = ''
  let value = ''
  while (reader.pos < reader.end) {
    const tag = reader.readUint32()
    const field = tag >>> 3
    const wire = tag & 0x7
    if (field === 1) {
      expectWire(wire, WIRE_LDELIM, 1)
      key = reader.readString()
    } else if (field === 2) {
      expectWire(wire, WIRE_LDELIM, 2)
      value = reader.readString()
    } else {
      reader.skip(wire)
    }
  }
  return { key, value }
}

export function decodeFrame(data: Uint8Array | ArrayBuffer): Frame {
  const buf = data instanceof Uint8Array ? data : new Uint8Array(data)
  const reader = new Reader(buf)
  const frame: Frame = {
    SeqID: 0n,
    LogID: 0n,
    service: 0,
    method: 0,
    headers: [],
  }

  while (reader.pos < reader.end) {
    const tag = reader.readUint32()
    const field = tag >>> 3
    const wire = tag & 0x7
    switch (field) {
      case 1:
        expectWire(wire, WIRE_VARINT, 1)
        frame.SeqID = reader.readVarint()
        break
      case 2:
        expectWire(wire, WIRE_VARINT, 2)
        frame.LogID = reader.readVarint()
        break
      case 3:
        expectWire(wire, WIRE_VARINT, 3)
        frame.service = reader.readInt32()
        break
      case 4:
        expectWire(wire, WIRE_VARINT, 4)
        frame.method = reader.readInt32()
        break
      case 5:
        expectWire(wire, WIRE_LDELIM, 5)
        frame.headers.push(decodeHeader(reader.readBytes()))
        break
      case 6:
        expectWire(wire, WIRE_LDELIM, 6)
        frame.payloadEncoding = reader.readString()
        break
      case 7:
        expectWire(wire, WIRE_LDELIM, 7)
        frame.payloadType = reader.readString()
        break
      case 8:
        expectWire(wire, WIRE_LDELIM, 8)
        frame.payload = new Uint8Array(reader.readBytes())
        break
      case 9:
        expectWire(wire, WIRE_LDELIM, 9)
        frame.LogIDNew = reader.readString()
        break
      default:
        reader.skip(wire)
        break
    }
  }
  return frame
}

export function frameHeadersToRecord(headers: readonly FrameHeader[]): Record<string, string> {
  const out: Record<string, string> = {}
  for (const h of headers) out[h.key] = h.value
  return out
}
