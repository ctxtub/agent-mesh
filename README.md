# Agent Mesh

**把几台设备上的 AI Agent 连成一个团队，你在一处说一句，活就交给合适的那个去做。**

每台设备跑一个守护，让已经装好、已经登录的 Claude Code、Codex 这类 Agent 互相派活、交回结果。只有一台机器也能用。

## 核心功能

- **跨设备派活**：在笔记本的 Claude Code 里说一句，就能让服务器上的 Codex 去做，结果回到当前会话。
- **自动选人**：由决策模型挑设备、Agent 和模型，先排除离线、冷却中和查到额度已用完的。
- **常驻助理**：在网页或飞书里交代事情，它派出去、跟进度、讲结论，要你拿主意时来问你。
- **语音通话**：在网页上直接和助理打电话，用的是 Gemini Live，要填自己的密钥，见[网页语音](docs/01-快速入门/按功能配置.md#网页语音)。
- **统一控制台**：所有设备的任务、过程和结果在一个页面看，手机也能用。
- **技能和 MCP 只维护一份**：改一处，自动装到各台设备上配置好的 Agent，改坏了能退回。

![架构图：用户把事情交给助理，助理派给任务与智能调度，分到各台设备的 Agent 执行，结果原路交回；支持 MCP 的外部 Agent 也能直接派任务](docs/images/architecture.png)

## 为什么做它

这是我对 Agent 之间怎么协作（Agent2Agent）、个人助理该是什么样（Personal Agent）的思考和实践。它从 2026 年 10 月起每天在我自己的几台设备上使用，迭代了 1300 多次提交，现在整理成开源版本。

## 界面预览

自带一个网页控制台，电脑和手机都适配，点图可以看大图。

[![助理：左边对话，右边是等你决定的事、任务和待办](docs/images/assistant.png)](docs/images/assistant.png)

<table>
  <tr>
    <td width="50%"><b>任务：过程和结果都能回看</b><br><a href="docs/images/task.png"><img src="docs/images/task.png" alt="任务页"></a></td>
    <td width="50%"><b>Agent：每台设备上有谁，额度还剩多少</b><br><a href="docs/images/agents.png"><img src="docs/images/agents.png" alt="Agent 页"></a></td>
  </tr>
  <tr>
    <td width="50%"><b>任务调度：派给了谁，为什么是它</b><br><a href="docs/images/dispatch.png"><img src="docs/images/dispatch.png" alt="任务调度页"></a></td>
    <td width="50%"><b>远程执行：谁在哪台设备上跑了什么</b><br><a href="docs/images/exec.png"><img src="docs/images/exec.png" alt="远程执行页"></a></td>
  </tr>
</table>

手机上：

<table>
  <tr>
    <td width="25%" align="center"><b>和助理对话</b><br><a href="docs/images/mobile-chat.png"><img src="docs/images/mobile-chat.png" alt="手机上的助理对话"></a></td>
    <td width="25%" align="center"><b>语音通话</b><br><a href="docs/images/mobile-call.png"><img src="docs/images/mobile-call.png" alt="手机上的语音通话"></a></td>
    <td width="25%" align="center"><b>收发图片、语音和文件</b><br><a href="docs/images/mobile-files.png"><img src="docs/images/mobile-files.png" alt="手机上的图片、语音和文件"></a></td>
    <td width="25%" align="center"><b>总览</b><br><a href="docs/images/mobile-overview.png"><img src="docs/images/mobile-overview.png" alt="手机上的总览"></a></td>
  </tr>
</table>

## 开始用

需要 Node.js 22.18 以上，支持 Linux 和 macOS。

```sh
npm ci
npm run build
npm run demo      # 在临时目录里起两个节点，互相派一次任务，不需要账号
```

真正派活要先装好 [T3 Code](https://github.com/pingdotgg/t3code)，再照[快速上手](docs/01-快速入门/快速上手.md)接入一台机器和一个 Agent，大约改 5 个配置项。其他功能都是可选的，每项一段现成的配置，见[按功能配置](docs/01-快速入门/按功能配置.md)。

设备之间两两直连，随时可以再加：

![拓扑图：每台设备跑一个守护，本机的 Agent 经本机 MCP 派活、经 T3 Code 接活；节点两两直连；对外的 MCP 入口可选，只开在主节点](docs/images/topology.png)

## 接更多 Agent

Claude Code、Antigravity、Codex 和 DeepSeek Harness 已经适配好。其他支持 ACP 的 Agent [改配置就能接](docs/03-宿主接入/T3接单指南.md#5-接入更多-agent)，不支持 ACP 的可以[写适配插件](docs/02-核心设计/适配器扩展规范.md)。

## 文档

[文档导航](docs/README.md) · [核心概念](docs/01-快速入门/核心概念.md) · [整体架构](docs/02-核心设计/整体架构.md) · [部署与运维](docs/04-运维管理/部署与运维指南.md) · [参与开发](AGENTS.md)

## 安全提醒

为一个人和他自己的设备设计：设备加入后互相信任，能派任务就约等于能在那台机器上运行命令。不要接入别人的设备，也不要把端口直接开到公网，详见[安全威胁模型](docs/02-核心设计/安全威胁模型.md)。发现安全问题，请用仓库的 **Security → Report a vulnerability** 私下告诉作者。

## 许可证

[MIT](LICENSE)，第三方内容见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。这是个人项目，按现状提供，不承诺维护和答疑；与文中提到的各家产品没有从属或合作关系。
