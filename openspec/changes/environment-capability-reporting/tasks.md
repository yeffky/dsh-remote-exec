# 实施计划

> 本计划基于当前 `dsh-remote-exec` 的 Hub、daemon、Shell provider、授权和测试，不从零搭建 Router/Worker。方框只在实现与要求的验证都完成后勾选；部分完成项列在文末，不用勾选表示。

## Phase 0：协议与能力类型

- [x] 0.1 为 `Environment capabilities are reported as bounded summaries` 定义 `EnvironmentSummary`、`CapabilitySummary`、`CapabilityManifest`、`OperationDescriptor` 和 `CapabilitySnapshot` 类型；运行类型检查，确认字段不含秘密值和绝对路径。
- [x] 0.2 为 `The daemon reports a versioned environment summary` 扩展 `src/shared/protocol.ts` 的 ready schema、能力更新事件和新协议版本；增加摘要字段校验、大小上限和 digest 校验。
- [x] 0.3 为 `Typed environment operations use the authenticated device connection` 定义 `environmentInvoke`、进度、结果和取消消息；请求类型包含 task/step/project、provider、capability/operation 版本、snapshot、授权上下文、有效期、limits、幂等键和结构化输入。
- [ ] 0.4 为 `Shell work runs on the execution host` 保持现有 `shellExec`/`workspaceExec` 语义；运行现有 `test/shell.spec.ts`，确认协议扩展不改变 Shell、超时、输出、路径和断开行为。

## Phase 1：daemon 能力发现与快照

- [x] 1.1 为 `Execution environments report a bounded capability summary` 在 `src/daemon/capability-registry.ts` 增加本地 provider/capability 注册、稳定排序、大小上限和 digest 生成；不读取凭据值、用户 home 或任意文件清单，并补充无效声明测试。
- [x] 1.2 为 `Capability health is observable and fail-closed` 增加只读健康探针和 capability 状态；验证探针失败返回 degraded/unavailable，不执行用户任务或修改环境。
- [x] 1.3 为 `Capability snapshots are immutable and versioned` 实现 snapshot ID、单调 revision、有效期和能力更新事件；运行 daemon 重启、能力变化和过期测试。
- [ ] 1.4 为 `Capability declarations do not expand local hard limits` 在 typed invocation 前重新校验本地 sandbox、网络、凭据和本地确认上限；运行越权请求在进程/MCP 启动前拒绝的测试。

## Phase 2：Hub registry 与 Worker 读取 seam

- [x] 2.1 为 `Detailed capability manifests are recalled on demand` 在 `src/cloud/hub.ts` 保存 peer snapshot 和摘要投影；实现按 provider/capability 读取并校验详细 manifest、按 snapshot 缓存、过期和撤销错误。
- [ ] 2.2 为 `Capability health is observable and fail-closed` 更新在线/离线和健康状态；运行 peer 断开时新任务不可分派、进行中请求 fail-closed、旧 snapshot 不再报告 ready 的测试。
- [x] 2.3 为 `The daemon reports a versioned environment summary` 实现旧 daemon 的显式 Shell-only compatibility mode；运行协议版本不匹配、旧 ready 和新能力调用的兼容测试。
- [x] 2.4 为 `Detailed capability manifests are recalled on demand` 增加 Worker provider contract：`environment.list`、`environment.capabilities`、`environment.status` 和 `environment.invoke` 的请求/结果类型；不在 Router 上注册执行工具。
- [x] 2.5 更新 `src/cloud/plugin-hub.ts` 的设备和能力查询输出，保持 token、绝对路径、环境变量值和原始 MCP schema 不出现在 Host API。

## Phase 3：授权与通用任务上下文

- [x] 3.1 为 `Scoped grants govern execution` 增加独立的 capability/project/task grant 类型，保留旧 repository grant 的读取和匹配语义；运行迁移/校验测试覆盖空 repository、过期、撤销和范围不匹配。
- [x] 3.2 为 `No resource-scoped grant matches` 将 generic invocation 接入现有审批顺序；验证 decision 记录先于 daemon RPC，拒绝时 provider 未被联系。
- [ ] 3.3 为 `Every execution is audited` 扩展云端审计字段，记录 provider、capability、snapshot、operation、task/step、授权 revision、审批结果和输出引用；运行秘密、MCP 参数和绝对路径不落日志的测试。
- [ ] 3.4 为 `Generic tasks can use an environment without a GitHub repository` 增加 taskId/projectId 上下文与受控任务目录；运行无 repository 的调用成功、GitHub workspace 仍 origin 校验、目录不能互相穿越的测试。
- [x] 3.5 更新授权配置文档和客户端设置契约，区分 Shell repository grant 与 generic capability grant；不实现新的 Router 页面或替代现有设备设置页。

## Phase 4：typed provider 与 Windows MCP 接入契约

- [x] 4.1 为 `Providers expose typed operations instead of arbitrary commands` 定义 provider adapter 接口和 operation schema registry；实现一个只读环境信息示例 provider，验证输入、输出、幂等、取消和配额。
- [ ] 4.2 为 `A Worker invokes a registered MCP-backed operation` 定义 Windows MCP daemon 的 adapter contract：本地 `tools/list` 只在 bridge 内使用，云端仅接收归一化 capability 和 operation；加入 MCP method 未注册、桌面锁定和版本漂移 fixture。
- [ ] 4.3 为 `Capability health is observable and fail-closed` 定义 Windows provider 上报 `desktop.interactive`、MCP server health 和 capability digest 的字段；不实现 Windows daemon 进程或剪映业务。
- [ ] 4.4 为 `Typed environment operations use the authenticated device connection` 运行 provider 路由测试，确认 WSL、Windows 和未来手机 provider 可以共享同一 invocation seam，设备断开不会静默换机。

## Phase 5：执行设备与 provider 实现

- [ ] 5.1 为 `A Worker invokes a registered MCP-backed operation` 实现 Windows MCP daemon 的连接 agent、能力 manifest、MCP adapter 和交互式桌面 bridge；剪映作为第一个 provider，原始 MCP method 只在本地 bridge 内调用。
- [ ] 5.2 为 `Capability health is observable and fail-closed` 实现 Windows provider 的桌面会话、MCP server 健康、版本漂移、锁屏和掉线状态；运行能力更新、任务恢复和本地确认测试。
- [ ] 5.3 为 `Typed environment operations use the authenticated device connection` 实现手机 daemon 的 artifact、图片预览和本地确认 provider；运行手机离线、下载校验、撤销和交付回执测试。
- [ ] 5.4 为 `Generic tasks can use an environment without a GitHub repository` 实现 WSL/Windows/手机 provider 的统一 taskId/projectId 上下文；不修改 Superagent Router/Worker 源码，由现有 Worker 扩展点消费该契约。
- [ ] 5.5 为 `Typed environment operations use the authenticated device connection` 接入现有异步 invocation、进度、取消、结果回投和 Watchdog 观察机制；运行长任务、设备掉线、恢复和幂等重试测试。

## Phase 6：发布、迁移和文档

- [x] 6.1 为 `The daemon reports a versioned environment summary` 更新 README、部署配置和协议文档，说明 capability manifest、版本升级、Shell-only 兼容模式和回滚方法。
- [x] 6.2 为 `Every execution is audited` 更新审计字段、保留策略和诊断命令；运行从能力发现到 provider 结果的链路重建检查。
- [ ] 6.3 为 `Capability declarations do not expand local hard limits` 增加安全回归清单，覆盖提示词注入型 manifest、伪造 provider、过期 snapshot、越权路径、网络和凭据泄露。
- [ ] 6.4 运行插件、Windows daemon 和手机 provider 的 focused test、`pnpm typecheck`、`pnpm test`、`pnpm build` 和 `git diff --check`；记录 `openspec` CLI 未安装导致的 spec-validator 无法运行，并在 CI/开发机补齐后执行 OpenSpec 校验。

## 当前实现核对

截至 2026-11-24，协议 v5、能力快照与按需 manifest、generic task/project grants、Hub 审批和审计、typed invocation/进度/终态/取消、daemon 本地 operation 注册、资源限制和幂等缓存已有实现。本轮补齐了快照查询复制隔离、Hub revision 递增、v4 显式 Shell-only 兼容、本地确认拒绝、diagnostic code 防提示注入以及 generic grant 撤销/范围测试。`test/capabilities.spec.ts` 的 18 项通过；全套 Vitest 为 21 项通过、12 项 Shell 测试因 Windows 主机无法提供 Bubblewrap 而失败关闭。直接 TypeScript 检查与 production build 通过。`pnpm typecheck` 在自动安装依赖时因 registry `ECONNREFUSED` 和缺少 `D:\home` 路径失败；`openspec` CLI 未安装。

插件范围内仍未完成 Shell/Bubblewrap 验收、in-flight 断连测试、generic artifact/work-directory 引用和审计输出引用。Windows MCP/剪映 daemon、手机 app/provider、硬件适配器和真实设备验收需要对应执行端源码、服务与设备；本仓库未包含这些执行端。Superagent Router/Worker 源码保持未修改。未完成的项目继续保持未勾选。
