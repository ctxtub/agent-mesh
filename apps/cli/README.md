# @agent-mesh/cli

`agent-mesh` 命令行与守护的装配根。`src/daemon.ts` 读配置、占用实例锁、打开存储，再把整棵插件树交给底座。

## 入口

稳定入口是仓库根的 `bin/agent-mesh.mjs`。
