# @agent-mesh/host

底座。根服务 `ctx.mesh` 按清单挂载插件，分发命令、节点方法和观察查询，管理启动与关闭。

## 写一个插件

```ts
import { definePlugin, onClose } from '@agent-mesh/host'

export default definePlugin({
  name: 'mesh-example',
  inject: ['meshNotify'],
  provide: ['meshExample'],
  storage: [['example', 'KV 桶', '自有', '30 天', 'created']],
  commands: { 'example.list': { run: ({ meshExample }) => meshExample.list() } },
  apply(ctx) {
    const example = new Example(ctx.mesh.store)
    onClose(ctx, () => example.close())
    ctx.provide('meshExample', example)
    ctx.on('mesh/start', () => example.start())
  },
})
```

`apply` 只创建对象。`mesh/listen` 开始监听，`mesh/start` 开始定时器和网络，`onClose` 登记的清理按相反顺序执行。

## 子路径

插件只需要 `.`。`./host` 是底座本体，由装配根使用；`./registry` 是登记表工具。
