# @agent-mesh/infra

底座用到的外部能力：配置外壳、密钥引用、控制 socket 协议、节点请求、文件、诊断。

## 配置

`./config` 校验 `mesh.json` 外壳（身份、监听、节点、宿主表），其余段由各插件用 `ConfigSection` 声明并校验。段可以嵌套，子段先解析，结果经 `children` 交给父段。

## 用法

没有 `.` 入口，按子路径取用。
