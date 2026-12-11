# Design

## Context

见 [proposal.md](proposal.md) 的 Why。dsh-superagent 已在执行设备页通过 `remoteExecHub` 展示连接、心跳、协议与 Shell 资格。Hub 同时提供在线设备的能力摘要，以及按设备和 snapshot 召回已验证 manifest 的接口；当前管理 API 和页面尚未接入这些数据。

该页运行在 DSH 的既有客户端面板中，数据经同源 `/orchestrator/api` 管理路由读取。设备只主动连接云端 Hub；本功能不改变该连接方向。

## Goals / Non-Goals

**Goals:**

- 在现有执行设备页将设备清单和能力摘要组织为两栏工作台；设备卡片展示连接状态、握手状态、最近心跳及设备资格信息。
- 能力 manifest 和操作详情通过独立弹窗查看；弹窗只展示能力契约，不混入设备连接与心跳信息。
- 设备列表继续呈现全部配置设备的连接状态和 Shell 资格；只对在线、协议就绪设备显示当前能力摘要。
- 操作员选择某个 capability 后，按摘要中的 snapshot ID 召回匹配 manifest，并展示归一化操作契约。
- 明确区分 Hub 不可用、设备离线、Shell-only/无 typed capability、能力健康异常、manifest 过期与召回失败。
- 在 API 边界只复制允许展示的 DTO 字段；不将 Hub/Peer 对象或原始设备数据透传给浏览器。

**Non-Goals:**

- 在工作台执行 capability operation、改变授权或重新配置设备。
- 把历史 snapshot 当成在线能力；离线时不提供新的 manifest 召回。
- 改变 Router 的设备选择策略、Shell 路由或 Worker 工具契约。
- 新增持久化数据、外部依赖或设备到云端之外的网络路径。

## Decisions

### 1. 复用现有 Hub 查询作为唯一数据源

客户端不访问 daemon，也不缓存 capability 数据到 Superagent 持久存储。设备状态查询可从 `remoteExecHub.listCapabilities(deviceId)` 生成安全摘要；详情通过 `getCapabilityManifest(deviceId, provider, capability, snapshotId)` 按需召回。这样不会展示浏览器中无法验证的推测数据，也让 snapshot 校验继续由 Hub 负责。

备选方案是从 Worker provider API 或模型上下文读取数据；它们不是操作员管理面的稳定查询面，并可能带入任务上下文，所以不采用。

### 2. 管理 API 使用专用只读投影

`GET devices` 为每个在线设备附带摘要 DTO；新的按设备/provider/capability 查询返回 manifest DTO。服务端从 Hub 对象显式映射字段，并通过现有 loopback 与 same-origin 路由约束保护 API。设备选择和详情展开不调用 invocation、approval 或 Shell API。

摘要包含 `provider`、`capability`、版本、状态、操作 ID、输入/输出类型、snapshot、更新时间和过期时间。manifest 仅包含已归一化操作描述中的 ID/版本、输入/输出、副作用、确认方式、幂等/取消标记和资源限制。不序列化任意额外字段。

### 3. 设备清单与能力摘要保持两栏工作台

左栏选择设备，右栏显示它的能力摘要。设备状态仍由 5 秒轮询更新。设备卡片承载连接状态、握手和最近心跳，并可呈现平台、角色、协议版本、最近连接、Shell 资格和沙箱信息。

### 4. 能力详情使用独立弹窗

用户点击能力摘要时打开详情弹窗，并按该摘要的 snapshot ID 读取 manifest。manifest 只在弹窗打开或当前 snapshot 变化时读取，避免每次设备轮询都触发设备 RPC。关闭弹窗不改变设备连接状态；切换设备时关闭弹窗。失效快照显示过期或读取失败状态，不回退到旧 manifest。

### 5. 健康与连接状态不合并

设备连接状态使用现有状态投影并显示在设备卡片中；能力摘要及 manifest 另有独立健康标记。Hub 不可用时提示数据源不可用；离线设备不附当前能力；在线但没有摘要的设备显示 Shell-only/无 typed capability 说明。degraded、blocked、unavailable、expired 等能力状态按 Hub 返回值展示，不影响设备卡片的连接徽标或 Shell 资格。能力详情弹窗不重复展示连接状态、心跳或设备身份字段。

## Risks / Trade-offs

- [按需召回的 manifest 可能因设备掉线或 snapshot 过期失败] → 显示明确的加载/失败状态，不静默回退到旧 manifest。
- [能力原因字段或未来 manifest 扩展可能包含实现细节] → API 只映射稳定字段白名单；健康原因只展示已校验的短 reason code。
- [设备卡片需要容纳多项状态] → 在卡片内分组展示状态和设备元数据，小屏改为单列并允许内容换行。
- [此改动需要同时更新 Hub 客户端 API 与 Superagent 管理 UI 源码] → 分开实现数据投影/路由与工作台，并在构建前检查注入契约。

## Migration Plan

无需数据库迁移或修改设备协议。部署新版 Superagent/Hub 插件包后，旧 daemon 仍通过现有 `GET devices` 兼容投影工作；不支持能力协议的设备只显示其连接和 Shell 资格。回滚时恢复上一版 Superagent 插件构建包即可。
