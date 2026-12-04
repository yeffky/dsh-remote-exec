# 设计：执行环境能力快照与 Worker 按需召回

## Context

当前仓库的执行边界如下：`ctx.shell` 由 `src/cloud/plugin-shell.ts` 替换为 `RemoteShellExecutor`，`ctx.subprocess` 保持在 Agent Loop 主机；`src/cloud/hub.ts` 管理一台带稳定 device ID 的 daemon peer；`src/daemon/daemon.ts` 通过 WebSocket 接收 `shellExec`/`workspaceExec` 并上报 `ready`、能力摘要、输出和退出事件；`src/shared/protocol.ts` 的协议版本为 5，ready 包含平台、pid、workRoot、sandbox 和限长环境摘要；`src/cloud/execution-policy.ts` 的持久 grant 以 device、repository 和 Shell capability 为范围。`test/shell.spec.ts` 已覆盖真实 daemon 的握手、路径翻译、执行、输出、超时和断开语义。

Superagent 的 Router/Worker 已在上层存在。本变更通过插件协议、Windows MCP daemon、手机 daemon 和其他 provider 为它们提供能力事实和结构化调用，不修改 Router/Worker 的双层职责。Router 需要一个小型环境摘要来选择 Assignment；Worker 需要按需读取详细能力；各 daemon 只执行调用并回报结果，不保存 Superagent Session 或全局任务状态。

公众号文章中的 Inline & Spill、事件驱动和 Watchdog 约束决定了能力信息不能以全量工具目录持续注入 Router。能力摘要随设备连接和变化事件更新。每个 snapshot 由报告它的 daemon 持有对应 manifest；Hub 保存不可变摘要快照，并按需从该 daemon 召回 manifest。Hub 可把经过校验的 manifest 缓存在 snapshot ID 下，但不得把新快照的 manifest 冒充旧快照内容。Worker 只读取当前步骤需要的能力。

## Goals

- 让 daemon 报告可验证、限长、无秘密的环境能力摘要和健康状态。
- 让 Hub 保存不可变 snapshot，并提供按能力读取详细 manifest 的服务。
- 为现有 Worker 提供在不改变 Router 角色的情况下按需召回能力并调用 typed operation 的契约。
- 保留现有 Shell、GitHub Ticket workspace、sandbox、审批、审计和 fail-closed 行为。
- 为没有 GitHub repository 的通用任务提供 task/project context，不从目录名猜测项目身份。
- 为 Windows MCP daemon、手机和硬件保留统一 provider seam。

## Non-Goals

- 不在本变更内修改 Superagent Router/Worker 的实现、提示词或 Trigger 语义；只实现它们消费的能力契约。
- Windows MCP daemon、手机 App、Artifact Store 和具体媒体业务按本计划后续阶段实现，不阻塞插件核心能力快照与 provider 协议。
- 不把原始 MCP `tools/list` 或 `tools/call` 暴露给云端；不允许任意脚本/命令作为通用 operation。
- 不通过能力 grant 放宽 daemon 本地沙箱、网络、凭据、系统设备或本地确认上限。
- 不替换 `ctx.subprocess` 或把文件系统 seam 在本变更内全面远程化。

## Decisions

### 1. 使用 capability snapshot，而不是把工具清单放进 Router

`ready` 携带 `EnvironmentSummary`、snapshot ID、digest、健康状态和过期时间。Hub 以 `(deviceId, snapshotId)` 保存不可变摘要快照。Worker 请求详细 manifest 时，Hub 先检查设备、snapshot、provider 和 capability 是否匹配，再通过该 Peer 向 daemon 召回；manifest 经字段、大小和 digest/version 一致性校验后才返回，可在同一 snapshot 下缓存。历史 manifest 缓存不能由后续 snapshot 覆盖。摘要有稳定排序和大小上限；多个底层工具可以由 provider adapter 合并成一个产品 capability，例如多个剪映 MCP method 合并为 `media.edit.jianying`。

这对应文章的长输入短输出 Router 和 Inline & Spill：Router 内联摘要，Worker 按需召回详细 schema，历史 manifest 留在外部存储。备选方案是把完整 PATH/MCP schema放入每个 Worker assignment，成本高且会暴露无关主机信息。

### 2. 能力声明、健康探测和授权分开

daemon 通过本地 manifest 和无副作用探针声明能力；Hub 保存声明并给出健康状态；execution-policy 决定本次任务是否可调用；daemon 在实际执行前再次校验本地硬上限。用户授权不能把 `desktop.interactive` 从 blocked 变成 ready，也不能让云端访问未挂载的路径。

这样能力发现不会成为权限升级入口，也符合文章第 8.4 节对云端 Agent Loop 失陷和提示词注入爆炸半径的警告。

### 3. 复用现有 Hub peer 和主动连接

不新增云端到设备的入站服务。能力摘要、更新和 typed invocation 都走现有 daemon 主动建立的认证 WebSocket。`Peer` 保存当前 environment summary、snapshot 和 provider 状态；断开时把能力标记为不可用，所有未完成请求 fail closed。

### 4. Shell 与 generic environment invocation 分开

现有 Shell 请求继续使用 `shellExec`/`workspaceExec`。GitHub Ticket 继续要求 repository、ticket、worktree 和 origin 校验。新增的 `environmentInvoke` 使用 `taskId`、`stepId`、可选 `projectId`、provider、capability/version、operation/version、snapshot ID、授权上下文、有效期、资源上限、幂等键和结构化输入；repository 可为空。二进制数据必须通过受控 artifact/reference 传递，不以内联任意字节或主机路径作为输入。不得通过一个虚构的 owner/name 把通用任务伪装成 GitHub workspace。

### 5. 协议升级采用显式版本和兼容模式

能力快照和 typed invocation 使用协议版本 5。当前默认行为是协议版本不匹配即拒绝连接。后续如需旧 daemon 过渡，必须由 Hub 配置显式启用 `shell-only` compatibility mode：旧 daemon 只能执行原有 Shell RPC，不能上报或调用 typed capability；默认仍是 `reject`。启用能力型任务的部署必须同时升级 Hub 和 daemon，并在 ready 中看到有效 snapshot。不得静默降级，也不得仅因旧 daemon 能认证就视为能力型 provider。

### 6. Worker 通过现有工具扩展点按需消费

插件和各执行 daemon 提供 `environment.capabilities`、`environment.status` 和 `environment.invoke` 的 provider contract；现有 Superagent Worker 通过既有扩展点消费这些契约，但本变更不改其源码。Router 不增加 Bash/MCP 工具，也不承担任务内部步骤拆分。能力调用的结果以事件/异步 invocation 回投 Worker，长任务由现有 Worker 后台机制和 Watchdog 观察。

协议里的 `EnvironmentInvokeParams` 固定包含 `invocationId`、`taskId`、`stepId`、可选 `projectId`、provider、capability/version、operation/version、snapshot ID、幂等键、过期时间、operation limits、授权上下文和 JSON/reference 输入。Hub 在发 RPC 前核对摘要与 manifest 的版本、状态、授权范围和有效期；daemon 在执行前再次核对本地注册表、硬限制和取消能力。异步结果通过 invocation ID 关联，不以“请求已发送”当作执行成功。

### 7. 能力 grant 与旧 Shell grant 分开兼容

旧 `ExecutionGrant.repository` 仍按原语义匹配 Shell。generic invocation 使用新增的 project/task/provider/capability scope，避免把现有持久 grant 直接改成可空 repository 而产生迁移歧义。授权决策 revision 放在 invocation 的 `ExecutionAuthorizationContext.revision`；grant scope 与任务 context 分开校验。策略解析返回统一 decision，但审计明确记录 scope kind、provider、capability/operation version、snapshot ID 和授权 revision。

### 8. 健康与连接状态分开

设备连接状态由 Hub 维护，能力健康由 provider manifest 维护。daemon 断连时 Hub 将设备视为 offline，不伪造新的 capability snapshot；尚未过期的历史 snapshot 只可用于审计和解释既有任务，不可用于新调用。`ready`、`degraded`、`blocked`、`unavailable`、`expired` 和 `unknown` 描述能力健康，不替代连接状态。

## Trust boundary

- 云端 Router/Worker 只能看到摘要和被请求的详细 manifest；不能读取端侧任意文件、环境变量值、窗口标题或 MCP 凭据。
- Hub 保存设备身份、快照和授权 revision；它不把 provider 的原始秘密转发给模型。
- daemon 看到 typed invocation 和受控输入引用，在本机重新验证 capability、配额、沙箱和本地确认。
- Windows MCP bridge 只在本机把已注册 operation 映射到原始 MCP；原始 MCP server 不接受来自云端的任意 method。
- capability manifest、MCP 输出和本地文件内容都视为不可信输入，不能改变 Router 的系统规则或授权结果。

## Failure behavior

| 情况 | 行为 |
| --- | --- |
| ready 缺少有效能力摘要 | 设备保留 Shell-only 或拒绝握手，不报告 typed capability |
| snapshot 过期/撤销 | Worker 重新读取最新摘要；当前步骤不自动继续 |
| provider 离线 | 新任务不分派；运行中调用返回环境断开，Watchdog 可请求恢复 |
| 本地探针失败 | capability 标记 degraded/unavailable，保留原因和时间 |
| operation 未注册 | Hub/daemon 启动前拒绝，不启动进程或 MCP |
| 授权不匹配 | 先记录 decision，再进入既有审批或拒绝，不能先联系 daemon |
| 旧 daemon 连接 | 默认拒绝；仅显式配置 `shell-only` compatibility mode 时可执行旧 Shell，不能选择为 generic provider |
| Worker 取消 | 发送可取消请求；设备清理临时状态并回报最终状态 |

## Test seams

- `src/shared/protocol.ts`：ready、capabilitiesUpdated、capabilityManifest、environmentInvoke、progress/result/cancel 的 schema 和版本拒绝。
- `src/cloud/hub.ts`：peer 快照、在线/离线投影、摘要大小校验、manifest 按需召回/缓存、snapshot 过期和 provider 路由。
- `src/daemon/capability-registry.ts`：provider 注册、无副作用探针、不可变 snapshot 和按 snapshot 读取 manifest。
- `src/daemon/daemon.ts`：本地 manifest 上报、授权 revision/快照校验、typed operation dispatch、断开和取消。
- `src/cloud/execution-policy.ts`：旧 repository grant、generic project/task grant、provider/capability scope 和严格审批顺序。
- 现有 `test/shell.spec.ts`：确保 Shell 执行、路径隔离、超时和断开行为不变；新增 `test/capabilities.spec.ts` 覆盖握手、更新、按需召回、未知 operation 和旧 daemon 兼容。

## Alternatives considered

- **让 Router 直接连接所有 MCP**：违反 Router 只分派、不执行的职责，并把复杂 schema 和凭据引入全局上下文。
- **把完整工具清单注入每个 Worker**：浪费上下文窗口，暴露无关主机信息，无法处理长期能力变化。
- **让 daemon 只报告 PATH 或软件名**：无法表达输入输出、审批、副作用和健康状态，Router 仍需猜测。
- **把通用任务强制挂到一个 GitHub 仓库**：污染 workspace 语义，导致非代码任务被错误拒绝或产生无意义的 clone/PR。
- **继续让模型拼 Bash/MCP 命令**：难以做 schema 校验、审计、幂等和能力最小授权。
