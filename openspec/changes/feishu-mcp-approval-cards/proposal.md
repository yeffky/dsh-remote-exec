# Proposal

## Why

动态 MCP 工具和 typed device capability operation 在缺少授权时会进入不同的云端审批接口。飞书卡片此前只接入动态 MCP 工具，设备能力操作仍走 DSH `ctx.approval`，用户无法在飞书完成这类单次审批。

需要补上可见、可审计、默认失败关闭的审批闭环，同时避免为此公开 DSH 服务或暴露 DSH 访问令牌。

## What Changes

- 为动态 MCP 调用和 typed device capability operation 定义从创建审批请求、投递飞书交互卡片、通过 Feishu WebSocket 长连接验证用户动作、返回单次决策到审计终态的完整流程。
- 在飞书卡片中展示经过脱敏的设备、Server、工具、任务和输入摘要，并提供“允许本次调用”和“拒绝”操作。
- 在已有认证的 Superagent 客户端提供只读待处理审批与历史记录视图，展示状态和脱敏审计时间线；批准与拒绝只通过飞书卡片完成。
- 绑定精确的设备、Server、工具、任务、目录版本、schema 指纹、参数摘要和授权 revision。批准只允许这一次调用，不修改长期 grant。
- 为 bot/app 身份校验、审批者白名单、事件去重、请求 nonce、过期、撤销、长连接故障和审批状态变化定义要求。
- 保留设备侧 Server 启用状态、工具 allowlist、schema、参数和限额校验。审批不能扩大本机权限。

### 不在本次范围内

- 不公开 DSH 服务，也不将 DSH token 放入飞书卡片或浏览器。
- 不通过卡片创建长期、项目级或全设备 MCP 授权。
- 不改变 MCP Server 配置、工具发现、工具路由和设备本地确认策略。
- 不把普通聊天文本中的“批准”当作审批动作。

## Capabilities

### New Capabilities

- `mcp-tool-approval`: 管理动态 MCP 调用的单次审批请求、飞书卡片动作、WebSocket 事件消费、审批状态和审计结果。

### Modified Capabilities

无。现有 `execution-policy` 定义远程 Shell 命令审批；本变更为动态 MCP 调用补充独立的审批交互契约。

## Impact

影响 `src/cloud/plugin-shell.ts` 的审批适配器、`src/cloud/hub.ts` 的 MCP 与 typed environment 调用审批生命周期、Superagent 飞书消息发送与事件处理、Superagent 客户端管理页、审批状态存储和测试。飞书应用需要启用交互卡片回调事件，服务通过现有 bot WebSocket 长连接接收动作，无需配置 HTTPS 回调地址或公开 DSH 管理 API。
