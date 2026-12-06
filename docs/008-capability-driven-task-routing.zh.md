# 能力驱动的通用任务路由技术方案

## 摘要

Superagent 的 Router 不应按“GitHub 任务”“剪辑任务”或其他固定类别决定是否执行。它应先理解用户目标，再发现已注册执行环境声明的能力，最后根据用户授权、任务约束和设备状态选择一个或多个执行者。剪辑只是一个示例：如果 Windows 执行环境发现了剪映 MCP，Router 就可以把相关步骤派给该能力；如果 WSL 只有 `ffmpeg`，Router 就选择 WSL；如果手机提供相机、预览或安装能力，Router 就把相应步骤交给手机。

本方案的 Router/Worker 分工和能力上报方式以 Superagent 现有双层架构为前提；执行环境能力快照、Worker 按需召回和 daemon 协议扩展见[Superagent 执行环境能力上报方案](009-superagent-environment-capability-reporting.zh.md)。

Router 的职责是发现、规划、分派和汇总，不是维护一张封闭的任务类型清单。任务可以没有 GitHub 仓库，也可以不产生代码提交。系统只在能力不存在、授权未满足、平台硬限制、参数不完整或执行环境不健康时停止，并向用户说明具体原因。

-----

## 1. 设计目标

### 1.1 用户目标

- 用户可以直接描述目标，不必提前知道应该调用哪个 daemon、MCP 工具或 Shell 命令。
- 用户可以明确指定设备、能力、工具或结果去向；Router 必须尊重这些约束。
- 用户可以允许 Router 在已授权的执行环境中自动发现和组合能力。
- 同一目标可以跨多个设备完成，例如 WSL 构建、Windows 处理、手机预览。
- 任务完成后，Router 汇总结构化结果和 artifact，不把内部设备细节强行暴露给用户。

### 1.2 平台目标

- 能力来自设备和适配器的声明，不来自 Router 的硬编码猜测。
- MCP 只作为能力来源之一；云端使用统一的 capability 和 invocation 模型，不直接暴露任意 MCP method。
- GitHub 是可选的项目上下文，不是通用任务的前置条件。
- 能力变化、设备掉线、MCP 版本变化和授权变更都能触发重新规划。
- 每个步骤都能追溯到输入、能力提供者、授权决定、输出和失败原因。

-----

## 2. 核心分层

```mermaid
flowchart LR
  U[用户目标] --> I[Intent Resolver]
  I --> T[Task Plan]
  T --> C[Capability Registry]
  C --> P[Policy Resolver]
  P --> D[Task Dispatcher]
  D --> E1[WSL daemon]
  D --> E2[Windows MCP daemon]
  D --> E3[手机 daemon]
  E1 --> A[Artifact / Result]
  E2 --> A
  E3 --> A
  A --> R[Router 汇总与交付]
```

| 层 | 职责 | 不负责的事情 |
| --- | --- | --- |
| Intent Resolver | 从自然语言提取目标、输入、约束、输出和偏好 | 不直接选择某个 MCP 方法 |
| Task Planner | 把目标拆成依赖步骤和能力需求 | 不绕过授权或设备硬限制 |
| Capability Registry | 保存设备、MCP、工具和适配器的能力声明 | 不授予执行权限 |
| Policy Resolver | 合并用户、项目、设备和任务级规则 | 不修改执行器的 OS 隔离上限 |
| Task Dispatcher | 选择提供者、下发结构化调用、处理重试 | 不猜测未知路径或隐式切换设备 |
| Executor | 执行已授权步骤并回报结果 | 不改变任务目标或扩大 capability |
| Artifact/Delivery | 保存、校验和交付结果 | 不把未校验输出标记为完成 |

-----

## 3. 通用任务模型

### 3.1 TaskSpec

用户目标先转换为与后端无关的任务描述：

| 字段 | 含义 |
| --- | --- |
| `taskId` | 不透明任务 ID |
| `goal` | 用户目标的结构化摘要 |
| `inputs` | artifact、设备对象、文本参数或已授权资源 |
| `constraints` | 格式、时限、质量、成本、设备和隐私要求 |
| `outputs` | 文件、图片、报告、状态或外部动作 |
| `preferences` | 首选设备、首选工具、是否允许替代后端 |
| `approvalMode` | 自动、委托审核、用户确认或每步确认 |
| `context` | 可选 repository、projectId、ticketId、conversationId |
| `delivery` | 飞书、手机、开发机目录或其他目标 |

`context.repository` 可以为空。只有任务确实需要代码仓库时，Router 才要求 GitHub 上下文；代码任务是否提交 PR 由用户目标决定。

### 3.2 CapabilityRequirement

Planner 为每一步生成能力需求，而不是生成固定工具名：

```ts
interface CapabilityRequirement {
  id: string
  operation: string
  inputTypes: string[]
  outputTypes: string[]
  constraints: Record<string, string | number | boolean>
  sideEffects: string[]
  approval: 'automatic' | 'delegated' | 'user' | 'local'
}
```

例如“把视频做成竖屏并加字幕”可以得到 `media.transform`、`media.subtitle` 和 `media.export`，而不是固定成 `ffmpeg` 或 `jianying`。后续由 Registry 选择具体提供者。

-----

## 4. 能力发现

### 4.1 设备握手

每个 daemon 连接 Hub 时上报 capability manifest：

```ts
interface CapabilityDescriptor {
  capabilityId: string
  providerId: string
  version: string
  operations: string[]
  inputTypes: string[]
  outputTypes: string[]
  limits: Record<string, number | string>
  sideEffects: string[]
  approval: 'automatic' | 'delegated' | 'user' | 'local'
  availability: 'online' | 'degraded' | 'offline'
  health: string
  expiresAt: string
}
```

WSL daemon 可以声明 `shell.exec`、`filesystem.read`、`build.android`、`media.ffmpeg` 等能力。Windows MCP daemon 可以声明 `media.jianying`、`desktop.interactive`、`browser.automation` 或用户后续接入的其他能力。手机 daemon 可以声明 `artifact.receive`、`image.preview`、`camera.capture` 和 `apk.install`。

### 4.2 MCP 发现

Windows bridge 在本机发现剪映 MCP 或其他 MCP server 后，先读取 server 的工具清单和 schema，再转换为产品能力。发现过程只登记名称、版本、输入输出类型、权限和副作用；它不把原始工具描述直接交给模型。

MCP 工具必须通过适配器归一化：

```text
MCP tool: jianying.export_project
        ↓
Capability: media.export
Operation: export-project
        ↓
Task invocation: { projectId, outputSpec, artifactDestination }
```

未知 MCP method 可以显示为“已发现但未注册”，等待用户或管理员明确启用。发现不等于授权，授权也不等于工具可以访问任意文件。

### 4.3 WSL 工具发现

WSL 不应把所有 PATH 程序自动暴露为能力。daemon 使用受控 manifest 或探针声明版本、输入输出和配额，例如 `ffmpeg`、Android SDK、Gradle、图像处理器和测试工具。探针只读取版本和支持格式，不执行用户任务。

### 4.4 能力指纹与刷新

每次 manifest 包含版本、配置摘要和能力指纹。设备重启、MCP server 更新、剪映版本变化、权限变化或健康检查失败时，Hub 使旧指纹失效，Router 重新规划任务。运行中的任务继续使用已经签发的步骤令牌，但不能自动增加新能力。

-----

## 5. Router 的分派算法

Router 对每个任务步骤执行以下流程：

1. 解析目标和硬约束，保留用户指定的设备、工具、格式和结果去向。
2. 生成一个或多个 `CapabilityRequirement`。
3. 从 Registry 查询满足输入输出、版本、资源和副作用要求的提供者。
4. 合并用户、项目、设备和任务授权；未配置的能力进入默认审核流程，不被静默放行。
5. 按用户偏好、数据位置、隐私、延迟、成本、可靠性和剩余资源排序。
6. 为每个步骤生成带能力指纹、输入 artifact、配额、过期时间和幂等键的 invocation。
7. 执行步骤并根据结果决定继续、重试、改用已允许的替代提供者，或向用户说明阻塞原因。
8. 汇总结果并按 `delivery` 发送到飞书、手机或其他目标。

Router 只能在以下情况下停止：

- 没有提供者声明所需能力；
- 能力存在但输入、输出或资源限制不匹配；
- 用户明确禁止该设备、工具、网络或副作用；
- 需要的审批尚未完成；
- 提供者离线、健康检查失败或能力指纹已失效；
- 任务参数不足且无法安全推断；
- Android、Windows、WSL 或 MCP 的硬限制拒绝执行。

任务没有预先命名的类别本身不能成为拒绝理由。Router 可以创建新的任务计划，但每一步仍必须落到已发现且已授权的 capability 上。

### 5.1 提供者选择示例

| 用户目标 | 发现的能力 | 推荐分派 |
| --- | --- | --- |
| 构建 APK 并发送到手机 | WSL `build.android`、`artifact.upload`、手机 `artifact.receive` | WSL 构建，手机交付 |
| 剪辑视频并加剪映模板 | Windows `media.jianying`、`media.export` | Windows MCP daemon |
| 简单裁剪和转码 | WSL `media.ffmpeg` | WSL daemon |
| 预览生成的 PNG | WSL `image.preview` 或手机 `image.preview` | 选择数据位置更近的提供者 |
| 检查 Android 页面 | 手机 `screen.capture`、Windows/WSL 测试能力 | 按目标 App 和设备在线状态组合 |
| 部署服务 | WSL `network.https`、部署 CLI、审批能力 | 需要更高授权和明确目标 |

-----

## 6. “不屏蔽特意设置的任务”如何落地

用户可以在设备和项目设置中声明：允许某台设备发现哪些能力、允许哪些后端、允许哪些副作用、允许哪些输出去向。Router 必须优先遵守这些显式设置，不因为任务不属于默认类别而改投或拒绝。

建议提供三种范围：

| 范围 | 作用 |
| --- | --- |
| `allow` | 明确允许某 capability、设备或 MCP 适配器 |
| `prefer` | 在多个可用提供者中优先选择某设备或后端 |
| `deny` | 明确禁止某 capability、设备、数据源或副作用 |

未配置 `deny` 不代表可以越过执行器硬限制。用户可以允许“剪映 MCP 处理视频”，但不能借此允许 MCP 读取任意 Windows 目录；用户可以允许 WSL 构建，但不能借此绕过 Bubblewrap、网络白名单或本地凭据保护。

### 6.1 开放任务模式

可以增加 `open-task` 模式：用户只提供目标，Router 动态发现能力并规划步骤。开放任务仍需要：

- 所有步骤可追溯到 capability；
- 每一步输入输出都经过 schema 校验；
- 有副作用的步骤声明审批级别；
- 未知能力先进入发现或注册流程；
- 结果必须可取消、可审计和可恢复。

这使 Router 保持开放，同时避免把“开放任务”实现成任意 Shell 或任意 MCP 调用。

-----

## 7. 执行协议

### 7.1 统一调用

云端与设备之间使用统一的 `TaskInvocation`，设备内部再决定使用 Shell、MCP、原生 API 或本地服务：

```ts
interface TaskInvocation {
  taskId: string
  stepId: string
  providerId: string
  capabilityId: string
  capabilityVersion: string
  operation: string
  inputs: Record<string, string | number | boolean | string[]>
  outputSpec: Record<string, string | number | boolean>
  limits: { timeoutMs: number; maxBytes: number; maxTempBytes: number }
  authorizationRevision: number
  idempotencyKey: string
  expiresAt: string
}
```

设备不接受 `command`、`script`、`powershell` 或 `mcpMethod` 作为通用逃生字段。若确实需要新增操作，应新增带 schema 的 operation、适配器和 capability 版本。

### 7.2 Windows MCP daemon

Windows daemon 的本地分层为：

```text
Cloud Hub
  ↓ WSS
dsh-capability-agent
  ↓ named pipe / local IPC
dsh-mcp-bridge
  ↓ MCP stdio / local transport
Jianying MCP or other MCP server
```

`dsh-capability-agent` 负责云端认证、能力上报、artifact 传输和任务状态；`dsh-mcp-bridge` 负责 MCP schema 转换、白名单校验和交互式桌面会话。云端永远只看到归一化后的 capability，不直接与原始 MCP server 建立远程会话。

### 7.3 WSL daemon

WSL daemon 保留现有 Shell RPC，用于开发机任务；同时增加能力和任务 RPC。普通代码任务可以继续使用 GitHub Ticket workspace，通用任务使用 `taskId` 和受控任务目录。两种上下文必须在协议中显式区分，不能把通用任务伪装成 GitHub repository。

### 7.4 手机 daemon

手机以 capability provider 参与任务，可以接收 artifact、生成预览、采集用户确认后的图片或屏幕、执行系统安装流程。它不因为加入能力注册表就获得 Shell、任意文件访问或辅助功能控制。

-----

## 8. 失败、重试和替代后端

Router 需要区分四类失败：

| 类型 | 处理 |
| --- | --- |
| 参数失败 | 向用户询问缺失信息，不自动换后端 |
| 能力失败 | 查询 Registry 是否存在已授权替代提供者 |
| 执行失败 | 在同一 provider 上按幂等键重试，避免重复副作用 |
| 设备失败 | 标记设备状态，只有用户允许替代时才迁移到另一设备 |

替代后端可能改变结果。例如剪映模板和 ffmpeg 的字幕效果不同，Router 不能静默替换。替代前应说明变化，或在用户设置中预先声明“允许使用兼容后端”。

-----

## 9. 实施顺序

### Phase 0：能力模型

- 定义 CapabilityDescriptor、CapabilityRequirement、TaskSpec 和 TaskInvocation。
- 扩展设备握手，支持 manifest、能力指纹和健康状态。
- 将执行授权从仅 GitHub repository 范围扩展到 project、task 和 capability。

### Phase 1：通用任务协调器

- 支持无 GitHub 的 taskId、项目上下文和任务目录。
- 增加 capability registry、provider 选择和统一任务状态机。
- 先接入已有 WSL Shell 和 artifact 交付。

### Phase 2：Windows MCP daemon

- 实现 Windows 连接 agent、桌面 bridge 和 MCP capability 发现。
- 接入剪映 MCP 作为第一个外部能力提供者。
- 验证 GUI 会话、文件暂存、导出 artifact 和任务恢复。

### Phase 3：手机与多设备编排

- 手机注册 capability 并参与 artifact、预览和确认步骤。
- 支持跨设备任务链：构建、处理、预览、交付。
- 在客户端提供设备、能力、偏好和 deny 规则设置。

### Phase 4：开放能力生态

- 支持用户注册自定义 MCP adapter、脚本型能力或硬件 bridge。
- 提供能力版本、健康、配额和撤销管理。
- 支持能力组合模板，但模板仍输出可审计的 TaskInvocation。

-----

## 10. 验收标准

1. 飞书可以创建没有 GitHub repository 的开放任务。
2. Router 能从至少一个 WSL daemon、一个 Windows MCP daemon 和一个手机 daemon 读取 capability manifest。
3. 用户指定 Windows 剪映能力时，Router 能选择 Windows provider，而不是因为任务不是 GitHub 任务而拒绝。
4. 用户没有指定后端时，Router 能根据输入输出、设备状态和偏好选择合适 provider。
5. 未注册的 MCP method 不会直接暴露给模型或远程请求。
6. 用户明确允许的 capability 不会被固定任务类型清单拦截，但仍受设备硬限制和审批规则约束。
7. GitHub Ticket 任务继续使用原有 workspace 隔离和 PR 流程。
8. 跨设备任务的每一步都具有 capability、provider、授权 revision、输入和输出记录。
9. Provider 掉线、能力变化、任务取消和替代后端都能产生明确状态。
10. 成功只在最终结果 artifact 或外部动作收到可验证回执后报告。

-----

## 11. 待决策问题

- 用户是否允许开放任务自动发现新 capability，还是必须先在客户端注册后才能使用？
- 能力注册是否按个人、项目、设备组和单个任务分别授权？
- MCP server 的发现结果由 Windows daemon 管理，还是允许云端读取已过滤的工具清单？
- 是否允许 Router 在用户预先设置的 `prefer` 规则下自动切换后端？
- 能力提供者是否需要声明资源价格、预计耗时和隐私等级？
- 通用任务的 artifact 是否统一进入现有手机交付链路？

-----

## Dev Note

本文是通用能力驱动路由方案。媒体剪辑只是验证 Router 能力发现和多后端分派的第一个案例；Windows MCP daemon 后续可以注册更多能力。实现前应先完成 Phase 0 的类型、握手、授权和任务状态，再实现具体的剪映 adapter。能力发现不能自动扩大设备权限，未知 MCP 工具必须经过适配、授权和本地硬限制校验。
