// 配置校验与 config check 共用，通话记录目录由守护注入。
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import type { CallRecord, TranscriptTurn } from '@agent-mesh/contracts/assistant-voice'

export type { CallRecord, TranscriptTurn } from '@agent-mesh/contracts/assistant-voice'

const CALL_ID_PATTERN = /^v-[0-9a-f]{8,64}$/
/** 生成通话编号（v- 加 8 位十六进制）。 */
export function newCallId() {
  return `v-${randomBytes(4).toString('hex')}`
}

function recordPath(voiceDir: string, callId: string) {
  if (typeof callId !== 'string' || !CALL_ID_PATTERN.test(callId)) {
    throw new Error(`非法的通话编号：${String(callId).slice(0, 40)}`)
  }
  return path.join(voiceDir, `${callId}.json`)
}

/** 原子写一条通话记录（目录 0700、文件 0600）。 */
export function writeCallRecord(voiceDir: string, record: CallRecord) {
  const file = recordPath(voiceDir, record.callId)
  fs.mkdirSync(voiceDir, { recursive: true, mode: 0o700 })
  if (!fs.lstatSync(voiceDir).isDirectory()) throw new Error('语音目录无效')
  fs.chmodSync(voiceDir, 0o700)
  const tmp = `${file}.${randomBytes(8).toString('hex')}.tmp`
  try {
    fs.writeFileSync(tmp, JSON.stringify(record), { flag: 'wx', mode: 0o600 })
    fs.renameSync(tmp, file)
  } finally {
    fs.rmSync(tmp, { force: true })
  }
}

/** 读一条通话记录；不存在或损坏返回 null。 */
export function readCallRecord(voiceDir: string, callId: string): CallRecord | null {
  try {
    const file = recordPath(voiceDir, callId)
    if (!fs.lstatSync(voiceDir).isDirectory() || !fs.lstatSync(file).isFile()) return null
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    return parsed?.callId === callId && Array.isArray(parsed.turns) ? parsed : null
  } catch {
    return null
  }
}

/** 把一条记录标成已投递；记录不存在时返回 false。 */
export function markCallDelivered(voiceDir: string, callId: string, deliveredAt = new Date().toISOString()) {
  const record = readCallRecord(voiceDir, callId)
  if (!record) return false
  writeCallRecord(voiceDir, { ...record, delivered: true, deliveredAt })
  return true
}

export function hasUserTurn(record: CallRecord) {
  return record.turns.some((t) => t.role === 'user' && t.text)
}

/** 列出还没投递、且至少有一句用户的话的通话记录（按开始时间升序）；目录不存在返回空。 */
export function listUndeliveredCalls(voiceDir: string, { excludeCallIds = [] }: { excludeCallIds?: string[] } = {}) {
  let names: string[]
  try {
    if (!fs.lstatSync(voiceDir).isDirectory()) return []
    names = fs.readdirSync(voiceDir)
  } catch {
    return []
  }
  const excluded = new Set(excludeCallIds.filter(Boolean))
  const records = []
  for (const name of names) {
    const callId = name.endsWith('.json') ? name.slice(0, -5) : ''
    if (!CALL_ID_PATTERN.test(callId) || excluded.has(callId)) continue
    const record = readCallRecord(voiceDir, callId)
    if (!record || record.delivered === true || !hasUserTurn(record)) continue
    records.push(record)
  }
  return records.sort((a, b) => a.startedAt.localeCompare(b.startedAt))
}

/**
 * 字幕合并器：同一说话方的连续片段拼成一句，换说话方或 breakTurn（turn_complete）时断句。
 * 片段自带空格，直接拼接，不额外加分隔。
 */
export function createTranscript() {
  const turns: TranscriptTurn[] = []
  let currentRole: TranscriptTurn['role'] | null = null
  let currentText = ''

  const flush = () => {
    const text = currentText.trim()
    if (currentRole && text) turns.push({ role: currentRole, text })
    currentRole = null
    currentText = ''
  }

  return {
    add(role: TranscriptTurn['role'], text: string) {
      if (role !== 'user' && role !== 'assistant') return
      if (typeof text !== 'string' || !text) return
      if (currentRole !== role) flush()
      currentRole = role
      currentText += text
    },
    breakTurn: flush,
    /** 已断句的句子加上还没断的那一句。 */
    turns() {
      const text = currentText.trim()
      return currentRole && text ? [...turns, { role: currentRole, text }] : [...turns]
    },
  }
}

const normEcho = (s: string) => s.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')

/**
 * 回声统计（排查外放回声用）：echoTurns 是内容被上一句助手的话包含的用户轮次（外放被收进麦克风），
 * foreignTurns 是一个汉字都没有的用户轮次（杂音、回声常被转写成别的语言）。
 */
export function echoStats(turns: TranscriptTurn[] = []) {
  let echoTurns = 0
  let foreignTurns = 0
  let lastAssistant = ''
  for (const t of turns) {
    if (t.role === 'assistant') {
      lastAssistant = normEcho(t.text)
      continue
    }
    const u = normEcho(t.text)
    if (u.length >= 2 && lastAssistant.includes(u)) echoTurns++
    else if (u.length > 0 && !/\p{Script=Han}/u.test(t.text)) foreignTurns++
  }
  return { echoTurns, foreignTurns }
}
