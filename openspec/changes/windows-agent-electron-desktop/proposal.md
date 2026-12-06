# Proposal

## Why

Windows Agent 已能在当前用户会话中作为 typed execution host 连接 Hub、登记本地 provider 并执行经授权的固定 operation，但配置仍依赖手工维护 JSON、命令行和计划任务。用户难以安全地配置设备凭据、理解 capability 是否真正在线、审核 MCP 工具或排查 provider 故障。现有原型确认需要一套本地可视化控制面。

## What Changes

- 增加 Windows Electron 桌面应用，管理本机 Agent 配置、生命周期、capability 和 MCP provider。
- 在 Electron 主进程和 Renderer 之间提供窄化、类型化的本机控制 API；Renderer 不获得任意文件、命令或 Node 能力。
- 以 Windows 用户保护的秘密存储保存 Hub token；沿用当前用户交互会话，不把 Agent 改成 Windows Service。
- 支持可选 SSH 本地端口转发，Agent 与 Web 面板通道分开显示、分别检查，监听仅限 `127.0.0.1`。
- 提供登录启动、托盘、脱敏本机诊断与实际连接/provider 状态。
- 明确本机 provider/本地确认与 Hub 设备/项目授权是不同策略层；桌面端不冒充 Hub 授权管理器。
- 保留现有命令行 Agent 配置和启动方式，定义桌面端迁移与并行运行的安全行为。

## User Stories

1. As a Windows Agent operator, I want to configure the Hub endpoint and device identity in a desktop screen, so that I do not have to hand-edit a JSON file.
2. As a Windows Agent operator, I want the device token to be masked and protected by my Windows user account, so that it is not exposed in the UI, logs, or exported diagnostics.
3. As a Windows Agent operator, I want to see whether the Agent is stopped, connecting, online, blocked, or stale, so that I can distinguish real service state from saved configuration.
4. As a Windows Agent operator, I want to start, stop, and restart the Agent from the desktop app, so that I can recover it without opening a terminal.
5. As a Windows Agent operator, I want an optional SSH tunnel bound only to loopback, so that the local Agent can reach a private Hub without exposing an inbound server port.
6. As a Windows Agent operator, I want the Web panel tunnel and Agent tunnel to have separate health states, so that an online Agent does not imply that the panel is reachable.
7. As a Windows Agent operator, I want to register an MCP executable with its local arguments and working directory, so that I can add a local capability provider through a guided flow.
8. As a Windows Agent operator, I want to inspect discovered MCP tools and schema fingerprints before enabling them, so that tool discovery does not silently grant remote access.
9. As a Windows Agent operator, I want to map reviewed tools to stable operation IDs, so that remote callers can use only the operations I selected.
10. As a Windows Agent operator, I want a changed or missing MCP schema to disable only the affected operation, so that an upstream update cannot silently expand the remote API.
11. As a Windows Agent operator, I want to enable, disable, and inspect each local capability, so that I can control what the Agent advertises to the Hub.
12. As a Windows Agent operator, I want one failing provider to leave unrelated providers available, so that a single local tool outage does not take down the whole host.
13. As a Windows Agent operator, I want the app to start in my interactive session and optionally remain in the tray, so that desktop-dependent capabilities remain usable without a Session 0 service.
14. As a Windows Agent operator, I want the app to identify an existing CLI Agent using the same device identity, so that two processes do not contend for one Hub identity.
15. As a Windows Agent operator, I want to distinguish local confirmation requirements from Hub grants, so that a local capability toggle is not mistaken for remote authorization.
16. As a Windows Agent operator, I want sanitized connection, provider, and invocation diagnostics, so that I can troubleshoot failures without copying secrets or raw MCP data.
17. As an existing CLI Agent user, I want the Electron app to import the old configuration safely while preserving CLI startup, so that I can adopt the UI without losing a working deployment.

## Capabilities

### New Capabilities

- `windows-agent-desktop`：在 Windows 当前用户桌面内安全配置、启停和监控 typed Agent 及其本机能力。

## Impact

- 增加独立的 Windows Electron 应用壳、主进程控制层、preload API 与 Renderer 设置界面。
- 复用现有 Windows Agent 配置校验、typed Hub 协议、能力注册、MCP stdio/provider adapter 和日志脱敏语义；必要时增加安全的配置/状态适配接口。
- 增加 Windows 用户数据和 token 加密存储、旧 JSON 配置迁移、登录启动/托盘、OpenSSH 隧道及本地面板健康检查。
- 不修改 Superagent Router、Worker、飞书接单、Hub grant 决策、现有 Shell daemon 协议或 Android 交付。
