# Spec Delta

## Purpose

让 Windows 登录会话成为可发现、可授权的执行宿主，使云端 Agent 能调用明确登记的桌面 MCP 能力，同时不把 Windows 机器暴露为通用命令执行器。

## ADDED Requirements

### Requirement: Windows host reports session availability
The Windows host SHALL report whether its authenticated user session and each registered provider are available, and SHALL withdraw or mark unavailable capabilities when their provider cannot accept work.

#### Scenario: User session is unavailable
- **WHEN** no supported user session is active or the host loses its Hub connection
- **THEN** the host SHALL report its execution capabilities as unavailable and new invocations SHALL not be accepted

#### Scenario: Provider becomes unavailable
- **WHEN** a registered MCP provider disconnects or fails its health check
- **THEN** only capabilities supplied by that provider SHALL become unavailable until the provider recovers

### Requirement: Windows host exposes only registered typed operations
The Windows host SHALL expose operations from explicitly configured MCP providers as typed capabilities and SHALL NOT expose arbitrary Bash, PowerShell, command-line, or general process execution through this host.

#### Scenario: Invoke an advertised provider operation
- **WHEN** an authorized request targets an operation advertised by a configured and available provider
- **THEN** the host SHALL validate the operation input against its advertised schema and dispatch only that operation

#### Scenario: Invoke an unadvertised operation
- **WHEN** a request targets a command, provider, or operation that is not currently advertised
- **THEN** the host SHALL reject the invocation without starting a process or calling another provider operation

### Requirement: Windows operation authorization is device scoped
The Windows host SHALL require the Hub to authorize each invocation for the registered device and requested capability before dispatching it to a provider.

#### Scenario: Invocation lacks current authorization
- **WHEN** the Hub denies an invocation or its authorization revision is stale
- **THEN** the host SHALL reject the invocation and SHALL NOT call the provider

### Requirement: Windows host identifies interactive-session limitations
The Windows host SHALL expose whether the active desktop session can support each provider operation, including limitations caused by sign-out, lock state, or unavailable interactive UI.

#### Scenario: Operation requires an interactive desktop
- **WHEN** the user is signed out, the desktop is locked, or required UI interaction is unavailable
- **THEN** the affected operation SHALL be reported as blocked or unavailable with an actionable reason before execution

### Requirement: Windows MCP 网关只执行本地审核并显式映射的工具
Windows 宿主 SHALL 允许用户配置本地 stdio MCP provider，并将其已审核工具映射到稳定的 capability/operation ID。网关 SHALL 在本地校验 operation 输入、映射后的 MCP 参数和输出结果；可配置的参数映射 SHALL 仅能读取 operation 输入中的 JSON Pointer、使用本地常量，或通过显式启用的受限素材/工作目录绑定生成本机路径。结果映射 SHALL 只投影本地配置的字段。工具发现 SHALL NOT 自动向 Hub 或 Router 暴露新发现的 MCP 工具。

#### Scenario: MCP 公布了未登记的工具
- **WHEN** 已配置的 MCP server 公布了一个没有本地 operation 映射的工具
- **THEN** 该工具 SHALL 不能被远程调用，也 SHALL NOT 出现在 capability manifest 中

#### Scenario: operation uses a locally configured argument mapping
- **WHEN** an authorized invocation matches a reviewed operation with an argument mapping
- **THEN** the gateway SHALL validate the invocation against the operation input schema, resolve only configured bindings, validate the resulting arguments against the current MCP input schema, and call only the pinned MCP tool

#### Scenario: MCP result is projected to a stable operation output
- **WHEN** the configured MCP tool returns structured data
- **THEN** the gateway SHALL expose only fields selected by the local output mapping and SHALL validate the projected result against the operation output schema before returning it

#### Scenario: mapping is malformed or references unavailable data
- **WHEN** a configured pointer, binding, schema, or result field is invalid or unavailable
- **THEN** the gateway SHALL fail the invocation before calling the MCP tool where possible, and SHALL NOT broaden the mapping or fall back to another tool

#### Scenario: 已配置工具的 schema 发生变化
- **WHEN** 已配置的 MCP 工具缺失，或记录的 MCP 输入 schema 指纹与当前工具 schema 不一致
- **THEN** 受影响的 capability SHALL 在本地映射完成复核和更新前保持不可用

### Requirement: 剪映草稿与源工程隔离
剪映 capability SHALL 在任务专属暂存区创建首期草稿和预览，且 SHALL NOT 覆盖源素材或已有草稿。已配置的 MCP provider 无法满足这些条件时，该 capability SHALL 保持不可用。

#### Scenario: 生成草稿供预览
- **WHEN** 已授权任务使用许可的媒体引用调用已登记的剪映草稿 operation
- **THEN** 宿主 SHALL 在任务专属暂存区生成可由目标剪映客户端打开预览的可编辑草稿
- **AND** 源素材和已有草稿 SHALL 保持不变

#### Scenario: Provider 无法隔离草稿写入
- **WHEN** 已配置的 MCP provider 无法在不覆盖源素材或已有草稿的情况下生成草稿
- **THEN** 宿主 SHALL 在分派前拒绝该 operation，或将 capability 报告为不可用

### Requirement: 剪映媒体访问必须使用获准的引用
Windows 宿主 SHALL 只从任务 artifact 引用或本地配置的媒体根目录解析剪映输入素材，且 SHALL NOT 接受远程调用提供的任意绝对路径或网络位置。

#### Scenario: 调用指定了未获准的路径
- **WHEN** 远程调用提供的原始路径位于已配置媒体根目录之外，或指向网络位置
- **THEN** 宿主 SHALL 在调用 MCP provider 前拒绝该调用

#### Scenario: 调用使用获准的媒体引用
- **WHEN** 远程调用提供了当前任务获准使用的 artifact 引用或任务媒体引用
- **THEN** 宿主 SHALL 在获准的本地范围内解析该引用，并仅将解析后的暂存素材传给已配置的 MCP operation
