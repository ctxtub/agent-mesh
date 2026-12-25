# @agent-mesh/store

SQLite 存储：任务、消息、事件、键值桶、变更日志和按时间清理。

## 用法

`new Store(path)` 打开数据库，新库直接建表，结构版本不符时拒绝打开；`InstanceLock` 保证一台设备只有一个守护。表结构在 `./schema`。桶名由使用它的插件在 `storage` 里登记。
