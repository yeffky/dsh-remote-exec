# Proposal

## Why

当前协议已具备 typed capability、设备授权和异步调用基础，但运行宿主仍以 Linux/WSL Bash daemon 为中心；Windows 桌面 MCP 能力和 Android 手机交付还没有可实施的产品契约。为让现有 Superagent Router/Worker 能按设备能力完成桌面执行、APK/图片交付和手机本地确认，需要在本插件内补齐 Windows 用户会话 Agent、Android App 与云端 artifact/待办服务。

## What Changes

- 新增 Windows 用户会话执行宿主，通过登录触发启动，使用现有 WebSocket 与 typed capability 协议；不提供 Windows Bash 或通用 PowerShell 能力。以配置驱动的 MCP 网关接入本地 stdio provider，把经过审核的 MCP tool 固定映射到稳定 typed operation，并在本机校验 schema、参数映射和结果投影。剪映作为首个桌面 provider；不假定 CapCut 官方 Codex 插件提供可被任意 Router 直连的公共 MCP endpoint。
- 剪映首期只要求在任务暂存区生成可编辑草稿，并能在目标剪映客户端打开检查预览；不覆盖源素材或已有草稿。成片导出、覆写、发布和手机交付属于后续独立验收，不作为本首期完成条件。
- 新增 Android 移动交付 App，设备凭据保存在 Android Keystore；App 前台通过 HTTPS 访问 Hub，后台提醒使用 UnifiedPush。首个分发器为 ntfy Android，服务端可自托管；App 不提供 Shell、任意文件浏览或静默安装。
- 新增云端 artifact 与待办交付能力，持久保存任务与 artifact 元数据；UnifiedPush 只唤醒 App 并显示最小提醒，用户打开 App 后重新鉴权、校验授权并领取。推送不表示设备在线或任务已送达。
- 首批真机验收使用用户的小米手机（Android 13 以下），但不接入 MiPush 或要求小米商店上架。采用 UnifiedPush Android connector + ntfy 分发器与服务端；自托管 FCM-free 路径依赖 ntfy 后台连接服务，需接受其常驻通知和厂商电池管理限制。目标系统低于 Android 13 时不请求 `POST_NOTIFICATIONS` 运行时权限，仍尊重用户及系统通知开关。
- APK 安装、打开外部 App 和敏感设备访问保留手机本地确认。低风险 artifact 接收在用户打开 App 后可按授权自动开始。
- 变更仅涉及 `dsh-remote-exec` 插件、执行宿主和 Android App；不修改 Superagent 或 DeepSeek Harness 的 Router/Worker 源码，不引入多设备自动调度或 iOS 支持。

## Capabilities

### New Capabilities

- `windows-execution-host`: Windows 用户会话连接、桌面健康状态和经本地审核、配置映射及 schema 校验的 MCP operation 受控执行。
- `artifact-delivery`: Hub 对 artifact、待处理交付、短期下载授权及最终回执的持久化管理。
- `mobile-device-delivery`: Android 设备注册、待办领取、UnifiedPush 后台提醒、artifact 校验存储和本地确认。

### Modified Capabilities

无。

## Impact

- 依赖当前执行环境能力上报与分级授权变更提供的 `CapabilityRegistry`、协议 v5、manifest、typed invocation、本地确认和授权 revision；本变更不重复定义这些通用能力。
- 影响 `src/shared/protocol.ts`、`src/cloud/hub.ts`、`src/cloud/plugin-hub.ts`、`src/cloud/execution-policy.ts` 和 `src/daemon/` 的平台宿主边界；新增 Windows Agent、Android App、artifact store、移动任务队列与 Web Push/UnifiedPush 服务端支持。
- Windows 桌面 provider 以当前登录用户会话运行；用户未登录、锁屏或 provider 不可用时，相关 capability 必须为 blocked/unavailable。
- Android 设备离线、ntfy 分发器停止、通知关闭或用户未点击时，已授权任务仍留在 Hub；App 下次打开时领取未过期任务。自托管 FCM-free 模式不承诺设备强停或断网时送达。
- 依赖现有 `environment-capability-reporting` 与 `tiered-execution-authorization` 变更完成或其接口保持兼容；真实剪映 MCP 版本及 UnifiedPush 在目标小米设备上的后台存活能力需要在验收中验证。
