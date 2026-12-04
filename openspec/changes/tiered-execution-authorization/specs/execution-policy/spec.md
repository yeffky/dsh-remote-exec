# Spec Delta

## MODIFIED Requirements

### Requirement: Scoped grants govern execution
插件 SHALL 使用匹配已认证设备、仓库和请求能力的有效授权规则决定静默执行、审核或拒绝。没有匹配授权时 SHALL 请求用户批准；多条授权匹配时 SHALL 采用最严格的决策方式。授权结果 SHALL NOT 超出执行主机强制执行的能力范围。

#### Scenario: A matching grant authorizes routine work
- **WHEN** 有效授权匹配设备、仓库和全部请求能力，且模式为 `always`
- **THEN** 命令可以免于逐条审批而执行
- **AND** 执行主机的强制限制仍然生效。

#### Scenario: No grant matches
- **WHEN** 没有有效授权匹配当前请求
- **THEN** 请求用户批准后才能执行。

#### Scenario: Overlapping grants use the strictest mode
- **WHEN** 多条有效授权匹配同一设备、项目和请求能力
- **THEN** 决策使用这些授权中最严格的模式
- **AND** 规则存储顺序不会改变决策结果。

### Requirement: Approval gates precede execution
插件 SHALL 在执行前将每条命令解析为四种结果之一：依据有效授权执行、委派给明确授权的审核器、请求用户批准或拒绝。审核器 SHALL 仅处理明确委派范围内的请求，且 SHALL NOT 扩大策略或主机强制能力范围。

#### Scenario: A command needs approval
- **WHEN** 有效策略要求审批且命令即将执行
- **THEN** 命令等待审批，审批信息须说明命令、目录、请求访问的目标和请求的能力
- **AND** 仅在获批后执行命令
- **AND** 用户拒绝时不执行命令。

#### Scenario: 等待审批期间策略 revision 改变
- **WHEN** 用户正在审批命令时，授权文档 revision 已更新
- **THEN** 原审批结果不用于启动命令
- **AND** 请求提示按当前策略重新评估。

#### Scenario: Routine work fits an active grant
- **WHEN** 命令属于项目有效授权和主机强制能力的范围
- **THEN** 命令无需审批提示即可执行
- **AND** 记录其决策结果供后续审查。

#### Scenario: A reviewer receives an in-scope request
- **WHEN** 请求属于审核器明确委派的范围，且符合主机强制能力
- **THEN** 审核器可以批准或拒绝该请求
- **AND** 批准仅适用于所述请求和授权期限。

#### Scenario: A request exceeds reviewer delegation
- **WHEN** 请求超出审核器委派范围或主机强制能力
- **THEN** 审核器不能批准该请求
- **AND** 按策略转交用户审批或拒绝。

#### Scenario: Approval is never granted
- **WHEN** 审批请求被拒绝或过期
- **THEN** 不执行命令
- **AND** 结果说明拒绝或过期状态。

#### Scenario: An active grant is revoked or expires
- **WHEN** 命令评估时其授权已被撤销或过期
- **THEN** 该授权不再允许执行命令
- **AND** 按剩余策略层重新评估命令。

### Requirement: Shell RPC 携带最小授权上下文
插件 SHALL 在每条执行 RPC 中携带授权文档 revision、一次性决策、策略模式、授权或审批来源及请求能力。工作区身份 SHALL 使用项目和 ticket 标识；RPC SHALL NOT 包含云端绝对路径、原始凭据或审核器推理过程。daemon SHALL 在启动进程前拒绝缺失或无效的授权上下文及其本地不支持的能力。

#### Scenario: 执行请求携带有效授权
- **WHEN** 云端已通过授权或一次性审批
- **THEN** RPC 带有协议版本化的授权决定和能力集合
- **AND** daemon 将决定来源与命令结果记录在同一执行标识下。

#### Scenario: 执行请求缺少授权上下文或请求本机不支持的能力
- **WHEN** daemon 收到无效授权字段、缺少 Shell 必需能力、设备能力或未配置的网络能力
- **THEN** daemon 在启动命令前拒绝请求
- **AND** 返回结构化能力拒绝。

### Requirement: Every execution is audited
插件 SHALL 记录每项执行决策和已执行命令，使操作方能重建授权依据与执行结果，同时不保存凭据。

#### Scenario: An operator reads the audit log
- **WHEN** 操作方在命令执行后读取审计日志
- **THEN** 日志包含同一 execution ID 下的 ticket、命令、目录、解析后的策略、授权或审批来源、审批结果、退出状态、超时/取消状态和耗时。
- **AND** 配置的 JSONL 归档按 UTC 日期分片并应用保留周期。

#### Scenario: Audit content avoids secrets
- **WHEN** 命令文本或输出中可能包含凭据
- **THEN** 命令和审批/拒绝引用中的常见凭据格式会在写入审计记录前脱敏。

#### Scenario: A command is refused before execution
- **WHEN** 策略、授权、审核器或主机强制机制拒绝命令
- **THEN** 审计记录决策及原因
- **AND** 不执行命令。

#### Scenario: An operator configures audit retention
- **WHEN** Host 配置本机审计目录和保留周期
- **THEN** Host 按日写入 JSONL 并限制文件权限
- **AND** 启动时删除过期记录
- **AND** 决策记录无法写入时不发送命令。

## ADDED Requirements

### Requirement: 授权具有明确的范围和有效期
授权 SHALL 指定项目或工作目录、允许的能力类别，以及过期或撤销条件。插件 SHALL NOT 将授权解释为其明示范围之外的许可。

#### Scenario: 命令访问其他项目
- **WHEN** 命令访问授权项目范围外的路径
- **THEN** 此访问需要单独审批或被拒绝
- **AND** 原授权仍限定在原项目范围内。

#### Scenario: 操作方撤销授权
- **WHEN** 操作方撤销一项授权
- **THEN** 后续命令决策不再依据该授权。

#### Scenario: 设备离线时授权仍保留
- **WHEN** 设备从在线清单中断开
- **THEN** 与其稳定设备 ID 绑定的授权仍保存在策略存储中
- **AND** 设备重新连接后仅该身份可使用这些授权。

### Requirement: client 设置页保存的授权规则受策略约束
插件 SHALL 将 client 设置页保存的规则直接用于授权决策，并保留执行主机的强制限制。

#### Scenario: 操作方保存授权规则
- **WHEN** 操作方在 client 设置页明确保存一项有效规则
- **THEN** 后续命令决策使用已保存的规则
- **AND** 规则包含设备 ID、项目范围、能力、决策方式及有效期。

#### Scenario: 页面保存的规则超出 daemon 上限
- **WHEN** 页面规则授权了 daemon 未开放的能力
- **THEN** daemon 仍拒绝该请求
- **AND** 审计记录说明拒绝原因。
### Requirement: 物理设备操作需要明确的本地授权
远程授权或审核器决定 SHALL NOT 批准需要设备现场操作或确认的物理设备动作。

#### Scenario: 远程命令请求设备现场操作
- **WHEN** 执行请求需要远程执行器无法提供的本地现场确认
- **THEN** 请求等待可信本地交互确认或被拒绝
- **AND** 仅有远程授权或审核器批准不足以放行。
