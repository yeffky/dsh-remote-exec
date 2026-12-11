# Proposal

## Why

目前 `ctx.shell` 在多台设备在线时会由 Hub 取第一台合格连接，无法保证命令落在 Router 根据请求意图选择的设备上。随着 WSL、Windows 等执行环境并存，需要让 Router 先识别任务所需环境并选择设备，再由 shell 路由层精确执行，避免误用另一台机器上的仓库、工具链或凭据。

## What Changes

- 多台合格 shell 设备同时在线时，让 Superagent Router 在接受请求并创建 Ticket 时，根据请求意图和已注册设备的可用信息选择目标；Ticket 的 Worker 后续将目标 `deviceId` 作为 DSH 路由元数据传入 shell 执行请求。仅有一台合格设备时保留现有单设备行为。
- 让 Hub 按指定 `deviceId` 选择在线、协议就绪、shell-capable 且沙箱合格的设备；不再以连接顺序代替目标选择。
- 将所选设备身份贯穿授权判定、RPC 路由与审计记录；指定设备不可用时明确失败，不静默切换到其他设备。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `remote-execution`：shell 执行支持 Router 选定的目标设备，多设备选择不依赖连接顺序。
- `execution-policy`：授权与审计必须绑定 Router 选定且实际承载该次执行的同一设备。

## Impact

- 影响 `RemoteShellExecutor`、`RemoteHub`、shell 执行请求类型、设备清单/路由接口及其测试。
- 依赖 Superagent Router 在独立项目中依据任务意图选择 `deviceId` 并传给 shell 执行入口；本变更定义该调用契约，Router 端集成需在对应项目落地。
- 不改变 typed environment operation 的现有精确设备路由；不实现远程文件系统或设备能力自动安装。
