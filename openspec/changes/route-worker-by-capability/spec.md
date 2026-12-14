## Problem Statement

剪映任务会通过 Bash 探测设备和素材。即使 `windows-main` 已连接，Windows typed Agent 无法响应 Shell RPC。任务因此错误地要求设备重新上线，也无法知道剪映适配器当前能操作哪些素材。

## Solution

Worker 从 Hub 读取执行设备和能力，以当前 Ticket 的路由约束选择执行方式。剪映任务优先使用目标设备声明的剪映操作。需要 Shell 的工作只有在已选中在线、完成握手且沙箱就绪的 Shell 设备时，才可发送远程 Shell RPC。本机探测通过当前 Superagent 主机的固定运行时信息和现有工作区读取工具完成。

## User Stories

1. As a 剪辑任务发起人, I want Worker 发现已就绪的 `windows-main`, so that Windows Agent 在线时我不必反复重连。
2. As a 剪辑任务发起人, I want 独立于 Shell 查询本机剪映素材, so that WSL 离线时仍可继续剪辑。
3. As a 剪辑任务发起人, I want 选择当前配置素材根内的文件, so that Worker 能使用真实素材路径创建草稿。
4. As a 剪辑任务发起人, I want 审批请求说明设备与操作, so that 我可以决定是否允许读取素材或创建草稿。
5. As a 剪辑任务发起人, I want 知道产物是草稿还是视频, so that 我可以完成正确的验收。
6. As a 编码任务发起人, I want 可用时继续使用已绑定的 Shell 设备, so that 命令仍在预期 Ticket 工作区运行。
7. As a 编码任务发起人, I want 多台合格 Shell 设备时保留显式选择, so that 命令不会被发送到碰巧在线的机器。
8. As a Worker, I want 从 Hub 获取能力清单和操作描述, so that 我能区分设备离线、能力缺失、快照过期与审批失败。
9. As a Worker, I want 获取宿主平台和 Ticket 工作区读取结果, so that 常规探测无需发起远程命令。
10. As an 操作员, I want 保留现有设备认证、沙箱和授权校验, so that 新路由遵守原来的权限边界。
11. As an 操作员, I want 设备断开后旧能力快照停止派发, so that 任务能据实说明阻塞原因。
12. As an 操作员, I want 素材列表只返回受控根下的相对路径与大小, so that 其他目录和绝对路径继续留在本机。

## Implementation Decisions

- Hub 的 Shell 目标选择复用现有 `peer` 规则。能力发现独立于 Shell，通过 Worker 工具返回设备状态、当前绑定及受支持的能力。
- Worker 工具支持发现、读取指定能力操作说明及调用。调用身份与 Ticket 由受信任的 Session 提供，操作版本、快照和限制由 Hub 查询。沿用现有的授权修订、一次审批和审计链路。
- 旧版授权文件缺少 typed 授权字段时采用 profile 配置。若文件明确保存了空列表，则继续按空列表处理。
- 目标设备已支持任务所需能力时，Worker 应先使用对应能力。缺少合格的 Shell 设备时，远程 Shell 服务拒绝命令，Worker 使用已匹配的 typed 操作或报告确切缺失。进程平台、架构可直接读取，工作区探测使用已有文件工具。
- 剪映增加分页素材列表操作，限制目录、文件扩展名、单页输出和扫描量，跳过隐藏条目与链接，返回相对路径和大小。素材列表与草稿操作仍由 Hub 授权。
- Superagent 使用已有的 Ticket Worker 工具注册点接入，接入补丁存放在远程执行插件仓库。

## Testing Decisions

- 验收从 Worker 工具和现有 Hub/Agent 协议接缝观察结果。关注实际调用的设备和操作、授权结果及产物状态。
- 参考现有设备路由和 Windows Agent 集成用例，验收仅 typed 在线、单台 Shell 就绪、显式 Shell 目标离线、多台 Shell 未指定、快照变化及审批拒绝。
- 在剪映适配器接缝验收素材分页、相对目录、隐藏条目、链接与越界路径。用装有剪映的 Windows 手动验收素材读取和新草稿预览。

## Out of Scope

- Windows 通用 PowerShell、任意 MCP 命令、自动将远程命令降级到云端本地 Shell，以及自动导出最终视频。
- 云端部署、桌面客户端安装或启动。

## Further Notes

已安装的旧 Windows Agent 可以继续执行原有草稿操作。素材列表要求运行包含新操作的 Windows Agent。Hub 或 Windows 端需人工确认时，沿用现有审批设置。
