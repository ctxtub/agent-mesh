// React 版控制台入口：挂载点与全局样式引入。
// 不包 StrictMode：轮询类副作用（健康圆点 5 秒、共享刷新节拍 30 秒）在开发态会被重复调用，请求量翻倍。
import { createRoot } from 'react-dom/client'
import App from './app/App.jsx'
import './styles.css'
import { registerConsoleWorker } from './app/pwa.js'
import { restoreQueries } from './lib/api.js'
import { observeFirstContent, resultsRestored } from './lib/perf.js'
import { finishSignIn } from './lib/sign-in.js'
import { setupViewport } from './lib/viewport.js'

/** 最多等本机存的内容这么久，读不出来就直接取新的。 */
const RESTORE_MS = 800

finishSignIn()
setupViewport()
observeFirstContent()
void registerConsoleWorker()

const render = () => createRoot(document.getElementById('root')).render(<App />)
const restored = restoreQueries().then(resultsRestored)
void Promise.race([restored, new Promise((resolve) => setTimeout(resolve, RESTORE_MS))]).finally(render)
