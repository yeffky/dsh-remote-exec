# 媒体任务与 Windows MCP 执行设备技术方案

## 摘要

本方案为 Superagent 增加不依赖 GitHub 的媒体任务能力。用户可以在飞书中提出“剪辑视频并发到手机”之类的请求，Superagent 通过评估规则接收任务，Router 将自然语言转换为结构化 MediaJob，再根据设备能力选择 WSL 媒体处理器或 Windows 侧 MCP daemon。剪辑结果以 artifact 保存、校验和交付，手机 App 只接收被授权的成片、预览图和任务状态。

媒体任务是通用能力驱动路由的第一个案例。所有任务的能力发现、provider 选择、开放任务模式和统一调用协议见[能力驱动的通用任务路由技术方案](008-capability-driven-task-routing.zh.md)。

该通用方案进一步按 Superagent 现有 Router/Worker 分工细化了能力快照、事件上报和 Worker 按需召回，见[Superagent 执行环境能力上报方案](009-superagent-environment-capability-reporting.zh.md)。

Windows MCP daemon 作为独立执行设备连接云端，不把剪映 GUI 控制放入 WSL Shell。它负责维护 Windows 桌面会话、调用本机剪映 MCP、收集导出文件并上传 artifact。云端只下发已授权的类型化媒体任务，不向模型或远程设备暴露任意 MCP 方法、Windows 路径或长期凭据。

-----

## 1. 目标与范围

### 1.1 目标

- 飞书消息可以创建没有 GitHub 仓库的媒体任务。
- GitHub 仓库可以作为可选项目上下文，但不要求提交代码、推送分支或创建 PR。
- 同一任务模型可以选择 WSL `ffmpeg`、Windows 剪映 MCP 或后续媒体服务。
- 成片、封面、预览图和报告都以 artifact 表示，支持哈希校验、断点续传、过期和撤销。
- 用户可以要求把成片发送到手机 App，也可以只在飞书中预览或下载。
- 长时间媒体任务显示排队、执行、导出、上传和交付状态，不把命令结束误报为成片可用。

### 1.2 非目标

- 不把手机、Windows MCP daemon 或剪映 MCP 变成任意远程 Shell。
- 不让模型直接调用任意 MCP server method、任意 Windows 程序或任意文件路径。
- 不要求每个媒体任务创建 GitHub Issue、分支或 Pull Request。
- 不在第一阶段实现手机端完整视频编辑器。
- 不把 Feishu 普通文本消息当作大文件存储；视频内容使用 artifact 传输。

-----

## 2. 总体架构

```mermaid
flowchart LR
  F[飞书消息] --> A[Superagent 评估规则]
  A --> R[Media Router]
  R --> J[MediaJob Coordinator]
  J --> W[WSL daemon\n类型化媒体处理]
  J --> X[Windows MCP daemon\n剪映 MCP 适配]
  W --> S[Artifact Store]
  X --> S
  S --> P[手机 App daemon]
  S --> L[飞书文件/图片消息]
  J --> H[Hub\n设备/授权/任务状态]
  H --> W
  H --> X
  H --> P
```

各组件职责保持分离：Superagent 负责消息接收、评估和会话；Media Router 负责意图和后端选择；Hub 负责设备连接、授权和任务状态；执行设备负责处理媒体；Artifact Store 负责文件内容；手机 App 和 Feishu adapter 负责展示和交付。

### 2.1 GitHub 的位置

MediaJob 的 `repository` 字段可为空。存在仓库时，它只能作为项目上下文、素材来源或脚本来源；任务是否提交代码由任务指令决定，MediaJob 本身不包含 Pull Request 语义。没有仓库时，任务使用独立的 `projectId`、`workspaceId` 或 `mediaJobId` 标识，不能把目录名伪装成 GitHub Ticket。

### 2.2 执行设备选择

Router 根据任务声明的后端偏好、设备 capability、在线状态、项目授权、输入格式、资源配额和预计时长选择设备。多个设备同样满足条件时，Router 请求用户选择，不按最近连接时间静默切换到另一台机器。

-----

## 3. 任务与 artifact 数据模型

### 3.1 MediaJob

建议定义以下字段：

| 字段 | 含义 |
| --- | --- |
| `mediaJobId` | 不透明的媒体任务 ID |
| `sessionId` | 创建任务的 DSH Session |
| `source` | `feishu`、`github`、`local-device` 或 `api` |
| `repository` | 可选的 GitHub `owner/name`，不作为必填项 |
| `projectId` | 不依赖 GitHub 的项目或素材空间 |
| `inputArtifactIds` | 输入视频、音频、图片和字幕 artifact |
| `operations` | 结构化剪辑步骤，不保存任意脚本 |
| `backend` | `auto`、`wsl-ffmpeg`、`jianying-mcp` 或指定设备 |
| `outputSpec` | 输出格式、分辨率、比例、编码和命名规则 |
| `targetDeviceId` | 可选的手机或其他交付设备 |
| `approval` | 风险级别、本地确认要求和批准引用 |
| `status` | 任务状态机当前状态 |
| `expiresAt` | 任务和输入输出的过期时间 |

`operations` 使用类型化结构，例如 `trim`、`concat`、`resize`、`subtitle`、`watermark`、`audio-mix`、`export`。每个操作都必须定义输入、输出、耗时上限、临时空间上限和允许的工具。模型不能通过 `operations` 拼接 shell、PowerShell 或 MCP 方法名。

### 3.2 ArtifactRef

建议沿用手机需求文档中的 ArtifactRef，并补充媒体字段：

| 字段 | 含义 |
| --- | --- |
| `artifactId` | 不透明 artifact ID |
| `mediaType` | `video`、`audio`、`image`、`subtitle`、`report` 或 `project` |
| `mime` | 经过白名单校验的 MIME 类型 |
| `sizeBytes` | 文件大小 |
| `sha256` | 完整内容哈希 |
| `durationMs` | 可选的媒体时长 |
| `width`、`height` | 可选的画面尺寸 |
| `ownerDeviceId` | 生成或登记 artifact 的设备 |
| `storageRef` | Artifact Store 的内部引用，不向模型暴露主机路径 |
| `expiresAt` | 内容清理时间 |

本地路径只能出现在执行设备审计中。Router、模型、Feishu 普通消息和手机 App 只接触 artifactId、文件名、摘要和短期下载会话。

-----

## 4. 用户请求到成片交付

### 4.1 任务接收

用户在飞书发送：

> 把刚才的视频剪成 30 秒竖屏，加上字幕，使用剪映处理，完成后发到我的手机。

评估规则判断该 Feishu 消息是否可以创建任务。通过后，Router 生成 MediaJob 草稿并补齐缺失信息。素材、时长、画幅、字幕来源或目标手机不明确时，任务进入 `awaiting-input`，而不是猜测输入文件或设备。

### 4.2 输入导入

Feishu 附件先进入 Artifact Store，开发机上的素材必须由 WSL daemon 显式登记。Router 不扫描执行主机目录，也不根据“最近文件”猜输入。每个输入 artifact 在任务开始前检查 MIME、大小、哈希、TTL 和授权范围。

### 4.3 后端选择

- 只需要裁剪、拼接、缩放、转码和抽取音频时，优先选择 WSL `ffmpeg`。
- 需要剪映模板、字幕样式、转场、配乐或剪映项目文件时，选择 Windows MCP daemon。
- 用户明确指定后端时，Router 检查该后端是否在线和具备所需 capability；不满足时报告不可用，不静默切换到另一个会改变结果的后端。

### 4.4 执行与导出

Coordinator 为 MediaJob 生成一次性任务令牌和执行上下文。设备只接收任务类型、artifact 下载会话、参数、配额和过期时间。执行设备实时回报阶段、百分比、日志摘要和错误分类。导出完成后，设备登记输出 artifact，Store 校验完整哈希，Coordinator 只有在 artifact 状态为 `available` 后才把任务标记为可交付。

### 4.5 手机交付

Router 为目标手机生成单设备、单 artifact、短期有效的下载会话。手机 App 下载并校验成片后回报 `received`，用户可以在 App 中预览、分享或按本地确认安装对应的 APK。视频文件默认不通过飞书文本传输；飞书可以收到封面、摘要和短期下载入口。

-----

## 5. Windows MCP daemon 设计

### 5.1 进程分层

Windows MCP daemon 建议拆成两个进程：

| 进程 | 运行位置 | 职责 |
| --- | --- | --- |
| `dsh-media-agent` | Windows 服务或用户级后台进程 | 连接云端 Hub、校验任务、传输 artifact、持久化状态 |
| `dsh-jianying-bridge` | 交互式用户桌面会话 | 连接本地剪映 MCP、调用 GUI 相关操作、读取导出结果 |

服务进程不应直接操作剪映窗口。Windows 服务通常运行在 Session 0，无法可靠访问用户桌面；需要 GUI 的工作通过受保护的本机 IPC（例如命名管道）交给交互式 bridge。用户注销、锁屏或剪映未启动时，bridge 应报告明确的 `desktop-unavailable`，不能假报任务成功。

### 5.2 云端连接

daemon 主动通过 WSS 连接 Hub，不开放 Windows 入站端口。设备注册使用独立的设备凭据，握手上报：

- 稳定 `deviceId`、平台、版本和桌面会话状态；
- `media.edit.jianying`、`media.export`、`artifact.upload` 等 capability；
- 支持的剪映版本、输入格式、输出格式、最大并发数和剩余磁盘空间；
- 当前是否要求本地确认。

Hub 只把已经通过授权的 MediaJob 发给具备对应 capability 的设备。设备能力变化、用户注销或 daemon 重启后，未开始的任务重新评估，不能长期复用旧的执行许可。

### 5.3 MCP 适配层

云端不直接把任意 MCP server 暴露给模型。Windows bridge 提供固定的本地适配器，将允许的 MCP 方法映射为产品任务：

| 产品任务 | 允许的本地操作 |
| --- | --- |
| `inspect-media` | 读取时长、编码、尺寸和音轨 |
| `create-jianying-project` | 创建临时项目并设置输入素材 |
| `apply-media-operations` | 应用裁剪、转场、字幕和配乐参数 |
| `export-media` | 导出到受控暂存目录 |
| `collect-project-report` | 返回导出状态和错误摘要 |

适配器必须拒绝未知方法、任意 GUI 坐标、任意 PowerShell、任意文件路径和未声明的网络访问。MCP 返回的文件先进入受控暂存目录，经过 MIME、大小和哈希校验后才登记为 artifact。

### 5.4 本地确认

纯媒体处理和导出可以按项目规则静默执行。以下动作默认进入 Windows 本地确认：覆盖用户已有项目、写入公共目录、访问摄像头或麦克风、导出到用户指定的外部应用、调用剪映之外的桌面自动化能力。飞书审批可以表达意图，但不能替代 Windows 桌面上的高风险确认。

### 5.5 任务恢复

每个本地 MCP 调用带 `mediaJobId`、步骤序号和幂等键。daemon 重启后读取本地任务状态：已导出的文件重新计算哈希并继续登记；未完成的 GUI 步骤标记为 `needs-reconciliation`，等待 bridge 检查剪映项目状态，不重复点击或重复导出。任务取消时撤销下载会话、清理临时文件并通知 Router。

-----

## 6. WSL 媒体后端

WSL 后端不需要 GitHub 仓库。它使用 `mediaJobId` 作为任务目录标识，并通过类型化媒体任务调用本地处理器。现有 `ShellExec` 继续服务开发机 Shell；媒体任务建议增加独立 RPC，避免把视频路径和导出逻辑塞入任意 Bash 字符串。

建议的 WSL 处理器能力包括：

- `inspect-media`：调用 `ffprobe` 生成结构化媒体信息。
- `trim-media`：按时间区间裁剪。
- `concat-media`：合并经过校验的同类媒体。
- `transcode-media`：按预设编码、尺寸和码率导出。
- `generate-preview`：生成封面、缩略图或低码率预览。
- `upload-artifact`：把受控输出登记到 Artifact Store。

处理器必须使用独立临时目录、CPU/内存/磁盘配额和最大时长。输出文件不能因为命令成功就自动成为可交付 artifact；必须经过完整写入、MIME 检查和哈希校验。

-----

## 7. 云端 Router 与协议扩展

### 7.1 设备和能力

现有设备模型需要从“Shell 执行设备”扩展为“能力声明设备”。建议增加：

```ts
type DeviceCapability =
  | 'shell.exec'
  | 'media.ffmpeg'
  | 'media.jianying'
  | 'artifact.upload'
  | 'artifact.download'
  | 'desktop.interactive'
  | 'phone.delivery'
```

`media.jianying` 只表示设备已注册剪映适配器，不表示可以调用任意 MCP 方法。每个 capability 还要声明输入 MIME、输出 MIME、最大文件、最大时长、网络需求和确认级别。

### 7.2 RPC 方法

在现有 Shell RPC 之外，建议增加以下消息：

| 方法 | 方向 | 作用 |
| --- | --- | --- |
| `mediaTaskStart` | 云端 → 设备 | 下发结构化 MediaJob 步骤 |
| `mediaTaskCancel` | 云端 → 设备 | 取消任务并清理临时文件 |
| `mediaProgress` | 设备 → 云端 | 回报阶段、百分比和可展示摘要 |
| `artifactUploadBegin` | 双向 | 创建分片上传会话 |
| `artifactUploadChunk` | 设备 → 云端 | 上传文件分片 |
| `artifactUploadComplete` | 设备 → 云端 | 提交大小和哈希进行校验 |
| `mediaResult` | 设备 → 云端 | 返回输出 artifactId 或结构化失败 |

所有方法都绑定 `mediaJobId`、设备 ID、授权 revision、过期时间和幂等键。设备端拒绝没有任务令牌、没有 capability 或超出配额的请求。

### 7.3 状态机

```text
created
  → awaiting-input
  → queued
  → dispatched
  → running
  → exporting
  → uploading
  → artifact-ready
  → delivering
  → delivered
```

终止状态包括 `failed`、`cancelled`、`expired`、`device-offline` 和 `needs-confirmation`。`running`、`exporting` 和 `uploading` 不能被简化成一个“命令运行中”状态，否则 Router 无法准确解释任务卡住的位置。

-----

## 8. 授权和安全

评估规则决定飞书消息是否可以创建 MediaJob；执行授权决定某台设备是否可以执行某一步；本地确认决定高风险动作是否继续。这三者必须分别记录。

建议授权至少绑定：

- `deviceId`；
- `projectId` 或可选 `repository`；
- capability；
- 输入和输出 MIME；
- 最大文件大小、最长时长和并发数；
- 允许的后端；
- 决策模式和过期时间。

默认允许查询状态、生成预览和接收已授权 artifact。覆盖文件、访问摄像头、调用桌面自动化、导出到公共目录和向手机发送大文件需要更高风险级别。任何授权都不能突破 Windows、WSL、Android 或 MCP 适配器自身的硬上限。

审计记录使用同一个 `mediaJobId` 串联评估、调度、设备执行、artifact 登记、手机接收和用户确认，但不记录设备令牌、下载签名、完整媒体内容或主机绝对路径。

-----

## 9. 分阶段实施

### Phase 0：任务协议和模型

- 定义 MediaJob、MediaOperation、ArtifactRef、DeviceCapability 和状态机。
- 将评估规则与 GitHub repository 解耦，允许 `repository` 为空。
- 增加非 GitHub 任务的项目和授权范围。
- 明确 Feishu 附件进入 Artifact Store 的流程。

### Phase 1：WSL 基础媒体后端

- 增加媒体任务目录、类型化 RPC 和 artifact 上传。
- 实现 `inspect-media`、`trim-media`、`transcode-media` 和预览生成。
- 从飞书创建 MediaJob，并把成片发送到手机 App。
- 完成取消、超时、断点续传、哈希校验和清理。

### Phase 2：Windows MCP daemon

- 实现 Windows 服务端连接、设备注册和 capability 上报。
- 实现交互式桌面 bridge 与本机剪映 MCP 适配。
- 支持导入素材、应用结构化剪辑步骤和导出成片。
- 增加桌面不可用、剪映版本不兼容和本地确认状态。

### Phase 3：Router 智能选择

- 根据用户意图和媒体需求选择 ffmpeg 或剪映 MCP。
- 支持指定后端、默认后端和后端不可用时的明确失败。
- 在飞书展示阶段进度、封面、成片和手机交付状态。

### Phase 4：媒体工作流扩展

- 字幕识别、配乐、模板和批量导出。
- 多 Windows 设备和设备组调度。
- GPU 媒体服务或云端渲染后端。
- 可选的项目文件回传和可恢复编辑会话。

-----

## 10. 验收标准

首个可用版本至少满足：

1. 飞书消息可以在没有 GitHub repository 的情况下创建 MediaJob。
2. 用户可以选择 WSL 后端或 Windows MCP 后端，Router 不把二者混为 Shell。
3. WSL 后端能够完成一次裁剪或转码并登记输出 artifact。
4. Windows bridge 能检测剪映桌面会话不可用，并返回明确状态。
5. 剪映 MCP 只允许白名单任务，不能从模型传入任意 MCP method 或 Windows 路径。
6. 输出成片经过大小、MIME 和 SHA-256 校验后才能进入交付状态。
7. 手机 App 能下载、校验并展示成片，飞书能收到封面和状态摘要。
8. 任务取消、设备掉线、导出失败和上传中断均可恢复或明确失败。
9. GitHub 任务继续支持现有 Ticket workspace 和 PR 流程，媒体任务不改变其语义。
10. 评估、授权、设备执行和交付都可以通过同一个 mediaJobId 审计。

-----

## 11. 需要提前确定的决策

- Artifact Store 继续由 Superagent Hub 中转，还是使用独立对象存储。
- Windows MCP daemon 以 Windows 服务加桌面 bridge 运行，还是先采用用户登录后的单进程原型。
- 剪映 MCP 的实际接口是本地 stdio、命名管道、HTTP 还是 WebSocket。
- Windows bridge 是否允许锁屏状态下处理；如果不能，是否需要任务开始前提醒用户解锁。
- 视频单文件大小、总缓存、最大时长、最大并发和导出超时。
- 剪辑任务是否默认自动发送到手机，还是先在飞书展示封面等待用户确认。
- 是否需要保存剪映项目文件，还是只保留最终成片和预览 artifact。

-----

## Dev Note

本文是媒体任务技术方案，不代表 MediaJob、Artifact Store、Windows MCP daemon 或剪映适配器已经实现。下一步应先把 Phase 0 拆成 OpenSpec，优先落地不依赖 GitHub 的任务上下文、artifact 协议和设备 capability，再接入 Windows 桌面 bridge。任何剪映 MCP 的具体方法、权限和文件语义都必须以实际 MCP server 的接口和运行环境验证结果为准。
