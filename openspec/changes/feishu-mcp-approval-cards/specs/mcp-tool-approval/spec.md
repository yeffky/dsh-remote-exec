# Spec Delta

## Purpose

为未获授权的动态 MCP 调用和 typed device capability operation 提供可见、可验证且仅作用于单次调用的人工审批闭环。审批结果必须绑定原始调用，不能扩大设备本地策略或形成隐式长期授权。

## ADDED Requirements

### Requirement: 未授权 MCP 调用创建可见审批请求
当动态 MCP 工具或 typed device capability operation 策略要求人工审批时，系统 SHALL 创建带有唯一 ID、有限有效期和调用上下文的待审批请求，并将请求投递到飞书交互卡片与已认证的审批记录页。

#### Scenario: 工具调用需要人工审批
- **WHEN** Worker 调用精确设备上的 MCP 工具或 typed environment operation 且没有匹配的自动授权
- **THEN** 系统创建待审批请求，并通过飞书发送审批卡片
- **AND** 请求记录设备、MCP Server 或 capability provider、工具或 operation、任务、目录/snapshot 版本、schema/operation 指纹、授权 revision 和参数摘要
- **AND** 工具调用在用户作出决定前不得发送到设备

#### Scenario: 缺少可绑定的会话或审批身份
- **WHEN** 系统无法将调用绑定到有效任务、Worker 会话或有权审批的用户范围
- **THEN** 系统以 `approval_unavailable` 失败关闭
- **AND** 不得把请求描述成已批准

### Requirement: 飞书审批卡片明确展示单次授权范围
飞书卡片 SHALL 展示用户作出决定所需的最小调用信息。动态 MCP 请求显示 Server 与工具，typed environment 请求显示 provider、capability 与 operation。卡片提供互斥的“允许本次调用”和“拒绝”动作。

#### Scenario: 用户查看待审批卡片
- **WHEN** 飞书投递待审批请求
- **THEN** 卡片展示设备名称、MCP Server、工具名、任务标识、请求摘要和过期时间
- **AND** 卡片说明批准只作用于当前一次调用
- **AND** 卡片不提供永久允许或扩大范围的操作

#### Scenario: 用户批准一次调用
- **WHEN** 有权用户点击“允许本次调用”且请求仍有效
- **THEN** 系统将该请求记录为一次性批准
- **AND** 仅原始调用可继续执行
- **AND** 飞书卡片更新为已批准并禁用后续动作

#### Scenario: 用户拒绝调用
- **WHEN** 有权用户点击“拒绝”
- **THEN** 系统记录拒绝并使卡片进入终态
- **AND** 原始调用不得发送到设备

### Requirement: 审批动作必须验证身份并防止重放
系统 SHALL 验证由 Feishu WebSocket 长连接收到的卡片动作事件、bot/app 身份、事件时间和操作者权限，并以事件 ID 与审批请求 ID 实现幂等处理。

#### Scenario: 未授权操作者提交决定
- **WHEN** 回调操作者不属于配置的审批者范围
- **THEN** 系统拒绝该动作并保持请求待处理或按策略过期
- **AND** 不发送 MCP 调用

#### Scenario: 非可信事件或动作被重放
- **WHEN** 事件来源或 bot/app 身份无效，或者请求已终结或动作重复提交
- **THEN** 系统拒绝重复改变审批状态
- **AND** 已有决定保持不变

### Requirement: 审批只授权原始 MCP 调用
批准结果 SHALL 绑定设备、MCP Server 与工具或 environment provider、capability 与 operation、任务、目录/snapshot 版本、schema/operation 指纹、参数摘要和授权 revision。任一绑定字段变化时，批准不得继续有效。

#### Scenario: 待审批期间调用上下文变化
- **WHEN** 请求过期、授权 revision 改变、目录版本变化或 schema 指纹不再匹配
- **THEN** 系统将请求标记为失效
- **AND** 原始调用不得发送到设备
- **AND** Worker 收到需要重新发现或重新审批的可诊断错误

#### Scenario: 同一任务发起另一工具调用
- **WHEN** 一个请求已获批准而任务随后调用另一个工具或再次调用同一工具
- **THEN** 原批准不得授权后续调用
- **AND** 后续调用按当前策略重新决策

### Requirement: 审批失败时系统失败关闭
卡片投递失败、WebSocket 事件消费不可用、用户未决定或请求过期时，系统 SHALL 拒绝该次调用，并向 Worker 和审批记录页报告明确状态。

#### Scenario: 卡片未能投递
- **WHEN** 飞书发送失败或无法取得可用消息标识
- **THEN** 请求进入 `delivery_failed` 终态
- **AND** Worker 收到审批不可用错误
- **AND** 工具不得执行

#### Scenario: 用户未在有效期内决定
- **WHEN** 请求超过其有效期仍无决定
- **THEN** 系统记录 `expired` 并拒绝该次调用
- **AND** 迟到的卡片动作不得重新开放请求

### Requirement: 审批视图不得泄露秘密或扩大访问面
卡片、审批页、事件消费和审计 SHALL NOT 暴露 DSH 令牌、MCP 凭据、设备绝对路径或未经脱敏的工具参数。Feishu WebSocket 消费器 SHALL 仅处理已允许审批者对单个请求的决定，不得公开 DSH API。

#### Scenario: 请求包含秘密或本机路径
- **WHEN** 系统生成卡片或审批记录
- **THEN** 系统只展示经脱敏的参数摘要
- **AND** 不展示凭据、环境变量、绝对路径或原始敏感输出

#### Scenario: 外部访问 DSH
- **WHEN** 系统启用飞书审批卡片
- **THEN** 审批动作通过现有 bot WebSocket 长连接消费
- **AND** 不新增公网 HTTPS 回调，DSH 管理 API 与 DSH token 不向公网开放

### Requirement: 所有审批状态变化均可审计
系统 SHALL 为每个审批请求记录创建、投递、批准、拒绝、过期、失效和执行终态，并记录操作者、设备、Server、工具、任务及授权 revision。

#### Scenario: 管理员查看审批记录
- **WHEN** 请求进入终态
- **THEN** 已认证的审批记录页显示完整状态时间线和操作者
- **AND** 审计信息不包含 DSH token、MCP 凭据或未经脱敏的参数值
