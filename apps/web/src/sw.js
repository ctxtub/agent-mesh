// 控制台 Service Worker：静态资源缓存与浏览器通知点击。
// 控制台从站点根目录注册 Service Worker。
// 版本号、构建指纹与预缓存清单由 vite.config.mjs 在构建时写入：发布新版本后 sw.js 内容变化，
// 浏览器安装新 Worker 并预缓存，激活时删除旧缓存。sw.js 自身由服务端以 no-cache 提供。
// 只缓存本作用域内的静态文件；/api、/healthz、语音通道与所有非 GET 请求不经过这里。
// 页面直接从缓存打开，不等网络；登录过期由接口的 401 发现，再打开带登录标记的地址，那个地址不经过这里（见 lib/sign-in.js）。
const VERSION = '__MESH_PRODUCT_VERSION__'
const CACHE = `console-${VERSION}-__MESH_BUILD_ID__`
const PRECACHE = __MESH_PRECACHE_MANIFEST__
const SIGN_IN_PARAM = 'sign-in'
// 不缓存、不拦截的路径（相对作用域）
const BYPASS = (path) => path === 'api' || path.startsWith('api/') || path === 'healthz' || path === 'ws' || path.startsWith('ws/')
// 只把明确的 200 同源响应写入缓存；302 等跳转在 Service Worker 里表现为 opaqueredirect（状态 0），不会被缓存
const cacheable = (response) => response !== undefined && response.status === 200 && response.type === 'basic' && !response.redirected

/** 同源静态 GET 的路径，其余请求由浏览器直接处理。 */
function staticPath(request) {
  if (request.method !== 'GET') return null
  const url = new URL(request.url)
  if (url.origin !== self.location.origin) return null
  const path = url.pathname.slice(1)
  return BYPASS(path) ? null : path
}

async function put(request, response) {
  if (!cacheable(response)) return response
  const cache = await caches.open(CACHE)
  // 克隆后再返回：响应体只能读一次
  await cache.put(request, response.clone())
  return response
}

// 哈希命名的构建产物与预缓存清单里的文件：缓存优先，未命中才走网络
async function cacheFirst(request) {
  const cached = await caches.match(request, { ignoreSearch: true })
  if (cached) return cached
  return put(request, await fetch(request))
}

// 页面用本版本缓存的 index.html，它引用的脚本和样式也都在同一份缓存里
async function openPage(request) {
  const cache = await caches.open(CACHE)
  return (await cache.match(new URL('index.html', self.registration.scope).href)) ?? fetch(request)
}

// 文件名带哈希的产物内容不会变，旧版本已经存过的直接拿来用；其余绕过 HTTP 缓存重新取
async function currentFile(path, url) {
  const known = path.startsWith('assets/') ? await caches.match(url.href) : undefined
  // 禁止跟随跳转：登录失效时安装失败，保留旧版本，下次打开再试
  return known ?? fetch(new Request(url, { cache: path.startsWith('assets/') ? 'default' : 'reload', redirect: 'manual' }))
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const base = self.registration.scope
      try {
        const cache = await caches.open(CACHE)
        await Promise.all(
          PRECACHE.map(async (path) => {
            const url = new URL(path, base)
            const response = await currentFile(path, url)
            if (!cacheable(response)) throw new Error(`precache failed: ${path}`)
            await cache.put(url, response)
          }),
        )
      } catch (error) {
        // 不留半成品缓存
        await caches.delete(CACHE)
        throw error
      }
      await self.skipWaiting()
    })(),
  )
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys()
      await Promise.all(keys.filter((key) => key.startsWith('console-') && key !== CACHE).map((key) => caches.delete(key)))
      await self.clients.claim()
    })(),
  )
})

self.addEventListener('fetch', (event) => {
  const request = event.request
  const path = staticPath(request)
  if (path === null) return
  if (request.mode === 'navigate') {
    const page = path === '' || path === 'index.html'
    if (page && !new URL(request.url).searchParams.has(SIGN_IN_PARAM)) event.respondWith(openPage(request))
    return
  }
  if (path === '' || path === 'index.html' || path === 'manifest.webmanifest' || path.startsWith('icons/') || path.startsWith('assets/')) {
    event.respondWith(cacheFirst(request))
  }
})

// 助理浏览器通知点击处理。
self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  const target = typeof event.notification.data?.target === 'string' ? event.notification.data.target : '#/assistant'
  event.waitUntil(
    (async () => {
      const scope = self.registration.scope
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
      const sameOrigin = windows.filter((client) => {
        try {
          return new URL(client.url).origin === self.location.origin
        } catch {
          return false
        }
      })
      const client = sameOrigin.find((win) => win.focused || win.visibilityState === 'visible') ?? sameOrigin[0]
      if (!client) {
        await self.clients.openWindow(new URL(target, scope).href)
        return
      }
      await client.focus().catch(() => {})
      client.postMessage({ type: 'agent-mesh-open', target })
    })(),
  )
})
