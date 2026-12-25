// 开发测量开关：仅记录段名、范围、耗时，不记录响应内容。时间都从打开页面算起。
const enabled = () => typeof localStorage !== 'undefined' && localStorage.getItem('console-perf') === '1'
const measured = () => {
  window.__consolePerf ??= { requests: [], restored: null, firstContent: null }
  return window.__consolePerf
}
/** 本机存的内容读完了。 */
export function resultsRestored() {
  if (enabled()) measured().restored = performance.now()
}
export function requestStarted(section, mesh) {
  if (!enabled()) return () => {}
  const sample = measured()
  const row = { section, mesh, start: performance.now() }
  sample.requests.push(row)
  return () => {
    row.ms = performance.now() - row.start
    console.info('[console-perf] request', row)
  }
}
const visible = (el) => el.getClientRects().length > 0
/** 页面里已经有内容，也没有加载占位。 */
const contentShown = () => {
  const view = document.getElementById('view')
  return Boolean(view?.textContent.trim()) && ![...view.querySelectorAll('.page-loading')].some(visible)
}
export function observeFirstContent() {
  if (!enabled()) return
  const sample = measured()
  const observer = new MutationObserver(() => {
    if (!contentShown()) return
    sample.firstContent = performance.now()
    console.info('[console-perf] first-content', sample.firstContent)
    observer.disconnect()
  })
  observer.observe(document.getElementById('root'), { childList: true, subtree: true })
}
