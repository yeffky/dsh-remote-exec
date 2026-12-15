# Tasks

实施状态：Windows typed Agent、本地 MCP stdio bridge、配置驱动的通用 MCP 网关与 Electron 映射界面已实现。剪映专用 adapter 仍保留为一个 provider 接入方式。候选 `jianying-draft-mcp` 源码固定到 commit `bbdc5b2bf8bc7d9ac2ec3184770fcfd8c6976731`；目标 Windows 机器尚未完成剪映版本兼容、provider 源码与依赖复核或安装，因此剪映 capability 当前不能启用。Android 前台 inbox、UnifiedPush connector、Hub 注册 API、artifact 存储与 Web Push sender 也已有实现；Android 构建、ntfy 部署和真机验收未完成。下方任务复合了实现与验收条件，未勾选项表示验收尚未完成，不代表相关源码一定不存在。剪映首个里程碑是在新建草稿目录生成可打开预览的可编辑草稿；导出和手机交付留待后续验收。Hub 插件、Windows Electron Agent 和 Android App 是独立部署单元。

## 1. Typed host protocol and Hub readiness

- [x] 1.1 Extend the protocol with an explicit host role and typed-only readiness; verify existing Linux shell peers still complete the current handshake and typed-only peers never need to report a sandbox or `workRoot` (Windows execution host, Design: Keep the Hub transport).
- [x] 1.2 Update Hub peer readiness, device identity, capability snapshots, disconnect handling, and compatibility parsing for typed-only hosts; verify malformed role/readiness combinations are rejected and shell lifecycle behavior remains intact (Windows execution host).
- [x] 1.3 Document host-role compatibility and rollout behavior; verify protocol examples cover Linux shell, Windows typed-only, and mobile delivery clients (Windows execution host).

## 2. Windows user-session Agent

- [x] 2.1 Add a Windows Agent launcher for current-user sign-in and Hub reconnect; verify sign-out and lost connectivity withdraw availability and do not expose an inbound listener (Windows host reports session availability).
- [ ] 2.2 盘点目标剪映版本和社区 MCP 候选；审核候选源码 commit、许可证、依赖、实际工具 schema、数据外联和草稿写入行为后，才在隔离的用户环境安装选定候选。验证审核记录能定位到确切可运行的 provider，未通过审核的候选保持禁用（Windows host exposes only registered typed operations）。
- [x] 2.3 Add provider health probing, per-provider availability updates, and interactive-session status reporting; verify one failed provider does not withdraw unrelated providers and UI-dependent operations report blocked state when unavailable (Windows host reports session availability, Windows host identifies interactive-session limitations).
- [x] 2.4 Enforce current Hub authorization before each adapter dispatch and local confirmation for operations requiring it; verify denied and stale-revision requests never reach the MCP provider (Windows operation authorization is device scoped).
- [x] 2.5 Add Windows Agent operator documentation and focused protocol/provider tests; verify setup, sign-in startup, provider configuration, and recovery instructions on a supported Windows host (Windows execution host).
- [x] 2.6 实现配置驱动的通用 MCP stdio 网关，将本机审核的工具映射到稳定的 capability/operation ID；支持 operation 输入/输出 schema、JSON Pointer/常量/受限路径参数绑定和输出投影，并在每次调用前核对工具 schema 指纹。验证未登记工具、额外输入字段、错误映射、工具缺失和 schema 漂移均失败关闭（Windows MCP 网关只执行本地显式映射的工具）。
- [ ] 2.7 只使用已授权媒体引用和任务专属暂存区实现首个剪映草稿 operation；验证生成的可编辑草稿能在目标剪映客户端打开，且源素材/已有草稿未改变（剪映草稿与源工程隔离、剪映媒体访问必须使用获准的引用）。
- [ ] 2.8 增加通用网关及剪映 adapter 专项测试，并更新 Windows provider 配置指南，说明 provider 审核、工具映射、输入/输出 schema、参数/输出映射、媒体与工作目录根路径和恢复步骤；验证文档步骤可复现已审核的本地 provider，测试覆盖 schema 漂移、路径拒绝和草稿隔离（Windows MCP 网关只执行本地显式映射的工具、剪映草稿与源工程隔离、剪映媒体访问必须使用获准的引用）。

## 3. Durable Hub delivery and artifact service

- [x] 3.1 Add persistent delivery records and state transitions for pending, claimed, downloaded, completed, failed, expired, and cancelled; verify pending records survive Hub restart and expired/cancelled records cannot be claimed (Hub persists pending delivery records, Delivery state distinguishes receipt from user action).
- [x] 3.2 Add private artifact storage with explicit producer selection, byte/retention limits, metadata, and digest calculation; verify unselected workspace files are never copied and stored bytes are outside public static roots (Artifact metadata supports integrity verification).
- [x] 3.3 Add target-device claim and short-lived artifact grants with authorization rechecks; verify another device, revoked authorization, expired grant, and cancelled delivery cannot retrieve bytes (Artifact download requires a device-bound short-lived grant).
- [x] 3.4 Implement authenticated artifact streaming and cancellation/expiry cleanup; verify successful downloads match advertised length/digest and interrupted or expired transfers cannot be marked received (Artifact metadata supports integrity verification, Hub persists pending delivery records).
- [x] 3.5 Add Hub delivery repository and artifact service operations documentation plus focused storage/authorization tests; verify restart recovery and sanitized audit outcomes (Artifact delivery).

## 4. Android App registration and foreground inbox

- [ ] 4.1 Create the Android App shell and authenticated pairing flow; verify device credentials are protected with Android Keystore-backed storage and revoked or incomplete pairing cannot claim work (Mobile device registration is user initiated).
- [ ] 4.2 Implement foreground reauthentication, pending task inbox, claim, and current authorization refresh; verify an offline device receives only unexpired tasks still authorized when it reopens the App (Mobile task claiming requires foreground authentication).
- [ ] 4.3 Implement authenticated artifact download to app-controlled storage, digest/length verification, and delivery state reporting; verify corrupted artifacts are rejected and never opened/shared/installed (Mobile artifact receipt verifies integrity before use).
- [ ] 4.4 Add APK installer confirmation and confirmed non-APK open/share flows; verify declining or dismissing leaves the artifact available and no package is installed silently (Sensitive mobile actions require local confirmation).
- [ ] 4.5 Verify the App does not register Shell, arbitrary file access, or undeclared mobile operations; verify each unsupported request is rejected (Mobile App does not provide general command execution).
- [ ] 4.6 Document pairing, foreground retrieval, artifact handling, and below-Android-13 notification behavior; verify the supported-device test matrix includes the user's Android version and Android notification settings (Mobile device delivery).

## 5. UnifiedPush reminders

- [ ] 5.1 Add Android UnifiedPush connector discovery, registration, endpoint rotation, re-registration, and device-revocation cleanup; verify registration is bound to one device and old endpoints stop receiving messages (Android background reminders use UnifiedPush).
- [ ] 5.2 Add Hub Web Push sender with VAPID authentication and RFC 8291 payload encryption; verify invalid keys/endpoints fail closed and payloads contain only a notification category and opaque delivery reference (Android background reminders use UnifiedPush).
- [ ] 5.3 Add Android receiver and local notification routing; verify a valid message displays when the DSH App process is absent, tapping opens the authenticated inbox, and message receipt alone never claims or executes a task (Android background reminders use UnifiedPush).
- [ ] 5.4 Configure the ntfy Android F-Droid build with the self-hosted ntfy server as the first distributor; document that the Play Store build uses FCM, plus the foreground connection notification, Xiaomi autostart/battery settings, and force-stop/network limitations (FCM-free distributor lifecycle is visible).
- [ ] 5.5 Preserve foreground inbox operation when UnifiedPush is missing, unavailable, or notifications are disabled; verify pending tasks remain available until expiry/cancellation (Android background reminders use UnifiedPush).
- [ ] 5.6 Verify Android below 13 does not request `POST_NOTIFICATIONS`, and explain notification-channel settings while keeping inbox access usable (Android versions below 13 do not require notification runtime permission).

## 6. End-to-end delivery and rollout

- [ ] 6.1 Connect the task integration to explicit artifact selection and an explicit target device ID; verify delivery creation does not introduce device auto-selection, scheduling, or failover (Hub persists pending delivery records, proposal scope).
- [ ] 6.2 Verify Windows-to-Hub and Hub-to-Android paths for an APK and an image, including claim, authorization revocation, expiry, corruption, local confirmation, and terminal receipt (Windows execution host, Artifact delivery, Mobile device delivery).
- [ ] 6.3 Add deployment feature switches and rollback handling for delivery creation and UnifiedPush reminders; verify disabling delivery creation leaves existing records readable/cancellable and shell execution operational (Design: Migration and rollout).
- [ ] 6.4 Run the documented compatibility acceptance matrix across the existing Linux daemon, one Windows user session, and the target Xiaomi Android device with ntfy distributor; verify protocol rollback rejects typed-only peers safely and never downgrades active delivery storage (Design: Migration Plan).
- [ ] 6.5 验证首个媒体任务从 typed invocation 到剪映暂存草稿及预览的完整路径；当审核通过的 MCP provider、工具 schema、获准媒体引用或目标剪映客户端不可用时，验证 capability 保持不可用（剪映草稿与源工程隔离、Windows MCP 工具必须经过本地审核和固定映射）。
