# Spec Delta

## MODIFIED Requirements

### Requirement: Writes are confined to the ticket directory
沙箱 SHALL 在操作系统层强制执行写入权限，仅允许写入当前授权的项目或 ticket 目录，并遵守显式拒绝路径。策略审批本身 SHALL NOT 授予主机强制可写路径之外的访问权。

#### Scenario: A command writes inside its ticket
- **WHEN** 命令在其 ticket 目录（且该目录位于授权工作区内）创建文件
- **THEN** 写入成功
- **AND** 同一 ticket 的后续命令可见该文件。

#### Scenario: A command writes outside its ticket
- **WHEN** 命令写入主机强制可写路径之外的位置
- **THEN** 写入因权限错误而失败
- **AND** 目标文件保持不变
- **AND** 审计日志记录此次尝试。

#### Scenario: A command writes to a denied path inside its ticket
- **WHEN** 命令写入 `denyWrite` 指定的路径，即使该路径位于 ticket 目录内
- **THEN** 写入失败。

#### Scenario: 审批请求涉及主机强制可写路径之外的位置
- **WHEN** 用户或审核器批准写入沙箱强制可写路径之外的位置
- **THEN** 沙箱仍拒绝该写入。

### Requirement: Reads are denied for named sensitive paths
沙箱 SHALL 在操作系统层强制拒绝读取配置指定的敏感路径，即使其父目录通常可读也不例外。

#### Scenario: A command reads an SSH key
- **WHEN** 命令读取 `denyRead` 路径中的文件，例如操作方的 SSH 目录
- **THEN** 读取因权限错误而失败。

#### Scenario: A command reads ordinary project files
- **WHEN** 命令读取授权项目或 ticket 目录中的文件
- **THEN** 读取成功。

#### Scenario: 只读挂载配置指向受保护主机目录
- **WHEN** `readOnlyPaths` 指向 `/`、主机 home、运行时、临时、设备、进程或系统目录
- **THEN** 沙箱预检失败
- **AND** 不启动命令或重新暴露该目录。

### Requirement: Network is denied by default
除非有效策略和主机配置都允许目标地址，否则沙箱 SHALL 阻止出站网络访问。

#### Scenario: A command reaches an unlisted host
- **WHEN** 网络模式为 `allowlist`，而命令连接 `allowedDomains` 之外的主机
- **THEN** 连接失败
- **AND** 该失败报告为沙箱拒绝，而不是命令失败。

#### Scenario: A command reaches an allowed host
- **WHEN** 网络访问已获授权，且命令连接 `allowedDomains` 中的主机
- **THEN** 连接通过已配置代理或强制网络路径成功。

#### Scenario: A reviewer approves a host outside the configured network limit
- **WHEN** 审核器批准连接主机配置不允许的目标地址
- **THEN** 网络连接仍被阻止。

### Requirement: Denials are distinguished from failures
沙箱 SHALL 将被拒绝的操作报告为拒绝，而不是笼统的命令失败。

#### Scenario: A sandbox denial reaches the agent
- **WHEN** 命令因沙箱拒绝某项操作而失败
- **THEN** 结果携带沙箱拒绝标记并指出强制模式
- **AND** 智能体可以区分策略拒绝和命令缺陷。

#### Scenario: Sandbox setup cannot enforce the requested limits
- **WHEN** 执行主机无法建立或验证所需的沙箱限制
- **THEN** 不启动命令
- **AND** 结果报告沙箱初始化失败。

### Requirement: The sandbox does not leak the parent environment
沙箱 SHALL 为每条命令创建明确且经过清理的环境。除非通过单独授权的凭据接口提供受限替代凭据，否则不得传入 daemon 凭据或 harness 内部变量。

#### Scenario: A command inspects its environment
- **WHEN** 命令打印其环境变量
- **THEN** 不包含 daemon 环境中的凭据类变量
- **AND** 不包含 harness 内部变量。

## ADDED Requirements

### Requirement: 每个命令入口都使用沙箱
沙箱 SHALL 在用户命令和配置的准备命令启动前，对两者实施相同的主机强制限制。

#### Scenario: 工作区准备失败
- **WHEN** 用户命令启动前工作区准备失败
- **THEN** provider 返回非零退出码的 Shell 结果，并说明准备失败
- **AND** 不将此失败报告为 daemon 断连，也不启动用户命令
- **AND** 准备诊断仅保留在执行主机日志，并脱敏常见内联凭据。

#### Scenario: 准备命令运行
- **WHEN** 为 ticket 启动配置的 `--prepare` 命令
- **THEN** 其读取、写入、网络访问和环境均受有效授权及沙箱限制
- **AND** 其决策和结果计入执行审计。

#### Scenario: 准备命令需要未授权能力
- **WHEN** `--prepare` 需要未授权或主机未强制开放的路径、网络目标或凭据
- **THEN** 命令在启动前等待适用审批或被拒绝。

### Requirement: 执行前验证沙箱配置
执行主机 SHALL 在接受命令前验证配置的工作区路径和限制可以被强制执行。

#### Scenario: 所需限制不受支持
- **WHEN** 主机无法强制执行某项已配置的路径或网络限制
- **THEN** 在执行前拒绝命令
- **AND** 报告无法强制执行的限制。

#### Scenario: 工作根指向系统或用户根目录
- **WHEN** `--work-root` 指向 `/`、`/home` 或 `/root`
- **THEN** 沙箱预检失败
- **AND** 不启动命令。

#### Scenario: 符号链接指向授权工作区之外
- **WHEN** 命令通过符号链接访问解析后位于主机强制工作区之外的路径
- **THEN** 沙箱拒绝该访问。
