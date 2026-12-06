# 剪映 MCP 接入调研与设计

调研日期：2026-12-02

## 结论

CapCut 已公开面向 ChatGPT/Codex 的官方连接工作流，覆盖素材整理、可编辑初稿、字幕和时间线修改。官方安装说明指向一个 CapCut Codex 插件包，并要求在对应桌面宿主中安装和授权。公开资料没有提供可供任意 Agent Router 使用的通用剪映 MCP 地址、公共编辑 API 或稳定的工具 schema。因此，`dsh-remote-exec` 不能把该官方插件当成一个可直接连接的通用 MCP 服务。

本项目的接入建议是：在 Windows 用户会话中运行用户选择的本地剪映 MCP server，由现有 Windows Agent 的 stdio MCP bridge 启动它；通过本地固定配置，把少量工具映射成稳定的 `media.edit.jianying` capability operations。Hub 和 Router 只调用这些稳定 operation，不调用任意 MCP method。第一版以生成可编辑草稿并交付预览为主；最终导出或覆盖已有项目应单独授权。

这项设计是对 [`012-windows-daemon-adaptation-design.zh.md`](./012-windows-daemon-adaptation-design.zh.md) 中 MCP adapter 章节的具体化。它不要求修改 Superagent 或 DeepSeek Harness。

## 1. 官方与社区能力现状

### 1.1 CapCut 官方连接

CapCut 的官方页面将 CapCut × ChatGPT 描述为连接式创作流程：从提示词或上传素材开始，生成或整理素材、建立可编辑草稿、继续调整时间线、字幕和效果，再打开 CapCut 完成检查和导出。页面将 MCP 描述为该产品连接层，并强调用户继续审阅和控制最终结果。[CapCut × ChatGPT 官方介绍](https://www.capcut.com/tools/capcut-x-codex)

CapCut 的安装提示链接到官方 CDN 上的 CapCut Codex 插件安装说明。该安装说明面向 Codex Desktop 的 Windows/macOS 安装和授权；它不是公开的 server 地址或第三方客户端接入文档。[CapCut Codex 插件安装说明](https://sf16-sg.tiktokcdn.com/obj/eden-sg/962370eh7nupenuhbo/capcut_codex_plugin/SKILL.md)

因此需要区分两件事：

- **官方 CapCut × ChatGPT/Codex 工作流**：官方产品集成，按官方宿主、账号、地区和授权方式使用。
- **供 dsh-remote-exec 使用的 Windows MCP provider**：本地运行、由用户选择和配置的 server，具有自己的工具清单、版本兼容性和安全审查结果。

官方页面没有公开可验证的通用 endpoint、外部 OAuth client、完整 MCP schema 或供 Superagent/其他 Router 调用的开发者 API。除非 CapCut 后续发布这些接口，不应尝试复用官方插件的私有凭据、内部传输或宿主协议。官方页面提及 CapCut 品牌产品，实际目标是中国版剪映专业版还是国际版 CapCut，也要在目标 Windows 设备上核实。

### 1.2 社区 MCP 的实现路线

社区项目大体有两种方式：

| 路线 | 代表项目 | 能力与限制 | 接入判断 |
| --- | --- | --- | --- |
| 本机读取素材并生成/修改剪映草稿 | [jianying-ai-mcp](https://github.com/Xanthus-Sanslab/jianying-ai-mcp) | README 列出能力查询、视频观察、草稿生成、参考草稿复用和批量换料；`build_draft` 默认 `dry_run=true`，并声明正式发布不覆盖同名草稿。文档给出剪映专业版及依赖版本基线。 | 功能覆盖广，适合评估为首个候选；仍是社区项目，须审查代码、许可证、草稿加密处理和剪映版本兼容性。 |
| 将显式剪辑计划编译为可编辑草稿 | [jianying-draft-mcp](https://github.com/Angelo236/jianying-draft-mcp) | v0.1.1 使用 Apache-2.0，提供 stdio MCP 和第三方依赖说明；素材路径限定在配置根目录下，安装新草稿时拒绝覆盖已存在目录。明确不支持 GUI 控制或导出。 | 选为首期 adapter 目标，限制在草稿生成与本地剪映预览；Windows/剪映兼容仍须目标机验证。 |
| 广义剪映/CapCut 草稿操作与桌面自动化 | [jianying-local-mcp](https://github.com/Capricornus-joe/jianying-local-mcp) | README 描述镜头编排、字幕、关键帧等本地草稿能力；兼容说明指出 GUI 修改与其管理计划之间存在状态同步限制。 | 功能可作为候选调研，但要验证当前 Windows 支持、剪映版本、草稿同步和恢复语义。 |

这些项目不是剪映官方发布的 MCP。部分通过逆向草稿格式或本机组件生成工程文件；MCP server 能生成草稿不表示它能可靠控制 GUI、完成渲染或访问剪映云端资产。不能仅凭工具名或 README 将“编辑”“导出”宣称为已验证能力。

## 2. 接入目标和非目标

### 目标

- 让 Router 能发现 Windows 设备具有剪映草稿处理能力，并在用户允许时路由媒体任务。
- 素材、草稿和中间文件默认留在 Windows 本机；只将任务明确选择的结果登记为 artifact。
- 保留现有设备认证、WSS、能力快照、operation 授权、审计、取消和结果上报路径。
- 可替换不同的 MCP server，不让社区工具名变成云端协议的一部分。
- 初版输出可编辑草稿和预览；最终成片是否支持取决于实际 MCP server 的导出能力验收。

### 非目标

- 不把 CapCut 官方 Codex 插件的私有接口接入 Superagent。
- 不允许云端选择任意 MCP server、命令行、文件路径或 MCP method。
- 不通过能力发现自动授权新工具，也不把 `tools/list` 全量描述交给模型。
- 不默认上传源视频到云端，也不自动覆盖已有草稿、发布社交平台或安装软件。
- 不要求更改 Superagent Router/Worker；Router 只需使用当前已定义的 capability 驱动分派模型。

## 3. 目标组件与调用时序

```text
飞书用户
  │ 描述剪辑目标、素材和成片去向
  ▼
Superagent Router
  │ 按 media.edit.jianying 查询在线 capability 与授权
  │ 下发具名 operation + artifact 引用 + 限额
  ▼ WSS / 现有 Hub 协议
Windows Agent（当前登录用户会话）
  ├─ CapabilityRegistry：只公布本地配置的稳定 operation
  ├─ Jianying adapter：校验输入、路径、权限和 MCP 工具版本
  └─ MCP stdio client：连接本机选定的剪映 MCP server
         │ MCP JSON-RPC over stdio
         ▼
     剪映 MCP server → 剪映草稿/本地预览/导出文件
         │ 仅用户明确选择的产物
         ▼
     artifact service → 手机或飞书交付
```

1. Windows Agent 在登录会话启动后连接 Hub；本地 MCP provider 完成健康检查并刷新能力快照。
2. Router 发现 `media.edit.jianying`，核对设备在线状态、任务授权和 operation 清单。MCP 原始工具清单不参与云端路由。
3. Router 发送具名 operation，参数只含 task/artifact 引用和剪辑要求，不含 Windows 绝对路径或 MCP method。
4. Windows Agent 校验调用仍绑定当前 snapshot 和授权 revision，将 artifact 引用解析到本机受控暂存目录，再调用固定 MCP 工具。
5. 草稿先生成到任务专属 staging 区并执行结构校验。预览和草稿状态作为 artifact 或结构化结果返回。
6. 用户确认后，才执行需要确认的发布草稿、渲染/导出或覆盖动作。完成的文件经 Hub artifact 服务发送到目标手机；推送只负责提醒，仍需手机前台领取。

当前 [`src/daemon/mcp-stdio.ts`](../src/daemon/mcp-stdio.ts) 已提供本机 stdio MCP 启动、`initialize`、`tools/list`、`tools/call`、超时和进程终止；[`src/daemon/windows-agent.ts`](../src/daemon/windows-agent.ts) 已有本地 provider 配置和 `mcpTool` 到稳定 operation 的映射。接入剪映仍需选定并审查目标 server、落实每个 operation 的参数适配与本机素材/artifact 路径管理，并在目标机验证真实工具名及副作用。当前骨架不等于剪映能力已经可用。

## 4. Capability 与 operation 设计

Provider 以本机稳定 ID 标识，如 `dsh.windows.jianying`；能力 ID 使用 `media.edit.jianying`。建议逐步增加以下 operation，实际启用范围由 MCP server 的能力矩阵决定：

| operation | 输入/输出 | 副作用和授权建议 |
| --- | --- | --- |
| `project.inspect` | project reference → 项目摘要 | 只读；可按项目授权自动执行。不得返回用户目录或完整草稿原文。 |
| `source.analyze` | artifact references + 分析选项 → 时间戳摘要/剪辑建议 | 本机读素材；限制文件种类、大小、时长和总处理时间；远程模型/API 上传需单独的网络/数据授权。 |
| `draft.build` | 素材引用 + 明确编辑计划 → draft/preview artifact | 写入任务 staging；默认 dry-run 或只生成新草稿；不覆盖原草稿。 |
| `draft.publish` | staging draft ID → 剪映可见草稿 ID | 会写入剪映草稿目录；需按策略授权，首次或高影响操作要求用户确认。 |
| `timeline.export` | draft ID + 输出规格 → video artifact | 高 CPU/磁盘/时长副作用；逐任务限额，要求用户批准后开始。 |

operation 名称、输入 schema、输出 schema、`sideEffects`、approval 和 limits 写入本地固定 provider 配置及 capability manifest。各 community MCP 的 method 名称只出现在本机映射配置中；不要假设其名称一致，也不要在云端协议中使用 `mcpTool` 字段。

传入素材通过 artifact ID 或受限的工作区引用定位。Windows adapter 解析引用并校验规范化路径、扩展名、文件大小、哈希和任务授权；禁止 MCP 参数直接指定任意盘符路径、UNC 网络路径、符号链接目标或外部 URL。导出目标固定在 task staging，由 Agent 计算哈希并登记为 artifact。

## 5. MCP 工具登记与 schema 漂移

1. 管理员在本机配置 server 的绝对可执行文件、固定参数、工作目录、最小环境变量和 MCP 工具映射；这些值不能来自云端调用。
2. provider 首次启动时调用 `initialize` 和 `tools/list`，检查只读描述和工具名称；按本地配置检查依赖工具存在。`tools/list` 结果不得直接公布给云端。
3. 每个 operation 有本地输入校验器/映射函数，拒绝额外字段；不能把云端 JSON 原样透传给 MCP。tool 名称、输入 schema 摘要和 server 版本一起生成本地兼容指纹。
4. 工具消失、server 版本不兼容、schema 摘要变化或剪映版本变化时，将 provider 标成 `unavailable` 并拒绝新调用；用户检查配置并重新确认映射后再发布新 snapshot。
5. 未登记工具保持不可调用。扩展工具需要本地明确登记 operation、输入 schema、side effect、approval、limits 和 artifact 行为，然后才能出现在 manifest。

现有 `McpStdioClient.callTool()` 当前负责从配置的工具名发起调用，但不会替业务 operation 做细粒度字段映射或完整 schema 校验。因此剪映 adapter 必须在其上层实现这些校验，不应仅将工具名写入配置后就开放调用。

## 6. 权限、隐私与故障处理

- **分级授权**：发现能力只表示“设备声明可提供”；Hub 用户规则授权某 operation；本机确认控制剪映草稿写入、导出、覆盖等桌面副作用。任何一层拒绝都应在 MCP 调用前终止。
- **默认策略**：读取项目摘要和本地素材分析可由用户预先配置为自动；生成新草稿默认只写 staging；发布草稿和导出成片按任务确认；覆盖或删除草稿第一期不提供。
- **网络和隐私**：能力上报只发摘要，不发素材内容、草稿路径、账号信息、令牌或原始 MCP 文档。若候选 server 使用 ASR/LLM/在线素材服务，必须逐项披露本地文件是否离机、目的地和可关闭方式；默认关闭可选云端识别。
- **不可信输出**：MCP 文本、错误、工具描述和生成的字幕均是不可信数据；截断并脱敏日志，不将其拼进 Router 系统指令。媒体元数据不得成为可执行配置。
- **可恢复性**：每个 invocation 有任务级临时目录和 idempotency key。重新执行不得覆盖已存在的源工程；失败保留可诊断状态，过期后清理 staging。超时或取消后停止 MCP 子进程树，并将结果标为 outcome unknown，只有核验 artifact 后才能报成功。
- **交付一致性**：成片交付通过现有 artifact 记录和目标设备 ID 完成。推送、WebSocket 断开或手机离线不能使本地导出文件丢失，也不能让任务被误报完成。

## 7. 候选 MCP 选择流程

先在目标 Windows 设备上盘点剪映产品/版本、草稿目录、MCP server 运行环境和目标素材路径。当前实现固定以 `jianying-draft-mcp` v0.1.1（commit `bbdc5b2bf8bc7d9ac2ec3184770fcfd8c6976731`）为首期 provider，不在 Router 中开放通用 MCP 发现。目标机兼容性和本机工具 schema 尚待实际检查；没有这两项证据时保持 capability 不可用。不要根据 README 的功能列表判断 GUI 预览或真实剪映版本兼容已经通过。

候选验收至少记录：

1. 仓库 commit、许可证、依赖清单和本机启动命令；
2. MCP server 声明的实际 tool 名、`inputSchema`、返回内容类型和错误语义；
3. 剪映版本、草稿加密状态、项目落盘位置和重启后的打开结果；
4. 源工程是否被更改、同名工程处理、失败后的临时文件与恢复行为；
5. 文件是否会经第三方 API 上传、联网范围、凭据来源和禁用选项；
6. dry-run、取消、超时、重复调用、用户拒绝、剪映未运行、Windows 锁屏等情况。

在目标机审核与预览验收完成前，将 `media.edit.jianying` 标成不可用，不向 Router 声称能够自动导出成片。

## 8. 分阶段实施

### Phase 0：候选 server 技术验证

- 在 Windows 用户会话隔离安装固定版本的 MCP server，不连接云端、不处理私人素材。
- 记录完整 commit、剪映版本兼容性、真实工具列表/schema、草稿读写及离线数据行为。
- 产出经审查的最小 `project.inspect` 或 `draft.build` 配置；如果无只读操作，首个试点只在临时项目中执行 dry-run。

### Phase 1：本地 adapter

- 补齐具名 operation 的输入/输出 schema 验证、tool schema 指纹和版本漂移失效处理。
- 增加 task staging 与 artifact-reference 到本机路径的受限解析；配置中不允许任意网络路径。
- 先实现读取项目摘要或生成 dry-run 草稿，不启用 GUI 自动化或导出。

### Phase 2：Hub 路由与预览交付

- 使用现有 capability snapshot、manifest、grant 和 audit 路径；只将稳定 operation 提供给 Router。
- 用样例素材完成“飞书请求 → Windows MCP → 新草稿/预览 artifact → 手机前台接收”的端到端链路。
- 验证撤销授权、设备离线、schema 变化、MCP 超时和重复 invocation 均失败关闭。

### Phase 3：导出和桌面副作用

- 在真实剪映登录桌面确认草稿发布、导出、进度、取消和文件完整性。
- 为渲染任务增加资源配额、用户审批、本地确认、崩溃恢复和超时后的结果核验。
- 只有候选 server 明确支持且验收通过，才开放 `timeline.export`；删除或覆盖现有草稿不纳入第一版。

## 9. 验收标准

1. Windows 能报告稳定的 `media.edit.jianying` operation，但云端看不到原始 MCP 工具清单、描述、命令行、路径或凭据。
2. Router 使用具名 operation 调用；未知 MCP 工具、额外输入字段和 schema 漂移均在 MCP 副作用前被拒绝。
3. 用户能配置允许的素材根、operation、资源限额和确认级别；能力发现不改变授权。
4. 生成的草稿写入 task staging，不修改输入素材或源工程；相同调用重试不会覆盖既有结果。
5. 未经授权的上传、导出、覆盖和第三方 API 调用不会发生。
6. 成功结果具有可验证 artifact ID、长度和 SHA-256；手机收到的提醒不等于文件下载或交付成功。
7. 在目标 Windows/剪映版本上记录真实 MCP tool schema 和实际打开/导出验收结果；没有实测的能力保持 unavailable。

## 10. 资料

- [CapCut × ChatGPT 官方工作流介绍](https://www.capcut.com/tools/capcut-x-codex)
- [CapCut Codex 插件安装说明（官方 CDN）](https://sf16-sg.tiktokcdn.com/obj/eden-sg/962370eh7nupenuhbo/capcut_codex_plugin/SKILL.md)
- [jianying-ai-mcp README](https://github.com/Xanthus-Sanslab/jianying-ai-mcp)
- [jianying-draft-mcp README](https://github.com/Angelo236/jianying-draft-mcp)
- [jianying-local-mcp README](https://github.com/Capricornus-joe/jianying-local-mcp)

以上网页内容可能随地区、账号、客户端版本和项目维护状态变化；本方案把产品宣传与目标设备实测分开记录。
