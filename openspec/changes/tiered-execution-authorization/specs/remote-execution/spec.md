# Spec Delta

## ADDED Requirements

### Requirement: 工作区 origin 不包含认证凭据
daemon SHALL 在执行命令前验证 Superagent checkout 的 GitHub origin，并拒绝将认证信息嵌入 URL 的 HTTPS origin，避免凭据持久化在命令可读的 Git 配置中。

#### Scenario: HTTPS origin 包含 userinfo
- **WHEN** checkout 的 origin 是包含用户名或令牌的 GitHub HTTPS URL
- **THEN** daemon 在启动用户命令前拒绝该工作区
- **AND** 不将完整 origin 或其中的凭据写入 Shell 错误结果。

#### Scenario: HTTPS origin 不包含 userinfo
- **WHEN** checkout 的 origin 是不含认证信息的 GitHub HTTPS URL
- **THEN** daemon 继续比较仓库身份并按正常规则执行。

### Requirement: 执行设备具有经过认证的稳定身份
每个执行 daemon SHALL 使用跨重启保持稳定、且与该设备认证凭据绑定的设备 ID 标识自身。Hub SHALL 验证设备 ID 与凭据的绑定，并拒绝身份缺失、无效或冲突的连接。

#### Scenario: 已注册设备重新连接
- **WHEN** 使用对应认证凭据的 daemon 以已配置设备 ID 重新连接
- **THEN** Hub 将连接关联到同一设备身份
- **AND** 与该设备 ID 关联的授权规则保持适用。

#### Scenario: 设备 ID 与认证凭据不匹配
- **WHEN** daemon 提供的设备 ID 未绑定到其连接凭据
- **THEN** Hub 拒绝该连接
- **AND** 不将其他设备的授权规则应用于该连接。

#### Scenario: 两条连接使用同一设备身份
- **WHEN** 已有连接仍在线时，另一连接尝试使用相同设备 ID
- **THEN** Hub 拒绝重复连接或按明确策略替换旧连接
- **AND** 不把该身份同时报告为两台设备。

### Requirement: Client 可读取当前在线执行设备清单
远程执行服务 SHALL 向授权 client 提供在线执行设备的当前快照，包括稳定设备 ID、显示名称、连接状态、平台和已验证的沙箱能力摘要。清单 SHALL NOT 包含连接凭据或绝对主机路径。

#### Scenario: 在线设备出现在清单中
- **WHEN** client 请求设备清单且一个或多个 daemon 已连接
- **THEN** 响应为每个在线设备提供稳定 ID、名称、连接状态、平台和沙箱能力摘要
- **AND** 不返回凭据或主机绝对路径。

#### Scenario: daemon 断开连接
- **WHEN** daemon 断开连接
- **THEN** 后续清单请求不再将其作为在线设备返回
- **AND** 该设备的稳定身份不与其他设备合并。

#### Scenario: client 请求设备清单但无设备在线
- **WHEN** 没有 daemon 连接
- **THEN** 清单响应成功并返回空在线设备列表
- **AND** 不将空列表解释为读取失败。
