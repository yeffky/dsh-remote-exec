# Spec Delta

## Purpose

让操作员在现有执行设备页面中了解每台设备当前上报的结构化能力及其操作边界，并能区分设备连接状态与能力健康状态。

## ADDED Requirements

### Requirement: Execution devices expose a read-only capability workbench
执行设备页 SHALL 以设备清单和能力摘要两栏展示设备工作台。设备清单卡片 SHALL 显示设备连接状态、握手状态和最近心跳，并保留平台、角色、协议版本、最近连接、Shell 资格及已上报沙箱信息。用户选择能力摘要时，客户端 SHALL 在独立弹窗展示该能力的 manifest 和操作详情；弹窗 SHALL 不展示设备连接状态或心跳信息。

#### Scenario: Inspect device status from the inventory card
- **WHEN** 操作员查看设备清单
- **THEN** 每张设备卡片显示连接状态、握手状态和最近心跳
- **AND** 卡片显示平台、角色、协议版本、最近连接、Shell 资格及已上报的沙箱信息

#### Scenario: Select a device with typed capabilities
- **WHEN** 操作员在执行设备页选择一台在线且上报 typed capabilities 的设备
- **THEN** 工作台显示该设备当前 snapshot 中的能力摘要
- **AND** 设备连接状态与能力健康状态分别呈现

#### Scenario: Select a shell-only device
- **WHEN** 操作员选择一台在线但没有上报 typed capability 的 Shell 设备
- **THEN** 工作台明确说明该设备没有可展示的 typed capability
- **AND** 仍显示其 Shell 资格与连接状态

#### Scenario: Select an offline device
- **WHEN** 操作员选择一台离线设备
- **THEN** 工作台显示离线状态
- **AND** 不把历史 snapshot 标记为当前可用能力

### Requirement: Capability manifest details are recalled for the selected snapshot
管理 API SHALL 仅按所选设备、provider、capability 和 snapshot 读取已验证的 manifest；工作台 SHALL 展示其中的版本、状态、更新时间、过期时间、操作输入输出、副作用、确认方式、幂等性、可取消性和资源限制。

#### Scenario: Open a capability detail modal
- **WHEN** 操作员点击一个能力摘要查看详情
- **THEN** 客户端请求与该摘要相同 snapshot 的 manifest
- **AND** 独立弹窗展示 manifest 中已声明的操作详情
- **AND** 弹窗不显示设备连接状态、握手状态或最近心跳

#### Scenario: Snapshot expires or device becomes unavailable
- **WHEN** 指定 snapshot 过期、设备离线或 Hub 无法召回 manifest
- **THEN** 工作台显示不可用或过期状态及可理解的错误
- **AND** 不以旧 manifest 冒充当前能力详情

### Requirement: Capability details remain read-only and secret-free
能力工作台 SHALL 只读展示数据，不得从该页调用设备操作；管理 API SHALL 不返回 token、凭据值、主机绝对路径或原始 MCP schema。

#### Scenario: Inspect an operation
- **WHEN** 操作员展开一项 manifest 操作
- **THEN** 客户端只显示归一化的操作描述与限制
- **AND** 页面不发送 invocation 请求

#### Scenario: Manifest contains private implementation data
- **WHEN** Hub 返回已验证的 manifest
- **THEN** API 仅序列化能力与操作契约字段
- **AND** 不序列化凭据、主机路径或原始 MCP schema
