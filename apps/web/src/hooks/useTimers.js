import { useEffect, useState } from 'react'

/** 每隔 ms 更新一次的当前时间，用来显示已耗时；active 为假时不走。 */
export function useNow(ms, active = true) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!active) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), ms)
    return () => clearInterval(timer)
  }, [ms, active])
  return now
}

/** 挂载满 ms 后变为 true：加载占位晚一点出现，快请求不闪。 */
export function useDelayed(ms = 200) {
  const [passed, setPassed] = useState(false)
  useEffect(() => {
    const timer = setTimeout(() => setPassed(true), ms)
    return () => clearTimeout(timer)
  }, [ms])
  return passed
}
