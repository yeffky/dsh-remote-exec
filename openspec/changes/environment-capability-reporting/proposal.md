# 提案：扩展 Superagent 执行环境能力上报

## Why

当前 `dsh-remote-exec` 已经把 Superagent Worker 的 Shell 工作转发到 WSL/Linux 执行主机，并通过设备身份、工作区、沙箱和授权规则保护执行路径。Superagent 的 Router/Worker 双层职责已经存在，本变更不重新实现任务路由，而是让现有 Worker 能根据已连接执行环境声明的能力选择合适工具。

当前 daemon 的 `ready` 握手只报告平台、工作根和沙箱状态，Hub 无法知道某台设备是否具备 Android 构建、Windows MCP、剪映、浏览器、硬件或手机交付能力。能力信息只能写进提示词或依赖命令探测，导致 Router/Worker 无法稳定选择环境，且把过多主机细节带入模型上下文。

Superagent 设计文章要求 Router 只负责全局协调和分派，Worker 在隔离上下文中执行，daemon 保持轻量且不保存 Session 状态。本变更将执行环境能力建模为版本化快照：daemon 上报小型摘要，Hub 保存摘要快照并按需向所属 daemon 读取详细 manifest；Hub 可将已校验的 manifest 按 snapshot ID 缓存。Router 只读取摘要，Worker 按需召回与当前任务相关的详细能力。Windows MCP daemon 后续可以通过同一 provider 接口注册剪映或其他 MCP 能力，手机和硬件也可以复用该模型。

## What Changes

- 扩展 daemon ready/更新协议，报告经过验证的环境 capability 摘要、健康状态、快照 ID 和摘要指纹。
- 在 Hub 中保存不可变的 capability summary snapshot，并提供按 snapshot、provider 和 capability ID 查询详细 manifest 的接口；manifest 由该 snapshot 对应的 daemon 提供，Hub 可按 snapshot ID 缓存校验结果。
- 增加执行环境 provider 接口，区分静态能力、动态健康和任务级能力；不把原始 MCP method、主机路径或凭据暴露给 Router/Worker。
- 为现有 Worker 提供按需召回和结构化调用的集成契约；调用携带 capability/operation 版本、任务步骤、授权 revision、有效期、资源上限和幂等键。Router 只消费摘要和分派信息，不新增 Bash 或 MCP 执行能力。
- 允许没有 GitHub repository 的通用任务使用 `taskId`/`projectId` 环境上下文；保留现有 GitHub Ticket workspace 行为和 origin 校验。
- 将执行授权从只适合 Shell repository 的范围扩展为兼容 capability/project/task 的授权；旧 Shell grant 保持可读取和原有语义。
- 实现 Windows MCP daemon、手机 daemon 和后续硬件 daemon 可复用的 provider 接入点；Windows GUI bridge、剪映 MCP 和手机交付按后续阶段实现。
- 增加能力变化、能力失效和任务进展的审计与 Watchdog 观察字段。

## Scope

- Affected specs: `environment-capabilities`（新增）、`remote-execution`（修改）、`execution-policy`（修改）。
- Affected code: 本仓库的 `src/shared/protocol.ts`、`src/cloud/hub.ts`、`src/cloud/plugin-hub.ts`、`src/cloud/plugin-shell.ts`、`src/cloud/execution-policy.ts`、`src/daemon/daemon.ts`，以及新增 capability registry/provider 模块、Windows MCP daemon、手机 daemon、artifact/交付适配器和端到端测试。
- Existing integration: 复用现有 Hub、稳定 device ID、`ctx.shell` 替换、授权服务、审计日志和 daemon sandbox；不替换 `ctx.subprocess`。
- Superagent integration: 只提供与现有 Router/Worker 对接所需的协议和 provider contract，不修改 `dsh-superagent` 或 `deepseek-harness` 的 Router/Worker 源码。

## Exclusions

- 不把 Router 改造成执行器，不为 Router 增加 Bash、PowerShell 或原始 MCP 工具。
- 不修改 `dsh-superagent`、`deepseek-harness` 或其他上层 Superagent Router/Worker 源码。
- Windows 侧 MCP daemon、剪映适配器、手机 daemon 和硬件 provider 属于整体改造范围，可按后续阶段实现。
- 不实现 Artifact Store、视频编辑业务或飞书消息模板；这些使用能力 provider 和已有/后续交付方案接入。
- 不取消现有 GitHub Ticket workspace 隔离、origin 校验、Shell 语义或本地沙箱上限。
- 不允许通过能力上报绕过授权、Bubblewrap、网络白名单、凭据代理或本地确认。

## Dependencies

- 当前 `dsh-remote-exec` 的 Hub/daemon WebSocket RPC、稳定设备身份和协议版本机制。
- 现有 `execution-policy` 的 device/repository/capability 授权与审计。
- Superagent 已有 Router/Worker、Trigger、Assignment、异步后台任务和 Watchdog；本次不修改这些组件，只通过协议、provider 和设备能力接口与其对接。
- Windows MCP daemon 后续必须提供本地 adapter、交互式桌面状态、能力 manifest 和 artifact/result 接口。
