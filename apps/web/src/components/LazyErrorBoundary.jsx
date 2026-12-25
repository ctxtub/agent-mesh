// 页面和面板的兜底：代码文件没下载到或渲染出错时，只替换这一块内容。
import { Component } from 'react'
import { Button } from '@/components/ui/button'
import Empty from './Empty.jsx'

// Chrome、Firefox 与 Safari 下载模块失败时的报错文案
const LOAD_FAILED = /dynamically imported module|importing a module script/i

export default class LazyErrorBoundary extends Component {
  state = { message: null }

  static getDerivedStateFromError(error) {
    return { message: LOAD_FAILED.test(error?.message) ? '加载失败，请检查网络后重试。' : '页面出错了，请重试。' }
  }

  render() {
    const { message } = this.state
    if (!message) return this.props.children

    // 有的浏览器会记住没下载到的模块，刷新后才重新请求。
    return (
      <Empty as="div" role="alert">
        {message}
        <Button type="button" variant="outline" size="sm" className="ml-2" onClick={() => window.location.reload()}>
          重试
        </Button>
      </Empty>
    )
  }
}
