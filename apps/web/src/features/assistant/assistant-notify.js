// 助理浏览器通知与会话提醒运行层：
// Service Worker 注册、系统通知、Web Audio 提示音与 localStorage 持久化。
import { NOTIFY_STORAGE_KEY, notifyEvents, readPrefs } from './assistant-notify-model.js'

const VALID_TARGETS = new Set(['#/assistant', '#/assistant/tasks'])

const SOUND_PROFILES = {
  reply: { tones: [880], duration: 0.25, step: 0 },
  decision: { tones: [660, 880], duration: 0.15, step: 0.21 },
  complete: { tones: [523, 659], duration: 0.15, step: 0.21 },
}

function readStoredPrefs() {
  if (typeof localStorage === 'undefined') return readPrefs(null)
  try {
    return readPrefs(localStorage.getItem(NOTIFY_STORAGE_KEY))
  } catch {
    return readPrefs(null)
  }
}

function writeStoredPrefs(prefs) {
  if (typeof localStorage === 'undefined') return
  try {
    localStorage.setItem(NOTIFY_STORAGE_KEY, JSON.stringify(prefs))
  } catch {
    // 存储不可用时忽略
  }
}

function getNotifyPermission() {
  if (typeof window === 'undefined' || typeof window.Notification === 'undefined') return 'unsupported'
  return window.Notification.permission ?? 'unsupported'
}

function isSwSupported() {
  return typeof navigator !== 'undefined' && Boolean(navigator.serviceWorker)
}

function isAudioSupported() {
  return typeof window !== 'undefined' && typeof (window.AudioContext || window.webkitAudioContext) === 'function'
}

let currentPrefs = readStoredPrefs()
let prevState = null
let swRegistration = null
let audioCtx = null
let startCount = 0
let wakeAttached = false
const listeners = new Set()

let snapshot = buildSnapshot()

function buildSnapshot() {
  return {
    prefs: currentPrefs,
    permission: getNotifyPermission(),
    swSupported: isSwSupported(),
    audioSupported: isAudioSupported(),
  }
}

function emit() {
  snapshot = buildSnapshot()
  for (const fn of listeners) {
    try {
      fn()
    } catch {
      // 忽略订阅方异常
    }
  }
}

export function getNotifySnapshot() {
  return snapshot
}

export function subscribeNotify(listener) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

function navigateTarget(rawTarget) {
  if (typeof window === 'undefined') return
  const target = VALID_TARGETS.has(rawTarget) ? rawTarget : '#/assistant'
  window.location.hash = target
}

function registerServiceWorker() {
  if (!isSwSupported()) return null
  swRegistration ??= navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch((error) => {
    swRegistration = null
    throw error
  })
  return swRegistration
}

async function waitForActive(reg) {
  const worker = reg.active ?? reg.installing ?? reg.waiting
  if (!worker || worker.state === 'activated') return
  await new Promise((resolve, reject) => {
    const check = () => {
      if (worker.state !== 'activated' && worker.state !== 'redundant') return
      worker.removeEventListener('statechange', check)
      if (worker.state === 'activated') resolve()
      else reject(new Error('通知 Service Worker 激活失败'))
    }
    worker.addEventListener('statechange', check)
    check()
  })
}

function ensureAudioContext() {
  if (audioCtx) return audioCtx
  if (typeof window === 'undefined') return null
  const Ctor = window.AudioContext || window.webkitAudioContext
  if (typeof Ctor !== 'function') return null
  try {
    audioCtx = new Ctor()
  } catch {
    audioCtx = null
  }
  return audioCtx
}

function detachWakeListeners() {
  if (!wakeAttached || typeof window === 'undefined') return
  wakeAttached = false
  window.removeEventListener('pointerdown', onUserGesture, true)
  window.removeEventListener('click', onUserGesture, true)
  window.removeEventListener('keydown', onUserGesture, true)
}

function onUserGesture() {
  const ctx = ensureAudioContext()
  if (!ctx) {
    detachWakeListeners()
    return
  }
  if (ctx.state === 'running') {
    detachWakeListeners()
    return
  }
  if (ctx.state === 'suspended') {
    void ctx
      .resume()
      .then(() => {
        if (ctx.state === 'running') detachWakeListeners()
      })
      .catch(() => {})
  }
}

function attachWakeListeners() {
  if (wakeAttached || typeof window === 'undefined' || !isAudioSupported()) return
  if (audioCtx?.state === 'running') return
  wakeAttached = true
  window.addEventListener('pointerdown', onUserGesture, { capture: true, passive: true })
  window.addEventListener('click', onUserGesture, { capture: true, passive: true })
  window.addEventListener('keydown', onUserGesture, { capture: true, passive: true })
}

function onSwMessage(event) {
  if (event?.data?.type === 'agent-mesh-open') {
    navigateTarget(event.data.target)
  }
}

function onStorage(event) {
  if (event.key !== NOTIFY_STORAGE_KEY) return
  currentPrefs = readPrefs(event.newValue)
  emit()
}

export async function requestNotifyPermission() {
  const perm = getNotifyPermission()
  if (perm === 'unsupported') return 'unsupported'
  if (perm !== 'granted') {
    try {
      await window.Notification.requestPermission()
    } catch {
      // 某些环境会拒绝对 requestPermission 的调用
    }
  }
  emit()
  const next = getNotifyPermission()
  if (next === 'granted') {
    void registerServiceWorker()?.catch(() => {})
  }
  return next
}

export function updateNotifyPrefs(patch) {
  const next = readPrefs({
    ...currentPrefs,
    ...(patch && typeof patch === 'object' ? patch : {}),
    events: {
      ...currentPrefs.events,
      ...(patch?.events && typeof patch.events === 'object' ? patch.events : {}),
    },
  })
  const turningNotificationOn = !currentPrefs.notification && next.notification
  currentPrefs = next
  writeStoredPrefs(currentPrefs)
  emit()
  if (turningNotificationOn) {
    if (getNotifyPermission() === 'default') {
      void requestNotifyPermission()
    }
    void registerServiceWorker()?.catch(() => {})
  }
  return currentPrefs
}

async function playNotifySound(type = 'reply', { volume = currentPrefs.volume, fromUserGesture = false } = {}) {
  try {
    const vol = Math.min(100, Math.max(0, Number.isFinite(volume) ? volume : currentPrefs.volume))
    if (vol <= 0) return false
    const ctx = fromUserGesture ? ensureAudioContext() : audioCtx
    if (!ctx) return false
    if (fromUserGesture && ctx.state === 'suspended') {
      await Promise.race([ctx.resume(), new Promise((resolve) => setTimeout(resolve, 500))])
    }
    if (ctx.state !== 'running') return false
    const profile = SOUND_PROFILES[type] ?? SOUND_PROFILES.reply
    const peak = Math.max(0.002, (vol / 100) * 0.25)
    const start = ctx.currentTime
    for (const [index, freq] of profile.tones.entries()) {
      const at = start + index * profile.step
      const osc = ctx.createOscillator()
      const gain = ctx.createGain()
      osc.type = 'sine'
      osc.frequency.value = freq
      gain.gain.setValueAtTime(0.001, at)
      gain.gain.linearRampToValueAtTime(peak, at + 0.015)
      gain.gain.exponentialRampToValueAtTime(0.001, at + profile.duration)
      osc.connect(gain)
      gain.connect(ctx.destination)
      osc.onended = () => {
        osc.disconnect()
        gain.disconnect()
      }
      osc.start(at)
      osc.stop(at + profile.duration)
    }
    return true
  } catch {
    return false
  }
}

async function showSystemNotification(notice) {
  const perm = getNotifyPermission()
  if (perm === 'unsupported') throw new Error('当前浏览器不支持系统通知')
  if (perm !== 'granted') throw new Error('未获得浏览器通知权限')
  const title = notice?.title || '助理提醒'
  const target = VALID_TARGETS.has(notice?.target) ? notice.target : '#/assistant'
  const options = {
    body: notice?.body || '',
    tag: notice?.tag || 'agent-mesh-reply',
    ...(notice?.renotify ? { renotify: true } : {}),
    data: { target },
  }

  const pending = registerServiceWorker()
  if (pending) {
    try {
      const reg = await pending
      await waitForActive(reg)
      await reg.showNotification(title, options)
      return
    } catch {
      // Service Worker 注册或激活不可用时退回直接创建 Notification
    }
  }

  const nativeNotice = new window.Notification(title, options)
  nativeNotice.onclick = () => {
    nativeNotice.close()
    window.focus()
    navigateTarget(target)
  }
}

export async function sendTestNotification() {
  const perm = getNotifyPermission()
  if (perm === 'unsupported') return { ok: false, reason: '当前浏览器不支持系统通知' }
  const resolved = perm === 'default' ? await requestNotifyPermission() : perm
  if (resolved !== 'granted') return { ok: false, reason: '浏览器已拒绝通知权限，请在站点设置中允许' }
  try {
    await showSystemNotification({
      type: 'reply',
      id: 'test',
      title: '助理测试通知',
      body: '浏览器通知已就绪，点击可回到助理对话页。',
      tag: 'agent-mesh-test',
      renotify: true,
      target: '#/assistant',
    })
    return { ok: true, reason: '' }
  } catch (err) {
    return { ok: false, reason: err?.message ?? '发送测试通知失败' }
  }
}

export async function testNotifySound(type = 'decision') {
  if (!isAudioSupported()) return { ok: false, reason: '当前浏览器不支持音频播放' }
  const vol = currentPrefs.volume > 0 ? currentPrefs.volume : 60
  const ok = await playNotifySound(type, { volume: vol, fromUserGesture: true })
  return ok ? { ok: true, reason: '' } : { ok: false, reason: '音频尚未就绪，请再点一次试听' }
}

export function observeAssistantView(view, { onAssistantChat = false } = {}) {
  const visible = typeof document !== 'undefined' && document.visibilityState === 'visible'
  const result = notifyEvents(prevState, view, currentPrefs, { visible, onAssistantChat })
  prevState = result.state
  for (const notice of result.notices) {
    if (notice.channels.notification && getNotifyPermission() === 'granted') {
      void showSystemNotification(notice).catch(() => {})
    }
    if (notice.channels.sound) {
      void playNotifySound(notice.type, { volume: currentPrefs.volume })
    }
  }
  return result.notices
}

export function startAssistantNotify() {
  startCount += 1
  if (startCount === 1 && typeof window !== 'undefined') {
    attachWakeListeners()
    if (isSwSupported()) {
      navigator.serviceWorker.addEventListener('message', onSwMessage)
      if (currentPrefs.notification) void registerServiceWorker()?.catch(() => {})
    }
    window.addEventListener('storage', onStorage)
  }
  return () => {
    startCount = Math.max(0, startCount - 1)
    if (startCount === 0 && typeof window !== 'undefined') {
      detachWakeListeners()
      if (isSwSupported()) navigator.serviceWorker.removeEventListener('message', onSwMessage)
      window.removeEventListener('storage', onStorage)
    }
  }
}
