# Superagent 执行环境能力上报方案

## 摘要

Superagent 已经具备 Router 与 Worker 的双层职责。Router 负责承接入口、维护全局连续性和分派任务；Worker 在隔离上下文中挂载完整执行工具并完成具体工作。执行环境扩展不应重新实现一套任务 Router，而应在现有双层架构旁增加“执行环境能力注册与召回”能力。

端侧 daemon 继续保持轻量和无会话状态，只负责连接云端、上报环境事实、执行已授权调用并返回结果。它在连接或能力变化时发布一个小型能力摘要，并将完整能力清单保存为可按需读取的版本化快照。Router 只读取摘要来判断任务是否有合适的执行环境；Worker 在接到 Assignment 后按 `snapshotId` 召回详细能力，再决定使用 WSL Shell、Windows MCP、手机 API 或其他适配器。

这样可以支持剪映 MCP，也可以支持未来的构建、浏览器、硬件、部署和手机能力，同时保留公众号原文强调的 Router 不执行、Worker 隔离执行、上下文按需召回和环境与计算解耦。

本文依据 Superagent 设计文章中关于 Router/Worker、事件驱动、Inline & Spill、计算与执行环境分离以及 Watchdog 的描述，并结合当前 `dsh-remote-exec` 协议提出落地方案。[文章收录版](https://pureskyblog.dpdns.org/posts/deepseek-super-agent/)在页面中注明其为公众号原文整理，官方原文链接见页面说明。

-----

## 1. 设计判断

### 1.1 不改变 Router 与 Worker 的职责

公众号原文明确把 Router 定义为常驻的全局协调点，强调它不直接执行具体任务；Worker 负责隔离上下文、挂载执行工具和推进单项工作。能力上报因此不能变成 Router 直接调用 Windows MCP 或 WSL Shell。

本方案的职责保持如下：

| 组件 | 新增职责 | 保持不变的职责 |
| --- | --- | --- |
| Router | 读取能力摘要，选择或创建合适的 Worker Assignment | 不执行 Shell、MCP 或设备动作 |
| Worker | 召回能力快照，选择具体工具并执行任务 | 继续在独立上下文中完成工作 |
| Cloud Hub | 保存设备连接、能力快照和健康状态 | 管理 daemon 连接与 RPC |
| 端侧 daemon | 探测和声明能力，执行已授权调用 | 不保存 Session，不拥有全局任务记忆 |
| MCP bridge | 把本地 MCP 工具转换为受控 Worker 工具 | 不让云端直接调用任意 MCP method |
| Watchdog | 监控能力失效和任务进展 | 不替代 Router 或 Worker 做业务执行 |

### 1.2 能力上报不是权限授予

能力上报回答“这个环境可能做什么”，授权规则回答“这个用户、项目和任务这次能不能做”。能力 manifest 不应包含 token、私钥、完整本地路径、隐含网络权限或其他可被模型利用的秘密。

能力声明也不能扩大执行器的硬限制。例如 Windows daemon 可以声明存在剪映 MCP，但 Windows bridge 仍可以因为桌面会话锁定、剪映未启动或本地用户未确认而拒绝执行。

-----

## 2. 与公众号架构的对应关系

### 2.1 Router 只消费摘要

文章把 Router 描述为长输入、短输出的常驻协调点，并通过批处理提高吞吐。完整的环境工具目录如果每次都进入 Router 上下文，会增加输入长度、混淆跨任务信息并削弱批处理收益。

因此 Router 只接收：

- 执行设备的稳定 ID、平台和在线状态；
- 能力分类、版本、可用操作和粗粒度限制；
- 能力快照 ID、更新时间和健康摘要；
- 用户配置的 prefer/allow/deny 规则；
- 与当前任务直接相关的输入输出类型。

Router 不接收完整 MCP schema、PATH 列表、窗口标题、用户目录清单或所有历史探测日志。

### 2.2 Worker 按需召回详细能力

文章提出 Inline & Spill 和链式召回，把近期高概率需要的信息内联，把完整信息留在上下文外并通过稳定 ID 按需读取。能力信息应使用同样的方式：

1. Assignment 中内联 `EnvironmentSummary` 和 `snapshotId`。
2. Worker 判断需要哪些能力后调用 `environment.capabilities`，只召回匹配 capability 的详细 schema。
3. 工具返回结果继续携带 `providerId`、`capabilityVersion` 和下一步需要的引用。
4. 完整 manifest、探测日志和历史版本留在 Hub 或 daemon 的 Spill 存储中。

### 2.3 能力变化是环境事件

文章将群聊、邮件、代码评审和 CI 结果统一看作 Trigger。执行环境的上线、离线、能力变更和健康恶化也应成为环境事件，但不应打断所有任务：

- 新设备上线：通知 Router 更新可用执行环境摘要。
- Windows MCP 新增剪映工具：发布 capability update，等待 Router 在下一次分派时使用。
- 当前任务依赖的能力失效：通知对应 Worker 和 Watchdog，进入恢复或人工决定。
- 与任务无关的能力变化：只更新 Registry，不生成用户消息。

同一个 Worker 已订阅的任务 Thread 仍走程序直通；能力变化只作为相关输入注入，不要求 Router 重新转发每条后续消息。

### 2.4 Watchdog 观察能力和进展

文章中的 Watchdog 不只检查进程是否存活，还判断 Worker 是否有实质进展、方向是否偏离。能力扩展后，Watchdog 还应检查：

- capability manifest 是否过期；
- provider 是否持续健康；
- Worker 使用的能力指纹是否仍然有效；
- 长任务是否停留在同一阶段；
- 设备是否重复报告成功但没有可验证输出。

Watchdog 只产生诊断和恢复事件，不绕过授权直接重新执行高影响操作。

-----

## 3. 能力信息模型

### 3.1 EnvironmentSummary

Router 和普通用户界面只需要小型摘要：

```ts
interface EnvironmentSummary {
  environmentId: string
  deviceId: string
  name: string
  platform: 'linux' | 'win32' | 'android' | 'darwin' | 'other'
  online: boolean
  lastSeenAt: string
  snapshotId: string
  capabilities: CapabilitySummary[]
  health: 'ready' | 'degraded' | 'blocked'
}

interface CapabilitySummary {
  capabilityId: string
  version: string
  operations: string[]
  inputKinds: string[]
  outputKinds: string[]
  approval: 'automatic' | 'review' | 'local'
  availability: 'ready' | 'degraded' | 'unavailable'
}
```

摘要必须有稳定排序和大小上限，避免一个设备注册数百个 MCP 工具后拖大 Router 上下文。相似操作可以合并为一个 capability，例如将多个剪映 MCP 方法归并为 `media.edit.jianying`，而不是把每个方法都展示给 Router。

### 3.2 CapabilityManifest

Worker 按需召回的详细清单包含：

```ts
interface CapabilityManifest {
  snapshotId: string
  providerId: string
  capabilityId: string
  version: string
  operations: OperationDescriptor[]
  constraints: ResourceConstraints
  sideEffects: string[]
  dataAccess: DataAccessDeclaration[]
  approval: ApprovalRequirement
  health: HealthReport
  reportedAt: string
  validUntil: string
  digest: string
}
```

`OperationDescriptor` 必须包含输入 schema、输出 schema、幂等性、可取消性、最大时长、最大输入输出和失败类别。MCP 的原始 schema 可以留在适配器内部，但交给 Worker 的调用 schema 必须经过过滤和命名空间转换。

### 3.3 三类能力

能力应区分来源，避免把静态安装信息和瞬时状态混在一起：

| 类型 | 示例 | 更新时机 |
| --- | --- | --- |
| 静态能力 | 已安装 Android SDK、剪映 MCP adapter、相机 API | 安装、配置或版本变化 |
| 动态能力 | 剪映当前运行、USB 设备已连接、剩余磁盘空间 | 心跳、健康探测或事件 |
| 任务能力 | 当前项目目录、已下载 artifact、当前用户已确认的窗口 | Assignment 创建或本地确认 |

Router 只用静态能力和动态摘要做初步选择；Worker 在执行前重新确认任务能力，避免使用过期的“工具存在”结论。

-----

## 4. 能力上报生命周期

### 4.1 注册与握手

daemon 连接 Hub 后发送：

1. 稳定 `deviceId`、平台、daemon 版本和协议版本；
2. `EnvironmentSummary`；
3. `snapshotId`、manifest digest 和有效期；
4. 能力探测时间、健康状态和本地授权模式；
5. 设备能处理的任务并发和传输配额。

Hub 校验设备身份、协议版本和摘要字段，保存快照并向 Router 投影一份不含秘密的摘要。daemon 不发送 Session、模型上下文或历史任务内容。

### 4.2 更新与撤销

能力变化使用单调版本或新 `snapshotId`，不能覆盖旧快照。以下情况必须发布新快照：

- MCP server、剪映、编译器或驱动版本变化；
- 本地能力授权变化；
- 设备从可用变为受限；
- 关键依赖缺失或健康探测失败；
- 用户注销桌面会话或拔出硬件设备。

运行中的 invocation 绑定原快照和授权 revision。新快照不会自动扩大运行中任务的权限；任务完成后，Router 决定是否重新规划后续步骤。

### 4.3 主动探测与声明

声明能力不能只依赖字符串匹配。daemon 可以使用安全探针验证：

- 程序版本和支持格式；
- MCP server 是否能完成无副作用的 list/health 调用；
- 剩余磁盘、内存和设备连接状态；
- 当前桌面会话是否满足 GUI 操作条件。

探针不得执行用户媒体处理、修改项目或读取敏感文件。探针失败时能力标记为 `degraded` 或 `unavailable`，而不是从 Registry 中静默删除。

-----

## 5. Router、Worker 和执行环境的交互

### 5.1 Router 的选择粒度

Router 不需要规划任务内部的每个 MCP 步骤。它只做三件事：

1. 根据 Trigger 和全局上下文判断是否创建或继续一个 Worker。
2. 选择一个能够提供初始能力的环境，并把 `environmentId`、摘要和快照 ID 交给 Worker。
3. 在环境不可用或任务超出 Worker 范围时重新分派、请求用户决定或结束任务。

Worker 在自己的上下文中读取详细 manifest，组合多个 operation，并向 Router 汇报阶段性结论。这样既保留 Router 的长输入短输出，也避免 Router 变成新的媒体、浏览器或硬件调度器。

### 5.2 Worker 的能力工具

Worker preset 增加一个受控的 `environment` 工具组：

- `environment.list`：查看当前任务允许使用的环境摘要；
- `environment.capabilities`：按 capabilityId 读取详细 schema；
- `environment.invoke`：提交已授权的结构化 operation；
- `environment.status`：读取任务进度、设备健康和当前阶段；
- `environment.cancel`：取消自己启动的可取消任务。

这些工具不接受任意 Shell、PowerShell、MCP method 或主机路径字段。现有 `tool-bash` 继续用于开发机 Shell，但能力型任务优先走明确的 `environment.invoke`，以便审计输入输出和副作用。

### 5.3 MCP 的位置

Windows MCP daemon 负责本地 MCP server 的发现和适配。Worker 看到的是 `media.edit.jianying`、`browser.automation` 或其他产品能力，而不是原始的 `jianying.export_project`。如果未来接入新的 MCP，只需要增加 adapter 和 manifest，不需要修改 Router 的核心分派逻辑。

### 5.4 GitHub 任务与通用任务并存

GitHub Ticket 继续通过现有 workspace context 运行，要求仓库和 Ticket 的原因是工作树隔离和 origin 校验。通用任务使用 `environmentId`、`taskId` 和任务目录；repository 可以为空。两种任务都由现有 Worker 执行，差异只在任务输入、环境摘要和可用工具。

-----

## 6. 当前协议的最小扩展

当前 `ready` 事件已经上报平台、工作根和沙箱状态。建议先扩展为摘要加快照，而不是一次加入所有执行 API：

```ts
interface ReadyParams {
  protocolVersion: number
  deviceId?: string
  platform: string
  pid: number
  workRoot: string
  sandbox: SandboxReport
  environment: EnvironmentSummary
}
```

新增事件和请求：

| 名称 | 方向 | 作用 |
| --- | --- | --- |
| `capabilitiesUpdated` | daemon → Hub | 发布新快照摘要 |
| `capabilitiesRevoked` | daemon → Hub | 标记快照或单项能力不可用 |
| `capabilitiesGet` | Hub → daemon | 按 capabilityId 读取详细 manifest |
| `environmentInvoke` | Hub → daemon | 执行一个已授权的 typed operation |
| `environmentProgress` | daemon → Hub | 回报进度、阶段和输出引用 |
| `environmentResult` | daemon → Hub | 返回结构化结果或 artifact 引用 |

协议必须绑定 `snapshotId`、授权 revision、任务 ID、步骤 ID、幂等键和过期时间。升级时先兼容旧 daemon：旧 daemon 可以继续提供 Shell 能力，但不能被 Router 当成支持新 capability 的环境。

-----

## 7. 用户规则与能力选择

用户设置页不需要维护一张“任务类型清单”，而应维护以下规则：

| 规则 | 示例 |
| --- | --- |
| `allow` | 允许 Windows 剪映能力处理视频 |
| `prefer` | 视频优先交给 Windows，代码优先交给 WSL |
| `deny` | 禁止手机读取相册、禁止 Windows 操作公共目录 |
| `approval` | 剪映导出自动执行，覆盖项目必须本地确认 |
| `delivery` | 结果默认发送手机，同时在飞书发封面 |

Router 只把规则当作决策输入，不把它们变成隐藏的任务分类。用户指定能力时，Router 应尽量使用该能力；如果能力离线或授权不足，应明确报告，而不是悄悄换成另一种工具。

-----

## 8. 与 Watchdog 和后台任务的结合

公众号原文将耗时工具改为异步 start/stop，并让完成结果作为新事件回投 Worker。能力型 invocation 应复用这一机制：

1. Worker 调用 `environment.invoke`，立即收到 `started` 和 `invocationId`。
2. daemon 在后台执行，持续发送阶段和健康状态。
3. Worker 可以继续处理其他输入，或调用 `environment.cancel`。
4. 完成、失败、设备掉线和能力撤销作为事件回投 Worker。
5. Watchdog 检查是否有实质进展，必要时停止无效任务或请求用户介入。

这比让 Router 等待剪辑、构建或设备操作完成更符合文章中的全双工交互设计。

-----

## 9. 安全边界

- 能力摘要视为端侧不可信输入，不能让 MCP 或本地文件内容改变 Router 的系统规则。
- 完整 manifest 只在 Worker 需要时召回，避免把本地软件清单、窗口标题和路径暴露给全局上下文。
- capability declaration、health probe、user authorization 和 OS sandbox 是四个独立判断。
- invocation 只允许声明过的 operation，不接受任意命令字符串。
- 能力版本变化时重新校验授权和输入输出 schema。
- 设备令牌、MCP 凭据、SSH 私钥和环境变量永远不进入 manifest、Worker 普通输出或飞书消息。
- 设备离线时，幂等低风险任务可以排队；需要本地确认或实时桌面会话的任务必须重新获取许可。

这部分直接回应文章第 8.4 节提出的风险：云端 Agent Loop 一旦受到提示词注入或服务端入侵，不能因为设备曾经声明过能力就获得所有端侧控制权。

-----

## 10. 实施顺序

### Phase 0：能力快照，不改变 Worker 工具

- 扩展 daemon `ready` 事件，加入小型 EnvironmentSummary。
- Hub 保存 snapshotId、digest、健康和过期时间。
- 客户端设备页展示平台、在线状态和能力摘要。
- Router 只读取摘要，不执行新动作。

### Phase 1：Worker 能力召回

- 增加 `environment.capabilities` 只读工具。
- Worker 可以按 capabilityId 召回详细 manifest。
- 为 WSL、Windows 和手机定义第一批稳定 capability ID。

### Phase 2：统一调用

- 增加 `environment.invoke` 和进度/结果事件。
- Windows daemon 接入 MCP adapter，先以剪映作为验证能力。
- WSL 媒体、构建和测试能力逐步迁移到 typed operation。

### Phase 3：开放任务和 Watchdog

- Router 支持无 GitHub 的通用 Assignment。
- 能力变化作为环境事件进入现有 Trigger/Worker 流程。
- Watchdog 监控能力漂移和任务进展。
- 手机作为 artifact、预览和本地确认能力提供者加入任务链。

-----

## 11. 验收标准

1. Router 和 Worker 的现有职责不变，Router 不新增 Bash 或 MCP 执行工具。
2. daemon 能上报能力摘要、快照 ID、健康状态和版本摘要。
3. Router 可以根据摘要选择合适的 Worker 执行环境。
4. Worker 能按需召回详细 capability schema，而不是接收全量工具清单。
5. Windows MCP 能力可通过 adapter 注册为稳定 capability，原始 MCP method 不暴露给 Router。
6. 用户指定的能力不会因为任务不属于固定类别而被拒绝。
7. GitHub Ticket workspace 和无仓库通用任务可以由同一套 Worker 机制处理。
8. 能力变化会更新快照并通知相关任务，不会无声扩大运行中任务权限。
9. 长任务使用异步 invocation，支持进度、取消、重试和 Watchdog 介入。
10. 每次调用都能追溯到能力快照、授权 revision、输入、输出和设备。

-----

## Dev Note

本文是执行环境能力上报与 Worker 扩展方案。它不改变 Superagent 已有 Router/Worker 双层架构，也不把能力发现做成新的业务 Router。下一步应先实现 Phase 0 和 Phase 1，验证能力快照、按需召回和旧 daemon 兼容，再接入 Windows MCP daemon 与具体工具。
