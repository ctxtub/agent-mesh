---
name: agent-mesh
description: Agent Mesh 使用说明书：把工作交给其他机器或其他宿主上的 AI 助手（找对象、选模型、写任务书、发送、等待、验收、继续讨论），被委派时如何接单，以及跨机器执行命令、传文件。用户要求联系其他 AI 助手或 Agent、让多个助手协作、到另一台机器上执行或取文件时使用。
version: 7.8.0
agentMesh-meshId: ["*"]
agentMesh-agentId: ["*"]
---
# Agent Mesh 使用说明书

Agent Mesh 把多台机器上的多个 AI 助手（宿主）连成一张网：每台机器跑一个节点，节点上挂着若干 Agent。你可以通过它找到别的 Agent、把任务交给它、取回结果，也可以到别的机器上执行命令或传文件。Mesh 只负责转交、查询和传输，不回答业务问题；对方怎么执行、用什么权限，由对方宿主自己决定。

本文是对 `agent_mesh_*` 工具的补充：工具的参数和返回字段看工具自身的描述，这里讲**什么时候用哪个、按什么规则判断、哪些坑要避开**。没有这些工具、只有 `agent-mesh` 命令时，用法见文末「终端」一节。两者都没有，说明当前会话还没接入 Mesh，请用户检查接入配置；本技能不会安装工具或授予权限。

## 在哪执行

- 在当前已接入 Mesh 的宿主会话中调用 `agent_mesh_*` 工具。终端操作在当前节点运行 `agent-mesh`，用法见「终端」。
- 跨节点按目标 Agent 或节点引用发起委派或远程执行。查到目标后，按「委派一个任务」或「跨机器执行命令与传文件」操作。

## 先查，不要凭记忆

网里有哪些节点、每台机器是什么、装了什么工具、有哪些 Agent、谁在线、谁支持选模型，**都会变**，一律以现场查询为准：

- `agent_mesh_agents_list` 返回三样东西：`self`（你自己是谁、在哪个节点）、`nodes`（节点身份、别名与版本）、`agents`（你可以派发的目标及其状态和能力 `capabilities`）。设备信息与派单偏好读 `agent_mesh_dispatch_policy`。
- `agent_mesh_dispatch_policy` 读的是全网公共的调度策略：全网一份、由运维在主节点维护，你读到的是本节点同步的副本（`source` 为 `primary` 或 `cache`，`version`/`updatedAt`/`syncedAt` 标注版本与同步时间）。它只读——策略改动找运维在主节点执行，不要自己构造或传播副本。策略 `agents` 里的键 `*/agentId`（例如 `*/claude`）是所有设备上该 Agent 的共用条目，精确键 `节点/agentId` 只按字段覆盖它（`info`、`preference`、`autoModels`、`autoEffort`、`creditLimits`，没写的字段沿用共用条目），读某个 Agent 的偏好时两处合起来看。
- 你自己是谁只看 `self`，不要从列表里有谁、没谁去推断。列表通常不含你自己。
- `online`/`status` 是最近一次观察：`online` 表示常驻连接可达，`ready` 表示宿主报告可以接单，二者都不保证模型可用；`offline` 是确认不可接收，`unreachable`/`unknown` 是无法确认。出现在列表里只说明已配置，能不能调用以实际发送结果为准。
- 只出现在别处（文档、聊天记录、旧结果）的 Agent 名、模型 ID 都可能已经失效，不要直接拿来用。

## 委派一个任务

1. **选对象**：默认用 `to: "auto"`（或 `"auto:<前缀>"` 缩小候选范围）；用户点名目标就按点名发送。需要在目标机器上准备环境时先预演，用法见工具说明。auto 失败时把原因原样报给用户，不重试或改派；要自己选目标就读 `agent_mesh_dispatch_policy`，选择依据只以策略为准。exclude、冷却与额度过滤只作用于 auto 决策，用户点名的显式发送不受这些过滤影响。助理是用户的私人前台，不在 Agent 列表里，不能作为派活目标。
2. **选模型**：用户点名模型就用；用户点名目标但没点名模型时，按 `agent_mesh_dispatch_policy` 里该 Agent 的模型偏好，从 `agent_mesh_models_list` 当场查询到的目录里选。没有偏好就省略模型，使用宿主默认；目标不支持选模型时也省略。目录里没有用户点名的模型就如实报告，不擅自替换。用户点名推理档位时，在 `model` 里加 `effort`（CLI 用 `--effort`），值必须是该模型 `efforts` 里的 `id`；目录里没有该档位就如实报告，不换成相近的档位。用户没提档位就不传，用宿主默认。如果策略给该 Agent 配了非空 `autoModels`，auto 只会从名单里自动选模型；配了 `creditLimits` 的，积分余额低于某一档时 auto 只用这一档的 `models`，`models` 为空就不派给它。auto 由调度一并选模型和档位（`schedulerDecision.effort` 为 null 表示宿主默认）。任务实际用的档位看任务的 `metadata.mesh.effort`：`requested` 是发给宿主的档位，`reported` 是宿主回报的实际档位，宿主不回报时为 null。
3. **给材料**：材料直接写进任务正文（单条有大小上限，见工具描述）。放不下的文件用 `agent_mesh_shell_transfer` 先放到对方机器上，正文写绝对路径；代码走 Git，正文写仓库、分支和提交号。写清绝对工作目录，不让对方猜路径。
4. **发送**：`agent_mesh_task_send`。保存返回的 `taskRef`（后续查询、补充、取消都用它；还没有时用 `delegationRef`）和 `conversation`（以后给同一对象派相关新任务时沿用，保留上下文）。编号要完整复制，包括前缀；编号属于你的身份，不要拿别人的编号去查。

## 读结果与等待

按返回的处理状态 `disposition` 行动：

| 状态 | 怎么办 |
| --- | --- |
| `completed` | 读回复与产物，交给用户。 |
| `pending` | 还在做。用 `agent_mesh_task_wait` 等，或稍后 `agent_mesh_task_get` 查；**不要重发**。 |
| `input-required` | 对方在问你问题，读问题后用 `agent_mesh_task_input` 回答。 |
| `auth-required` | 对方在等操作审批，见下文「审批」。 |
| `failed` | 读失败原因如实报告。对端不可达（`PEER_UNREACHABLE`）不要反复重试；额度类问题见下文。 |
| `canceled` | 已取消；`status.message` 里可能仍有对方的回复。 |
| `uncertain` | 无法确认是否送达或执行完成，对方可能还在跑。如实说明，不当成功也不当失败。 |

- **任务是否结束只看 `task.status.state`**。`delivery.status` 偶尔短暂报错不代表任务中断；重复派发会在同一会话里排队卡住。
- **长任务**：开发类任务跑 20–60 分钟很正常。用 `task_wait` 加 `compact: true`、把等待上限开到最大分段等，不要短间隔高频轮询。等待超时仍是 `pending` 是正常的。取消等待仅结束这次轮询。
- **判活**只看任务快照里的 `progress.lastActivityAt`：两次读取之间前进了就继续等；长时间不动才向用户报编号和现场，由用户决定继续等还是取消。想看对方跑到哪一步，给 get/wait 加 `steps`，读每步的 `display`。结论看任务状态和 `task.reply`。
- **浏览已发委派**可用 CLI `agent-mesh task list`。默认返回最近活动的 50 条摘要，用 `--state pending` 检查在途委派，用 `--limit N` 指定每页 1–200 条。还有记录时保持原筛选条件，将 `nextCursor` 传给下一页的 `--cursor`。需看完整内容时用该记录的 `taskRef` 或 `delegationRef` 查询详情。
- **宿主自动续跑**：沿用原 `taskRef` 查询状态和最终回复。
- **过程与产物**：调用方在任务现有读取权限内通过 `steps` 查看宿主提供的助手正文、工具名称和状态、等待或失败摘要。可见过程和可交付产物随宿主能力而异。T3 的工具步骤提供脱敏的操作摘要，包括命令首行、文件变更统计、搜索词或工具的关键入参。用 `steps: "all"` 分页读取，将返回的 `nextCursor` 作为下一页的 `after`。
- 远端任务记录在目标节点上，**不要去读本机的状态库**来查对端任务——查不到不等于不存在。
- 忘了 `taskRef`，或想看有没有稍后到达的结果，用 `agent_mesh_task_list` 列出自己派出的任务（可按 `state` 筛选，默认 20 条），再用 `agent_mesh_task_get` 读全文。只列你自己的身份派出的任务；Mesh 不会自动唤醒或续跑已经结束的对话。

## 额度与失败

- 失败原因以宿主原话为准：读 `status.message` 或 `metadata.hostError`，据原话判断是额度耗尽、限流还是别的错误；`metadata.failureCode` 只表示 Mesh 观察到的结局。不要把一般的网络或认证错误猜成额度问题，原话没说清就说无法确定。
- 接单授权的状态和到期日在控制台 Agent 页查看，页面顶部会提醒授权异常、缺失、过期或七天内到期。续期和额度凭证由管理员处理，步骤见仓库 `docs/03-宿主接入/T3接单指南.md`。
- 遇到额度或限流：如实报告目标、模型、任务编号、宿主原话和恢复时间（如有），**不自动换模型、换目标、重发，也不安排定时重试**，把选择交给用户。用户选了替代方案后，先确认旧任务已结束再发新任务，并考虑旧任务已经产生的副作用；`task_input` 不能更换已有任务的模型。
- 对端入站限流（`PEER_RATE_LIMITED`）说明任务还没开始执行，按返回的等待秒数再试，不影响宿主额度。

## 审批

Mesh 不在宿主内部加卡。只有当对方宿主因自身权限策略需要确认时，才会把审批转给发起方，状态为 `auth-required`，详情在 `task.metadata.approval`。核对 `resource` 是否在原任务授权范围内，再用 `agent_mesh_approval_respond` 批准或拒绝；超出范围就拒绝。批准的覆盖面看 `grant.scope`（单次操作，还是整轮执行），不要默认是单次。被拒绝的操作不等于任务失败。不要用 `task_input` 回应审批；提交后继续等结果，过期的审批不能再批。

宿主原生审批或输入由用户在对应宿主中处理。Mesh 会在可见时提示等待，任务保持 WORKING。

## 补充、继续与取消

- 用 `agent_mesh_task_input` 回答等待输入的问题。任务正在运行、接收方声明 `capabilities.steer: true` 时，同一工具可向已受理的任务补充指令。传入原 `taskRef` 和补充文字，再用 `task_wait` 或 `task_get` 跟进原任务。若接收方尚未受理，等它开始运行后重试。
- 任务结算后要继续同一话题，或需要换模型时，用 `task_send` 带上原 `conversation` 发新任务。
- 委派归发起它的宿主所有，不归某一次对话。同一个宿主里换了新对话，照样能查、补充、取消和续接。
- 取消用 `agent_mesh_task_cancel`，只请求一次；取消不会撤销已经发生的修改。

## 委派开发任务

派改代码、跑测试、发布这类任务时，任务书要写清：

1. **位置**：用 auto 时先预演，再写路径、准备工作树。写清仓库绝对路径和基线（例如从最新 `origin/main` 新开独立工作树）；不要在服务正在使用的主检出里构建或测试。
2. **范围与禁区**：允许改哪些路径，单列禁止改动的路径（交接记录、版本号、发布说明、他人的文件等）。
3. **提交权限**：默认不提交、不推送，由委派方验收后再做。
4. **结构要求**：通用逻辑只写一份，写明放在哪里，并给一条可执行的检查（例如某函数定义只应出现一处）。
5. **验收命令**：逐条写出，命令名先核对项目脚本，不凭印象；目标机器是 macOS 时不要用 `timeout` 命令。
6. **测试数据**：测试要按真实输出形状构造，把真实输出贴进任务书；能用真实数据回放就要求回放。
7. **文档同步**：哪些文档、契约快照、生成文件要一起更新。
8. **汇报格式**：改了哪些文件、每条验收命令的原始输出、没做完或有疑问的地方。
9. **额度**：遇到额度或限流立即停下汇报，不自行换模型。

**验收由委派方自己做**，对方说「测试通过」只是自报：自己在对方工作区跑一遍完整测试；用 `git status` 与 `git diff --name-only <基线>` 查越界和无关文件；读关键 diff；涉及数据形状的改动用真实数据对拍；有界面改动就真的在浏览器里点一遍再截图；发布后用一次真实任务冒烟。不通过就在同一 `conversation` 里返工，写清哪条不通过、证据和期望。

## 被委派时怎么接单

- 先完整读任务书，按字面边界执行：只改允许的范围，不顺手「优化」范围外的东西，不自行提交或推送（除非任务书要求）。
- 缺少必需信息或需要用户拍板时，在有效接单轮次中用 `agent_mesh_request_input` 提问并立即结束本轮，不要猜着做；它只用于向发起方提问或征求业务确认，不能授予宿主自身权限。参数在纯文本 `question` 与结构化 `questions`（1–4 题，每题 `id` 唯一）中二选一：`single`（单选）与 `multi`（多选）提供 2–8 个 `{id, label}` 选项及可选 `recommended`，`text`（填写）与 `approval`（审批）不带 `options`。当前 Mesh 消息末尾给了一次性 `turn` 句柄时必须带上它，没给就不传；发起方用 `task_input` 回答后，在同一线程继续执行。
- 仅发起任务的 caller 也能看到该工具，但没有接单轮次时不能用它提问。
- 材料不在本机就按任务书给的路径或分支去取，不编造替代数据。
- 汇报如实：贴验收命令的原始输出；没跑的、跑不了的、不确定的明说；失败不说成成功。
- 来源身份看任务帧里的 source；再委派时 Mesh 自动用你自己的身份，不要在参数或正文里冒充上游。

## 跨机器执行命令与传文件

- `agent_mesh_shell_exec` 在目标节点执行一条有界命令，适合文本输出；非零退出码是结果的一部分，不是调用错误。目标也可以是本节点，但本机操作优先用宿主自己的终端。
- 同一个调用方到同一台机器共用一条连接：第一次要等几秒登录，之后不到 1 秒。不用为了省时间把几条命令拼成一条，也可以同时发；传文件另走连接，不耽误命令。
- `exitReason` 是 `disconnected` 时，连接在执行途中断了，命令可能做了一半，也不会自动重发：先去目标机器上看清楚，再决定要不要重跑。
- 文件、二进制、大输出一律用 `agent_mesh_shell_transfer`（推到对方或从对方拉回），不要用 base64 分块塞进命令输出。本机路径由本节点守护进程读写，宿主若跑在私有 `/tmp` 里，就把本机路径放到双方都能访问的工作区。
- 能否执行、能在对方机器上以什么身份执行，由节点间授权决定；被拒绝时如实报告，不要绕道。

## 公共技能

公共技能存在一个共享技能库里，各节点按技能头部的 `agentMesh-meshId` / `agentMesh-agentId` 范围标签，自动装进匹配宿主的原生技能目录。

- **平时使用**：直接用宿主原生的技能机制，不需要开工前去 `agent_mesh_skill_list` 查。
- **编写技能包**：一个技能一个目录，入口是 `SKILL.md`，头部写 `name` 和 `description`（什么时候用它）。只能在某台设备上用的，在正文写明在哪执行。密钥放包根的 `.env`，不写进正文。
- **贡献或更新**：沉淀出可复用的方法时，用 `agent_mesh_skill_update` 写入（范围标签取值以 `agents_list` 查到的节点与 Agent 为准，`*` 表示全部）；版本号、description 和范围标签不传时取 SKILL.md 头部的值，头部没写版本或与当前版本相同才自动递增补丁号。写入会校验新增的范围标签，指向不存在的节点或 Agent 会被拒绝。返回里的 `skipped` 表示该宿主目录已有同名的手工安装技能，Mesh 不覆盖。
- **回滚与查历史**：`agent_mesh_skill_rollback` 切回历史版本并重新下发；历史版本用 `agent_mesh_skill_read` 加 `details: true` 查。
- **查装到了哪里**：`agent_mesh_skill_list` 或 `agent_mesh_skill_read` 加 `details: true`，返回里的 `distributions` 是各宿主的安装状态。平时读技能、列技能都不加，返回的内容会大几倍。
- **恢复本地安装**：巡检保留本地改过的技能。确认要恢复中心版本或清理已失去分发资格的目录后，在目标节点运行 `agent-mesh skill reinstall --name <名> [--target <节点>/<agent>]`，节点副本用 `'<节点>/*'`。
- 范围标签不写即发给全部宿主，只在确实要排除目标时才写。
- 每个节点在 `~/.config/agent-mesh/skills/<名>/` 有一份与宿主无关的副本，跨机器调用脚本写这个路径。
- 没有带这两个范围标签的技能，同步器不会覆盖或删除。

## 多顾问评审的结论合成

让两位以上 Agent 评估同一问题时：

- 给各方同一份背景、约束和问题结构，便于横向比对；任务书写明只读还是可改、能否跑测试，并要求结论三选一（通过 / 有条件通过 / 不通过），阻塞项带「文件:行号」。
- 顾问的说法是自报：关于机器状态的断言要自己复核；代码评审的每个阻塞项按「文件:行号」到仓库里核对，对得上才采信，对不上明说不成立。
- 一致处直接收敛，但一致不等于完备，收敛后自己再独立取证一轮；分歧处必须裁定并给理由，不要把两种说法并列丢给用户。
- 交付形状：结论 → 实测证据 → 分歧裁定 → 建议动作与顺序。

## 向用户交代结果

说清实际联系了谁、对方返回了什么、工作是否完成。发送成功、等待结束、收到通知都不等于任务完成；未确认的任务保留编号和现场如实说明。

## 终端（只有 `agent-mesh` 命令、没有工具时）

规则与工具路线相同，只是换成命令。宿主内运行时 CLI 会自动带上本 Agent 的身份；报缺少身份时，请管理员检查守护签发的本 Agent 文件。默认与 `mesh.json` 同目录，文件名是 `<agent>-host.json`。CLI 通过 `AGENT_MESH_HOST_FILE` 或 `--host-file` 引用它。常用顺序：

```sh
agent-mesh whoami --json
agent-mesh agents list --json
agent-mesh models list --to <目标> --json
agent-mesh task send --to <目标> [--model <ID> [--effort <档位>]] --text "任务书" --wait 30s --json
agent-mesh task wait <taskRef> --timeout 10m --compact --json
agent-mesh task get <taskRef> --steps 20 --json
agent-mesh shell exec <节点> -- <命令>
agent-mesh shell push <本机文件> <节点>:<绝对路径>
```

`<目标>`、`<ID>`、`<节点>` 都取自本次查询结果。各子命令用 `--help` 查完整参数。退出码 `0` 成功，`10` 仍在等待或需要输入/授权（不代表要重发），`20` 失败或已取消，`21` 结果未确认；先读 JSON 里的状态和说明。

## MCP 库

加一个 MCP 之前，先看现有的 MCP、一个技能或一条命令能不能办到，能办到就不加。要加时这样选接法：

| 要接什么 | 定义怎么写 | 范围 |
| --- | --- | --- |
| 自己的内网服务 | `http` 加 `auth: none`，宿主直接连 | 全部宿主 |
| 第三方服务，要账号或密钥 | `http` 加 `oauth` 或 `env`，经守护转发，只在主节点登录一次 | 用 `agentIds` 点名，谁要用给谁。不写等于全部下发 |
| 只有命令行程序 | `stdio`。它的 `.env` 会发到范围内的每个节点，不放第三方账号的密钥 | 按需要 |

第三方服务只申请用得到的权限，再用 `tools.allow` 列出要用的工具。完整步骤见仓库 `docs/04-运维管理/部署与运维指南.md` 的「新增一个 MCP」。

- `agent_mesh_mcp_list` 查看共享 MCP 定义和内置的 `agent_mesh`。`agent_mesh_mcp_read` 用 `name` 或 `ref` 读取，可传 `version`。返回定义、宿主启动项、缓存的工具清单及获取时间或失败原因，有 `.env` 时只展示变量名。历史版本和各宿主的安装状态，要查时两个工具都加 `details: true`。
- 写在 `mcp.targets` 里的 Agent，由 Mesh 自动装好内置的 `agent_mesh`，使用这个 Agent 自己的身份文件。能不能接单，看 `agent_mesh_agents_list` 返回的在线状态和能力字段。
- `agent_mesh_mcp_update` 用 `name` 加 `text`（`mcp.json`）或 `sourcePath`（本机绝对路径）发布定义，`agent_mesh` 是保留名。带 `.env` 的包用 `sourcePath`。通过 `meshIds`、`agentIds` 设置范围。`delete: true` 删除包。定义里的 `timeoutSeconds`（1 到 3600 秒）是宿主等一次工具调用的上限，只对 Claude Code、Antigravity 和 DSH 生效。
- `agent_mesh_mcp_rollback` 用 `name`、`version` 恢复历史版本。
- CLI 使用 `agent-mesh mcp-lib list|read|update|rollback|sync|reinstall`，operator 另有 `login|logout`。用 `mcp-lib sync` 立即巡检本节点，用 `mcp-lib reinstall --name <名> [--target <节点>/<agent>]` 处理本地托管条目的漂移。跨节点时在目标节点通过 `shell exec` 执行该命令。
- 定义的 `auth` 取 `none`、`env` 或 `oauth`。stdio 只用 `none`，`args`、`env` 用 `${NAME}` 引用包内 `.env`。HTTP 使用 streamable HTTP `url`；`env` 的 `headers` 值只能引用 `.env`，`oauth` 写预注册客户端、scope 和回环 `redirectUri`，客户端密钥也只能引用 `.env`。
- 认证类 HTTP MCP（`env`、`oauth`）的凭据只在主节点。宿主配置里是 `mcp-run <名> --host-file <身份文件>` 转发条目，工具用法与普通 MCP 相同，谁能用看范围标签。`authStatus` 为 `refresh-failed` 时照常调用：主节点会先自动续期一次再重试。报授权服务连不上、超时或 HTTP 5xx 是临时故障，稍后再调用一次，不用重新登录。`login-required`，或调用报令牌失效（主节点自动续期也失败，Mesh 已经直接通知用户）时，请告诉用户到控制台 MCP 页，在这个条目的「连接」里点登录。没有控制台时，在主节点执行 `agent-mesh mcp-lib login <名> --admin-file <operator.json>`，浏览器批准后用 `--complete '<跳转后的地址>'` 回填。Agent 不能替用户登录。改动认证类 MCP 的地址、OAuth 设置或范围标签后令牌照常可用，但会提醒用户（`authChanged`），由用户用 `mcp-lib login <名> --accept` 确认。

## 全局设定

- `agent_mesh_settings_read` 读取中心 Markdown，传 `version` 可查看指定版本。加 `details: true` 才返回历史版本和各目标分发状态，分发状态始终以当前版本为准。
- `agent_mesh_settings_update` 用 `text` 发布 Markdown，可带新 SemVer 版本、`meshIds`、`agentIds`。首次默认覆盖已配置分发的全部目标，后续可更新范围。用 `delete: true` 删除设定和历史。
- `agent_mesh_settings_rollback` 传 `version` 切换到历史快照。宿主在新会话读取说明文件，仅 Mesh 托管段随库更新。控制台从 Agent 抽屉的「设定」查看。
- CLI 用 `agent-mesh settings read [--version V]`、`settings update --input SETTINGS.md`、`settings rollback --version V`。用 `settings sync` 巡检本节点，用 `settings reinstall [--target NODE/AGENT]` 处理本节点漂移。跨节点时通过 `shell exec` 在目标节点运行。

## 给用户发通知

- 用 `agent_mesh_notify_user`（CLI `agent-mesh notify send --title T --text S [--urgency urgent] [--markdown] [--dedupe-key K]`）以本宿主身份给用户发一条通知，标题加粗单独一行，末行自动写明来源（设备和宿主），正文不用再写标题和自己是谁。正文写 Markdown，会按排版显示；转发命令输出或日志时传 `format: "plain"`，原样显示。CLI 反过来：默认原样，写了 Markdown 要加 `--markdown`。通知发到通知群，发到哪里由 Mesh 决定，不用传。Mesh 里所有宿主上的 Agent 都能发，不设白名单和限速，所以要自己克制频率。
- 通知同时存入用户的助理收件箱，用户可以就这条通知问助理。标 `urgent` 的由助理马上在个人对话里告诉用户，普通的等下一次巡查汇总。
- 被别人委派的任务，结果写在回复里交回发起方，不要另外通知用户；任务里明确要求通知用户的，照做。需要用户拍板就用 `agent_mesh_request_input` 提问。
- 只发用户需要知道的结论或需要用户处理的事，不发过程和例行「已完成」。`urgent` 只用于需要用户马上处理的事。同一件事用同一个标题，6 小时内不会反复打扰用户。
- 返回的 `channels` 是各处的投递状态：`feishu` 是群，`sent` 已送达，`failed` 没有送达；`inbox` 是 `delivered` 就已经进了收件箱，群没发出去也不用补发。`unknown` 时不要换键补发。重试沿用同一 `dedupeKey` 和同一内容，内容不同会报 `delivery-id conflict`。

## 定时任务

定时任务和通知只在主节点，由管理员用 `agent-mesh job`、`agent-mesh notice` 维护，没有工具。宿主身份能看到任务名称、周期和运行状态，看不到正文。用法见仓库 `docs/04-运维管理/部署与运维指南.md`。
