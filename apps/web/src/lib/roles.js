// 几种不是 Agent 的发起方。名字和 Agent 一个写法，都是「节点别名/英文名」；图标在 Avatar.jsx。

/** 管理员，以及守护按时发起的定时任务。 */
export const OPERATOR = 'mesh'
/** 助理。 */
export const ASSISTANT = 'robot'
/** 技能的自动下发。 */
export const AUTO_SYNC = 'sync'
/** 没有登记成 Agent 的本机命令行。 */
export const LOCAL_CALLER = 'local'
