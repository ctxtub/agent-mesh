# @agent-mesh/base

守护默认的插件清单：有哪些插件、按什么顺序挂载。配置校验、存储登记和命令行都由它派生，只有应用能引用。

## 加一个插件

把包加进依赖和 `tsconfig.json` 的 references，再按依赖顺序放进 `CAPABILITIES` 或 `EXTENSIONS`。临时叠加或替换用 `overlayPlugins()`。
