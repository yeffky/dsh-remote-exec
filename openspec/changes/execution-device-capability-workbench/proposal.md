# Proposal

## Why

操作员目前只能在「执行设备」页确认连接与 Shell 资格，无法判断一台在线设备实际上声明了哪些 typed capability、哪些操作可用以及操作会产生什么影响。把能力与操作详情放到同一页的工作台中，可让设备状态和执行边界可见，减少路由配置与排错时的猜测。

## What Changes

- 扩展现有执行设备只读 API，在安全设备状态中提供当前有效的 capability 摘要，并提供按指定设备与 snapshot 读取单个 capability manifest 的接口。
- 将执行设备页改为设备清单与能力摘要两栏；设备卡片展示连接状态、握手状态和最近心跳，能力 manifest 通过独立弹窗查看。
- 能力详情弹窗只展示能力与操作契约，不混入设备连接状态；按需展开操作输入输出、副作用、确认方式、幂等/取消能力和资源限制。
- 明确区分离线、无 typed capability、快照过期、Hub 不可用和 manifest 读取失败；页面不执行设备操作。
- 只呈现经 Hub 验证的归一化数据，不展示凭据、主机绝对路径或原始 MCP schema。

## Capabilities

### New Capabilities
- `execution-device-capability-view`: 在现有执行设备页中只读浏览设备上报的能力摘要与 manifest。

### Modified Capabilities
- None.

## Impact

- dsh-superagent 管理 API 与客户端页面；复用现有 `remoteExecHub` 的 `listDeviceStatuses`、`listCapabilities` 和 `getCapabilityManifest` 查询接口。
- dsh-remote-exec Hub 的能力快照/manifest 数据契约；不新增设备执行或授权行为。
- 页面通过现有同源管理 API 读取数据，不新增外部依赖或云端到设备的入站连接。
