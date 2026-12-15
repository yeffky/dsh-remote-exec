# Design

## Context

See [proposal.md](proposal.md) for motivation and scope. At the start of this change, the Hub routed WebSocket calls to connected peers; capability manifests and invocation were typed, but peer availability and invocation state were connection scoped. Daemon startup and `ready` reports assumed a Linux shell host and Bubblewrap status. The capability registry could register trusted local providers, probe health, and execute declared operation handlers. Durable delivery, artifact storage, Android client, and push-provider support are added by this change.

The new contracts are in [windows-execution-host](specs/windows-execution-host/spec.md), [artifact-delivery](specs/artifact-delivery/spec.md), and [mobile-device-delivery](specs/mobile-device-delivery/spec.md). Existing capability reporting and tiered authorization changes remain the source for generic capability and authorization behavior.

## Goals / Non-Goals

**Goals:**

- Reuse the Hub WebSocket and typed capability invocation for a Windows user-session Agent, without representing that Agent as a shell daemon.
- Persist delivery tasks independently of peer connections and provide authenticated, integrity-checked artifact download to the explicitly selected device.
- Let an Android App receive background reminders through UnifiedPush while keeping pending work durable in the Hub and sensitive actions under on-device confirmation.
- Keep platform-specific readiness truthful: a Windows host with no shell does not claim Bubblewrap or `workRoot`, and a phone is not advertised as a general command executor.

**Non-Goals:**

- Changing Superagent Router/Worker behavior or adding device discovery, automatic device selection, scheduling, or failover.
- Adding remote filesystem access, a general Windows command runner, arbitrary Android file access, silent APK installation, or iOS support.
- Treating push delivery as a task queue, online signal, user acknowledgement, or completion result.

## Decisions

### Keep the Windows peer transport and use HTTPS for mobile delivery

The Windows Agent connects outward to the existing Hub over authenticated TLS WebSocket, preserving typed invocation without an inbound listener. The Android App uses authenticated HTTPS for pairing, inbox, claim, artifact download, and delivery receipt; UnifiedPush is a separate reminder channel and does not make the phone a live invocation peer. Extend the plugin protocol's host-role/readiness data so the Hub can distinguish a shell host from a typed-only Windows host. Shell-specific fields (`sandbox`, `workRoot`, shell process events) remain required only for shell hosts; typed-only Windows hosts publish capability snapshots and provider health without claiming a sandbox. Update the Hub peer model and ready validation before enabling the Windows client.

Windows Agent 在用户登录会话中运行、于用户登录时启动，并通过配置驱动的 MCP 网关管理本地 stdio provider。网关只把本地审核后显式配置的工具映射为稳定 operation；云端不能浏览工具清单、选择任意工具或改变映射。目标机器尚无已知的剪映 MCP server。首个候选固定为 `Angelo236/jianying-draft-mcp` v0.1.1，源码 commit `bbdc5b2bf8bc7d9ac2ec3184770fcfd8c6976731`：它把显式 JSON 剪辑计划写成可编辑草稿，提供本地 stdio MCP，许可证为 Apache-2.0，README/第三方清单给出运行依赖，工具包含 `validate_draft_plan`、`create_draft` 和 `install_draft`。其公开源码使用本地文件读写和 `pyJianYingDraft`，未发现模型调用、素材上传或 HTTP 请求；安装依赖仍需从包源下载。项目文档明确表示 Windows/剪映兼容性待目标机验证，草稿安装也不代表剪映已打开或预览通过。CapCut 官方的 CapCut × ChatGPT/Codex 工作流依赖特定宿主；公开资料没有提供可供本插件连接的通用 endpoint 或稳定工具 schema，不得复用其私有凭据或传输方式。目标机安装前仍须复核完整依赖和实际工具 schema，并在隔离的用户 Python 环境安装；审核或目标机验证未通过时保持 capability 不可用。

通用 MCP 网关将每个稳定 operation 固定绑定到一个本地 provider 和一个 MCP tool，保存 MCP 输入 schema 的 SHA-256 指纹，以及 operation 自己的输入/输出 schema。用户可以配置 JSON Pointer 参数映射、常量、受限素材路径或临时 JSON 文件/工作目录绑定，并配置输出字段投影；运行时先校验 typed 输入，再解析映射并按当前 MCP 输入 schema 校验参数，调用固定工具后只投影允许字段并校验 operation 输出。发现工具不会自动发布；每次调用前重新探测工具并核对指纹，工具缺失、schema 漂移、映射错误或输出不符合约定时失败关闭。映射和目录根路径属于本机配置，远端只获得稳定 operation schema。MCP 子进程仍以当前 Windows 用户身份运行，配置的素材/工作目录约束网关传入的路径，不构成 Windows OS 级进程沙箱；因此必须审核 provider 来源、依赖、网络行为和副作用，且高风险 operation 使用逐次本地确认。

`jianying-draft-mcp` 首期仍可由网关映射为稳定 operation `media.edit.jianying/draft.create-preview`。首个剪辑 operation 的媒体计划与草稿隔离要求由专用 adapter/operation contract 验收，不能仅凭通用映射宣称源素材或已有草稿安全。

首个用户可见结果是在本机剪映草稿根目录中新建的可编辑草稿，供用户打开预览。输入通过已配置媒体根目录中的相对素材路径解析；远程 invocation 不可提供绝对路径、UNC 路径、路径遍历或逃逸的符号链接。Provider 使用唯一请求 ID，只调用新建草稿工具，不覆盖已有目录；Adapter 删除任务临时计划文件。安装成功只表示新目录已写入，不能宣称剪映已打开或人工预览通过。首期不包含导出、替换、删除、社交发布或第三方分析 API。如果 MCP 源码、剪映版本或目标机操作不能确认这些保护，相关 capability 不报告为 ready。最终视频导出和手机交付属于后续验收，沿用现有 artifact/delivery 流程。

The existing capability registry and invocation path are the DSH seams this replaces: the registry stays the provider contract; the Linux daemon's shell-specific bootstrap is not reused as the Windows launcher. Provider loss withdraws only that provider's ready operations. Sign-out or loss of Hub connectivity makes the host unavailable. Lock-screen limitations are reported by affected operations rather than claiming interactive work can proceed.

### Separate durable delivery state from live peer state

Add a delivery repository behind the Hub, independent from `Peer` maps and WebSocket lifetime. Each record binds an opaque delivery ID to the originating task/step, target device ID, artifact metadata, authorization reference/revision, expiry, and a monotonic state. Keep task records durable across Hub restarts. Store artifact bytes in a private configured artifact directory (or compatible object-store adapter), outside public static roots, and store only metadata and storage keys in the delivery record. Enforce configured per-artifact and total-retention limits; expired or cancelled records become non-downloadable before background deletion.

The delivery producer accepts only artifacts explicitly selected for delivery by the task integration. It does not scrape a work directory or infer that every produced file should be sent. The mobile client and any future host use the same artifact metadata and claim flow. Hub authorization is checked at delivery creation and again at claim/download, because authorization may be revoked while a phone is offline.

### Use device-bound, short-lived download grants

An authenticated target device claims a delivery through the Hub. The Hub atomically verifies target identity, active state, expiry, and current authorization, then returns a short-lived grant scoped to one artifact and one device. Artifact bytes are streamed over authenticated HTTPS from the Hub's private artifact service; the grant is not a reusable URL and is never placed in a push payload. A resumed download must obtain a fresh grant. Range requests, if supported, remain within the same grant expiry and artifact identity.

The Hub provides media type, byte length, digest, and a sanitized display name. The Android App downloads to app-controlled storage, checks length and digest before exposing the file, and reports `downloaded` only after verification. APK installation uses Android's package installer and a user-visible confirmation; the App does not request package-install authority until that flow requires it and never installs silently. Sharing/opening non-APK files uses scoped content URIs after confirmation where appropriate.

### Use UnifiedPush with a self-hosted ntfy distributor

The Android App implements the UnifiedPush connector protocol and the Hub implements its Web Push sender. The first supported distributor is ntfy Android, configured to use the self-hosted ntfy server. This replaces the Xiaomi-specific MiPush adapter and removes the Xiaomi AppId/AppKey/AppSecret, MiPush AAR, and Xiaomi store distribution requirements. The phone manufacturer remains the first acceptance target; this protocol does not depend on Xiaomi push account permission.

During pairing, the App discovers or lets the user select an installed UnifiedPush distributor. The distributor returns a push endpoint and encryption material. The App submits that registration to the Hub over authenticated HTTPS, bound to the registered device. The Hub stores the endpoint, public key, auth secret, VAPID key version, distributor identity, and update time separately from the device credential. Registration replacement revokes the prior endpoint; device revocation removes all its push registrations. The Hub accepts endpoints only for the configured ntfy host over HTTPS, rejects redirects, and resolves/checks the destination before every send to prevent SSRF; deployments that route through a private VPN address must explicitly allow-list that address.

When a pending delivery is committed, the Hub sends an RFC 8291 encrypted Web Push message to that device's endpoint. The payload contains only a notification category and opaque delivery reference; it excludes artifact bytes, grants, credentials, task instructions, and private file names. The Android receiver validates and decrypts the message, posts a local notification, and does not claim the delivery or perform work. A notification tap opens the App, which authenticates over HTTPS and fetches current inbox state. The Hub queue remains authoritative if registration, send, delivery, notification display, or tap fails.

FCM-free self-hosted delivery still needs a process on the phone to maintain the distributor-to-server connection. Use the ntfy Android F-Droid build for this route; the Play Store build uses FCM. The ntfy distributor uses a foreground service for instant delivery without FCM, which leaves a persistent connection notification and requires Xiaomi autostart/battery settings to permit background operation. It is best-effort under Doze, OEM process management, network loss, and storage pressure. Force-stop, disabled notifications, or unavailable network can prevent reminders until the user reopens the distributor/App. Do not describe this as equivalent to MiPush/FCM reliability. Android below API 33 does not request `POST_NOTIFICATIONS`; the App still checks notification channel state where available. The inbox remains usable without a distributor.

### Keep explicit approval on the device

The App claims and displays tasks only after foreground authentication. Generic low-risk receipt can proceed according to the existing device/project authorization rules, but the App asks locally before launching an external App, accessing a sensitive device feature, or installing an APK. A denied or dismissed prompt leaves the verified artifact available and sends a declined/deferred result. The Windows provider similarly uses the existing local-approval declaration for operations that need visible user interaction. The Hub remains the authorization decision owner; local prompts are an additional execution gate, not a replacement policy.

### Migration and rollout

Ship the protocol changes with backward-compatible parsing for existing Linux shell peers. Gate typed-only Windows readiness, delivery creation, artifact download, and UnifiedPush reminders independently. First deploy Hub storage and protocol support with delivery creation disabled; then upgrade and verify the WSL daemon compatibility path; then enable one Windows Agent and one Android test device with the ntfy distributor. Do not migrate existing shell devices to a new device identity.

Rollback disables new delivery creation and push submissions while leaving already persisted records readable and cancellable. Do not roll back a database schema below the version that contains active delivery records. Existing Linux shell invocation continues through its current protocol path; typed-only peers are rejected by older Hub versions and must be disconnected before a Hub rollback.

## Risks / Trade-offs

- [ntfy distributor is stopped by Android or Xiaomi power management] → Keep Hub deliveries durable, expose distributor/registration health, guide the user to autostart and battery settings, and refresh the inbox on every authenticated foreground open.
- [Self-hosted ntfy or the Web Push endpoint is unavailable] → Record a sanitized reminder failure without changing delivery state; keep the foreground inbox usable and retry reminders under a bounded policy.
- [Push endpoint or encryption registration is stale] → Replace registrations atomically, encrypt every message using the current endpoint keys, and reject sends to invalid or expired endpoint URLs. Restrict endpoints to the configured distributor host, disallow redirects, and recheck resolved addresses before each request.
- [Artifact storage grows or contains sensitive output] → Require explicit artifact selection, enforce per-file and retention limits, protect storage outside public roots, redact push content, and recheck authorization before every grant.
- [Authorization changes while a device is offline] → Re-evaluate the current device/project authorization when claiming and downloading; reject stale authorization revisions.
- [Windows session is present but a desktop provider cannot interact with the UI] → Make readiness per operation and provider health; return blocked/unavailable with a sanitized actionable reason.
- [Typed-only ready semantics conflict with the current shell-oriented `ready` event] → Version the protocol compatibly and keep shell fields conditional on host role; add interoperability checks before enabling new clients.
- [A local MCP mapping is overly broad or incorrect] → Default operations to disabled or local approval, require explicit input/output schemas and reviewed mappings, keep provider configuration on-device, and never auto-expose discovered tools.
- [A generic MCP child process accesses data outside its configured path bindings] → State that path bindings constrain only the arguments passed by the gateway, not the process's OS permissions; review provider code/dependencies/network behavior and require local approval for side-effecting operations.
- [社区 MCP package 被植入恶意代码或将媒体发送到远程服务] → 安装前固定并审查源代码 commit、许可证、依赖树和网络行为；使用隔离的本地运行环境和最小权限媒体根目录；关闭未说明的外联并让源素材留在本机。
- [社区 MCP server 改变工具或剪映草稿格式] → 健康检查时比较本地工具/schema 指纹和支持的客户端版本；出现漂移时撤回受影响的 operation，待映射复核后再重新公布。

## Migration Plan

1. Add protocol host roles and typed-only readiness while preserving the existing Linux shell handshake.
2. Add durable delivery records, private artifact storage, claim/download authorization, integrity metadata, and cancellation/expiry handling; keep producers disabled.
3. 在目标 Windows 主机盘点剪映版本和媒体根目录，基于已记录的 `jianying-draft-mcp` v0.1.1 commit 审核源码、许可证、完整依赖、工具 schema 和数据外联行为。审核通过后才在隔离的用户 Python 环境安装，并保存 commit、schema 指纹和兼容性证据。
4. 实现并验收 Windows 登录 Agent 和通用 MCP stdio 网关；配置工具 allowlist、稳定 operation ID、输入/输出 schema、参数映射、结果投影及 schema 漂移关闭。再单独验证剪映首个草稿 operation 的暂存区隔离，确认草稿能在剪映打开且源素材和已有草稿未改变；同时验证 provider 健康状态、用户会话丢失、授权拒绝和 operation 级本地确认。
5. Implement the Android App registration and authenticated inbox before push. Verify on the user's below-Android-13 handset that pending items load after force-stop/reopen and that no notification runtime permission prompt appears.
6. Add the UnifiedPush Android connector and Hub Web Push sender; validate registration rotation, RFC 8291 encryption, notification display while the App activity/process is absent, deep links, distributor shutdown, and recovery on the target Xiaomi phone.
7. Enable artifact delivery for an explicit target device, then verify APK confirmation, non-APK preview/share, integrity failure, expiry, revocation, and final outcome reporting.

## Open Questions

- Confirm the selected ntfy Android distributor version and its FCM-free foreground-service behavior on the target Xiaomi phone. Android below API 33 must not request `POST_NOTIFICATIONS`; verify notification settings and battery/autostart guidance on the user's handset.
- FCM-free self-hosted delivery requires ntfy's persistent connection notification; it must remain visible. Do not enable this profile unless the user accepts that notification, and do not hide the service or fall back to an unreliable silent socket. Without this profile, reliable background delivery requires an authorized platform push provider.
- Select the production artifact storage backend and retention duration when deployment capacity and privacy requirements are finalized; the repository contract and short-lived grant flow remain the same.
- `jianying-draft-mcp` v0.1.1 at `bbdc5b2bf8bc7d9ac2ec3184770fcfd8c6976731` 是当前审核候选；目标机剪映兼容性和工具 schema 未经确认前，provider 映射不可启用。更换本地 MCP 实现时只更新本机审核和 operation 映射，稳定云端 capability ID 可保持不变。
