# Environment capabilities

## Purpose

让执行设备以版本化、可验证且不含秘密的能力快照参与任务分派；Router 读取摘要，Worker 按需读取 manifest 并调用受授权的 typed operation。

## Requirements

### Requirement: Execution environments report a bounded capability summary

每个已认证 daemon SHALL 在 `ready` 中报告 `schemaVersion`、`snapshotId`、`digest`、环境健康状态、更新时间、过期时间和 capability summaries。每个 summary SHALL 包含 provider ID、capability ID/version、状态、operation ID 列表、输入输出类别和更新时间。规范化后的 UTF-8 JSON SHALL 不超过 16 KiB，单个摘要最多 64 项。内容不得包含凭据、环境变量值、主机绝对路径、窗口标题或原始 MCP 参数。

#### Scenario: A verified daemon connects

- **WHEN** 已认证 daemon 以协议版本 5 发送结构有效且 digest 匹配的 `ready`
- **THEN** Hub 保存 `(deviceId, snapshotId)` 不可变摘要快照和接收时间
- **AND** Router 可读取摘要以筛选执行设备
- **AND** 设备凭据和主机敏感信息不进入摘要投影

#### Scenario: A summary is invalid or oversized

- **WHEN** Hub 收到未知 schema version、无效 digest、重复 capability ID、超限摘要或敏感字段
- **THEN** Hub 拒绝该 ready 摘要并关闭连接
- **AND** 该连接不成为可用 capability provider

### Requirement: Capability snapshots are immutable and versioned

每个已接受摘要 SHALL 形成不可变 snapshot。daemon 能力或健康声明变化时 SHALL 发布新 snapshot ID；Hub SHALL 为已连接 peer 保留有界历史并单调递增本地 revision。运行中的 invocation SHALL 固定 `snapshotId`、capability/operation version 和授权 revision，不得因后续 snapshot 扩大权限。历史 snapshot 过期或被淘汰后不得用于新调用。

#### Scenario: A provider changes its declaration

- **WHEN** provider 版本或 operation 声明变化
- **THEN** daemon 发布新 snapshot ID 与 digest，Hub 保留新旧版本的不同 revision
- **AND** 后续调用必须引用新 snapshot 并重新检查授权

#### Scenario: A device disconnects

- **WHEN** daemon 断开
- **THEN** Hub 将连接状态标记为 offline 并让进行中的调用失败关闭
- **AND** 不把历史 snapshot 当作在线或 ready provider 用于新任务

### Requirement: Detailed manifests are recalled for one capability

manifest SHALL 由声明该 capability 的 daemon 提供，并与 snapshot ID、provider ID、capability ID/version 绑定。Worker SHALL 通过 Hub 请求单个 manifest；Hub SHALL 校验当前连接、snapshot 有效期、身份和摘要/manifest 版本一致性，可按 snapshot ID 缓存已验证 manifest。Router 默认只收到摘要，不收到 MCP schema、PATH、探测日志或其他无关 manifest。

#### Scenario: A worker requests one capability

- **WHEN** Worker 请求当前 snapshot 下一个已声明的 capability manifest
- **THEN** Hub 返回该 capability 的 operation schema、输入输出、幂等性、可取消性、副作用、审批类型和资源限制
- **AND** 响应不包含同设备的其他 capability 或秘密

#### Scenario: A worker requests stale or undeclared capability

- **WHEN** snapshot 已过期/淘汰，设备已离线，或 capability 未在该 snapshot 声明
- **THEN** Hub 返回可识别的 stale-snapshot、offline 或 capability-not-found 错误
- **AND** 不从最新 snapshot 静默替换 Worker 请求的 snapshot

### Requirement: Providers expose typed operations

manifest 中每个 operation SHALL 声明 ID/version、JSON/reference 输入输出类别、幂等性、可取消性、副作用、审批类别和资源上限。typed invocation SHALL 包含 invocation/task/step ID、可选 project ID、provider ID、capability ID/version、operation ID/version、snapshot ID、幂等键、授权上下文、有效期、资源上限和结构化 JSON/reference 输入。调用 SHALL 不提供任意 Shell、PowerShell、脚本、原始 MCP method 或主机绝对路径字段。

#### Scenario: A worker invokes a registered operation

- **WHEN** Hub 收到与当前 manifest、snapshot 和授权匹配的 invocation
- **THEN** Hub 将其发送到该 snapshot 所属的已认证 daemon
- **AND** daemon 再校验本地注册、资源限制和硬安全上限后才执行
- **AND** 结果以结构化 JSON 或 artifact reference 回传，并关联 invocation ID

#### Scenario: An unknown or mismatched operation is requested

- **WHEN** capability、版本、operation、provider 或 snapshot 不匹配
- **THEN** Hub 或 daemon 在执行前拒绝
- **AND** 不启动 Shell、MCP 或桌面动作

### Requirement: Capability discovery is separate from authorization

能力上报 SHALL 不授予调用权限。Hub SHALL 在联系 daemon 前，依据 device、provider、capability、项目/任务范围、有效期和授权 revision 完成策略判断并记录 decision。daemon SHALL 在执行前重新校验 grant context 和本地硬限制；用户批准不得扩大沙箱、网络、凭据、文件或设备上限。

#### Scenario: A declared capability has no matching grant

- **WHEN** Worker 请求的 operation 已声明但无匹配授权
- **THEN** Hub 进入配置的审批路径或拒绝
- **AND** 授权决策完成前不联系 daemon

### Requirement: Generic tasks do not require a GitHub repository

通用 invocation SHALL 使用 `taskId` 和可选 `projectId`；repository 可以不存在。GitHub Ticket Shell 继续使用 repository、ticket、workspace 和 origin 校验。通用任务身份不得从目录名或伪造 repository 推断。

#### Scenario: A Feishu task has no repository

- **WHEN** Worker 为飞书任务提供 task ID、目标能力和可选 project ID
- **THEN** Hub 可按授权与设备能力选择 provider
- **AND** GitHub workspace 路径隔离不被绕过或重解释

### Requirement: Capability health and device connectivity are distinct

连接状态 SHALL 由 Hub 表示为 online/offline；provider 健康 SHALL 使用 ready、degraded、blocked、unavailable、expired 或 unknown。健康探测 SHALL 无副作用，不得把健康声明当作授权。新任务只能选择在线且 capability 为 ready 的 provider；其他状态需要明确的恢复/审批路径。

#### Scenario: A Windows desktop session is locked

- **WHEN** Windows daemon 在线但桌面 bridge 被锁定
- **THEN** `desktop.interactive` 状态为 blocked 或 unavailable
- **AND** Router 不选择它执行依赖 GUI 的新步骤

### Requirement: Existing Shell behavior remains stable

能力协议 SHALL 不改变现有 `shellExec`、`workspaceExec`、输出、超时、取消、路径隔离、Ticket workspace 和断连失败语义。协议版本不匹配时默认拒绝连接；仅 Hub 显式配置 `shell-only` compatibility mode 时，旧 daemon 可以执行现有 Shell RPC，但不能声明或调用 typed capability。

#### Scenario: A version 4 daemon connects

- **WHEN** Hub 使用默认 `reject` 模式接收协议版本 4 daemon
- **THEN** Hub 拒绝连接
- **WHEN** Hub 显式启用 `shell-only` compatibility mode
- **THEN** daemon 只能使用旧 Shell 行为，不能成为 capability provider
