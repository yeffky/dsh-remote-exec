# Spec Delta

## Purpose

让执行设备能够管理多个本地 MCP Server，并通过已有的认证设备连接向云端提供一个统一、受控的工具入口。云端可按需发现和调用工具，工具实际执行和本机资源访问仍留在对应设备上。

## ADDED Requirements

### Requirement: Device can manage multiple local MCP servers
设备端 SHALL 允许用户配置多个彼此独立的本地 MCP Server，并分别控制启用状态、启动配置和允许暴露的工具集合。

#### Scenario: Multiple servers are configured
- **WHEN** 用户为设备配置两个或更多 MCP Server 并启用它们
- **THEN** Agent 分别建立各 Server 的 MCP 会话
- **AND** 一个 Server 的启动或停止不会改变其他 Server 的配置

#### Scenario: A server is disabled
- **WHEN** 用户禁用一个已配置的 MCP Server
- **THEN** 该 Server 的工具不出现在设备提供给云端的工具目录中
- **AND** 其他已启用 Server 仍可被发现和调用

### Requirement: Cloud discovers the device MCP tool catalog on demand
设备 SHALL 通过经过设备身份认证的现有连接响应云端的 MCP 工具发现请求，并且只公布本地配置允许暴露的工具。设备无需将 MCP 工具转换为静态 capability/operation 清单。

#### Scenario: Enabled servers expose tools
- **WHEN** 云端请求在线设备的工具目录
- **THEN** 设备返回所有已启用且允许暴露的 Server 工具及其输入 schema
- **AND** 每个工具均带有可区分来源 Server 的稳定名称

#### Scenario: A server is unavailable during discovery
- **WHEN** 某个已启用 Server 无法建立会话或无法响应工具发现
- **THEN** 设备将该 Server 标记为不可用并从本次目录响应中省略其工具
- **AND** 其他可用 Server 的工具仍可返回

### Requirement: Tool names identify their source server
聚合目录中的工具标识 SHALL 在多个 Server 存在同名工具时保持唯一，并允许设备将调用路由回发现该工具的 Server。

#### Scenario: Two servers provide the same tool name
- **WHEN** 两个已启用 Server 发布相同的原始工具名
- **THEN** 聚合目录为两个工具返回不同且稳定的名称
- **AND** 每个名称调用时均路由到原始 Server 和原始工具

### Requirement: Tool catalogs are versioned and stale calls fail closed
设备 SHALL 为每次工具目录响应提供可校验的版本标识；当工具定义或输入 schema 在发现后发生变化时，设备 SHALL 拒绝基于旧目录的调用并要求云端重新发现。

#### Scenario: A tool schema changes after discovery
- **WHEN** MCP Server 在云端发现工具后改变该工具的名称或输入 schema，云端仍提交基于旧目录的调用
- **THEN** 设备拒绝该调用且不将其转发
- **AND** 云端收到需要刷新工具目录的错误

### Requirement: Cloud invokes tools through the device MCP gateway
云端 SHALL 能通过认证设备连接发送标准 MCP 工具调用，设备 SHALL 将调用转发给目录中登记该工具的本地 Server，并返回 MCP 调用结果或结构化错误。

#### Scenario: A discovered tool is invoked
- **WHEN** 云端调用当前设备目录中可用的工具并提供符合其 schema 的参数
- **THEN** Agent 将请求转发到对应本地 MCP Server
- **AND** 调用结果返回给云端且不要求设备开放公网入站端口

#### Scenario: A tool is unknown or no longer available
- **WHEN** 云端调用不在当前目录中的工具，或来源 Server 已不可用
- **THEN** Agent 在本地拒绝调用或返回该 Server 不可用的错误
- **AND** 不将请求转发给其他 Server 中同名的工具

### Requirement: Tool calls are authorized at server and tool scope
设备 SHALL 在每次调用前验证云端授权上下文、Server 启用状态、工具暴露策略及输入 schema。云端授权不得扩大设备本地配置允许的工具或资源范围。

#### Scenario: A call is outside the local exposure policy
- **WHEN** 云端请求调用被设备配置禁用或未允许暴露的工具
- **THEN** Agent 在启动该工具调用前拒绝请求
- **AND** 本地 MCP Server 不收到该调用

#### Scenario: The input does not match the discovered schema
- **WHEN** MCP 工具调用参数不符合设备当前工具 schema
- **THEN** Agent 在转发前拒绝调用
- **AND** 拒绝结果不包含本机路径或凭据

### Requirement: Local MCP configuration and secrets stay on the device
设备 SHALL 保留 MCP Server 启动命令、参数、工作目录和凭据在本地配置中，并且不得把这些本机配置值放入云端工具目录、调用参数回显或普通审计日志。

#### Scenario: Cloud discovers local tools
- **WHEN** 云端发现一个本地配置的 MCP Server
- **THEN** 响应只包含允许暴露的工具元数据和 schema
- **AND** 响应不包含启动命令、凭据、环境变量值或本机绝对路径

### Requirement: MCP tool execution has bounded lifecycle and auditable outcomes
设备 SHALL 对每次工具调用施加授权的输入、输出和超时上限，并将开始、完成、失败、取消或断连结果关联到调用标识进行审计。

#### Scenario: A tool exceeds its execution limit
- **WHEN** MCP 工具调用超过有效超时或输出上限
- **THEN** Agent 按该工具的取消语义终止等待或取消调用
- **AND** 云端收到有界的超时或输出限制错误
- **AND** 审计记录包含设备、来源 Server、工具名、调用标识和终态

#### Scenario: The device disconnects during a call
- **WHEN** 设备连接在 MCP 工具调用完成前断开
- **THEN** 云端将该调用标记为失败
- **AND** 不自动把该调用重放到另一设备或另一 MCP Server
