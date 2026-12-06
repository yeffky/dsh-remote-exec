# Tasks

## 1. Desktop foundation and control seam

- [ ] 1.1 Add a Windows Electron app shell and typed `LocalAgentControl` contract; verify the Renderer has no Node integration and can only call explicitly declared operations (Requirement: Renderer 只能调用受限本机控制 API).
- [ ] 1.2 Add preload input/output validation, CSP, sandbox and context isolation; verify arbitrary IPC, file access and command requests are rejected (Requirement: Renderer 只能调用受限本机控制 API).
- [ ] 1.3 Add fake control adapter and UI behavior harness for loading, empty, error and retry states; verify user-visible outcomes without a remote Hub (Requirement: UI 行为通过本机控制契约验收).

## 2. Configuration and secret migration

- [ ] 2.1 Add validated local profile storage and Windows user-protected token storage; verify tokens never return to Renderer or logs (Requirement: Hub token 使用当前用户保护的秘密存储).
- [ ] 2.2 Add encrypted-copy import and atomic desktop settings writes for existing Windows Agent JSON; verify failed encryption/verification preserves both previous desktop settings and the CLI source (Requirement: 旧配置导入保留 CLI 兼容).
- [ ] 2.3 Preserve CLI Agent configuration and install/start flow; verify install, import, uninstall and app failure do not silently modify CLI setup (Requirement: 旧配置导入保留 CLI 兼容).
- [ ] 2.4 Implement draft/save/apply flows with validation and explicit restart consequences; verify failed apply keeps both draft and prior running state visible (Requirement: 配置更改先保存并明确应用).

## 3. Agent lifecycle and status

- [ ] 3.1 Connect `LocalAgentControl` to the existing Windows Agent lifecycle/config APIs; verify start/stop/restart uses the current interactive user and reports live Hub status (Requirement: Agent 生命周期由当前登录用户控制).
- [ ] 3.2 Detect duplicate app/CLI Agent identity and prevent concurrent registration; verify conflict guidance is actionable and no second peer connects (Requirement: Agent 生命周期由当前登录用户控制).
- [ ] 3.3 Build overview and capability state from readiness, snapshots, provider health and timestamps; verify stale/offline/unknown states never appear online (Requirement: 桌面端状态来自真实观测; capability 状态和 Hub authorization 明确分层).

## 4. Provider and capability configuration

- [ ] 4.1 Add provider configuration and bounded local discovery; verify invalid command/path fields are rejected and discovered tools remain unpublished (Requirement: MCP provider 必须经过本地探测和显式审核映射).
- [ ] 4.2 Add review state, fixed operation mappings and schema/version fingerprint persistence; verify unreviewed tools and drifted schemas are disabled (Requirement: MCP provider 必须经过本地探测和显式审核映射).
- [ ] 4.3 Add capability/provider enable, disable, health and safe apply behavior; verify one provider failure does not withdraw unrelated providers (Requirement: MCP provider 必须经过本地探测和显式审核映射; capability 状态和 Hub authorization 明确分层).
- [ ] 4.4 Add clear local confirmation vs Hub authorization copy and state; verify local discovery/enable does not create or imply a remote grant (Requirement: capability 状态和 Hub authorization 明确分层).

## 5. SSH tunnel and web panel

- [ ] 5.1 Add optional OpenSSH tunnel lifecycle using user-managed keys/host aliases and host-key checks; verify no password persistence or host-key bypass (Requirement: SSH 隧道仅在 loopback 开放且通道状态独立).
- [ ] 5.2 Enforce `127.0.0.1` local binds and separately configure Agent/Web panel forwards; verify LAN/WAN connections are rejected and channel health is independent (Requirement: SSH 隧道仅在 loopback 开放且通道状态独立).
- [ ] 5.3 Add panel health check/open action and owned-process cleanup; verify app shutdown only stops its own SSH processes (Requirement: SSH 隧道仅在 loopback 开放且通道状态独立).

## 6. Startup, tray and diagnostics

- [ ] 6.1 Add current-user login startup and tray lifecycle controls; verify no Session 0 service is created and explicit exit stops only app-owned resources (Requirement: 登录启动和托盘尊重交互会话).
- [ ] 6.2 Add status timeline, local log access and actionable sanitized errors; verify secret/path-bearing messages are redacted (Requirement: 本机诊断可操作且敏感信息脱敏).
- [ ] 6.3 Add previewed diagnostic copy/export; verify no secret or raw MCP payload appears in the exported result (Requirement: 本机诊断可操作且敏感信息脱敏).

## 7. Verification and rollout

- [ ] 7.1 Extend the existing Windows Agent/Hub integration harness for valid startup, reconnect, readiness, snapshot update, provider isolation and stop; verify existing typed protocol and authorization behavior remains intact (Requirement: Agent 生命周期由当前登录用户控制; MCP provider 必须经过本地探测和显式审核映射).
- [ ] 7.2 Run the Renderer behavior suite with fake `LocalAgentControl` for success, offline, validation, save failure, schema drift and tunnel failures; verify the suite asserts user-visible behavior rather than component internals (Requirement: UI 行为通过本机控制契约验收).
- [ ] 7.3 Verify Windows packaged-app login, locked/sign-out session, safeStorage unavailable, legacy config migration rollback, duplicate CLI identity, loopback binds, app uninstall and CLI regression behavior (Requirement: 桌面端状态来自真实观测; Hub token 使用当前用户保护的秘密存储; 旧配置迁移具备原子性且保留 CLI 兼容; 登录启动和托盘尊重交互会话; SSH 隧道仅在 loopback 开放且通道状态独立).
