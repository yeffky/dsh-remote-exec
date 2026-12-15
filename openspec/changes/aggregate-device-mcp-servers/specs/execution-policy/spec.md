# Spec Delta

## ADDED Requirements

### Requirement: MCP tool calls require exact device and tool authorization
云端 SHALL 使用匹配设备、MCP Server 和工具标识的有效授权决定动态 MCP 工具调用是否允许、需要审批或被拒绝；缺少匹配授权时 SHALL 要求用户审批。

#### Scenario: A matching grant allows a tool call
- **WHEN** 有效授权匹配目标设备、MCP Server、工具和任务或项目范围，且策略允许执行
- **THEN** 云端可将该 MCP 调用发送到指定设备
- **AND** 设备仍须通过本地 Server 启用状态和工具暴露策略检查

#### Scenario: No grant matches the requested tool
- **WHEN** 没有有效授权匹配目标设备、MCP Server、工具和调用范围
- **THEN** 云端在发送调用前请求用户审批
- **AND** 拒绝或审批过期时不向设备发送 MCP 调用

#### Scenario: A grant targets another device or tool
- **WHEN** 授权匹配同名工具但目标设备或来源 MCP Server 不同
- **THEN** 云端拒绝将该授权用于当前调用
- **AND** 不将调用路由到其他设备或 Server 作为替代

### Requirement: MCP tool calls are audited with their resolved policy
云端和设备 SHALL 为每次远程 MCP 工具调用记录足以追查授权决定和结果的审计信息，并且不得记录 MCP 凭据或敏感参数值。

#### Scenario: An MCP call completes
- **WHEN** 远程 MCP 调用进入成功、失败、取消、拒绝或断连终态
- **THEN** 审计信息包含调用标识、设备、Server、工具、授权范围、策略结果和终态
- **AND** 不包含 Server 凭据或未经脱敏的敏感参数
