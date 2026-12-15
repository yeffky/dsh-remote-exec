# Tasks

## 1. MCP 设备通道与本地聚合

- [ ] 1.1 为设备 ready 握手增加可选 `mcp-tools-v1` feature 与 MCP 目录/调用/取消消息，并让 Hub 仅对已声明 feature 的设备开放新请求；为 v5 兼容和未声明 feature 的拒绝补充协议测试，运行 `pnpm test -- test/mcp-gateway.spec.ts` 及新增协议测试。
- [ ] 1.2 将 Windows 本地 MCP Server 配置拆分为多个稳定 `serverId` 的独立实例，分别管理启停、stdio 会话、工作目录与允许工具；为配置校验、单个 Server 崩溃隔离和清理补充测试，运行 `pnpm test -- test/windows-agent.spec.ts` 及新增配置测试。
- [ ] 1.3 实现按需聚合各启用 Server 的 `tools/list`，生成稳定命名空间、目录版本和 schema 指纹，并限制不可信工具描述和目录大小；为同名工具、Server 离线、路径/秘密脱敏和 schema 更新补充测试，运行新增 MCP 聚合器测试。
- [ ] 1.4 实现按目录映射转发 `tools/call` 与可取消调用，校验目录版本、参数 schema、超时、输出上限和断连清理；为未知工具、schema 漂移、超时、取消及不自动重放补充测试，运行 `pnpm test -- test/mcp-stdio.spec.ts test/mcp-gateway.spec.ts` 与新增隧道测试。

## 2. 云端授权、路由与 Worker 接入

- [ ] 2.1 在 `execution-policy` 增加按设备、Server、工具和 task/project 范围匹配的 MCP grant、审批与撤销检查；为精确匹配、缺少授权、错误设备、过期授权和本地策略交集补充测试，运行 `pnpm test -- test/device-routing.spec.ts` 及新增 MCP 授权测试。
- [ ] 2.2 在 Hub 暴露按设备列目录和调用工具的 API，并实现每次调用的限额、授权 revision、结构化结果、取消与脱敏审计；为在线能力协商、设备断连、拒绝和各终态审计补充测试，运行新增 Hub MCP 测试。
- [ ] 2.3 扩展 Ticket 级 `workerExecutionTools`，提供 MCP 兼容的 `tools/list` 与 `tools/call` 门面并路由至明确设备；为多设备目标、离线目标、目录刷新、授权等待和调用结果补充集成测试，运行 Worker 接入测试。

## 3. 本机配置与迁移

- [ ] 3.1 扩展桌面端 MCP 配置视图，允许增加、编辑、启停和移除多个 Server，分别配置工作目录与工具暴露清单，并通过本地加密存储保存凭据；为配置保存/重载、启停和秘密不出现在页面状态/API 回显补充测试，运行桌面端测试与 `node --check`。
- [ ] 3.2 将现有剪映 Provider 接入通用 MCP 聚合目录，验证素材列表与预览草稿工具可被发现并调用，同时保留旧 typed operation 兼容开关；增加真实配置结构样例和迁移说明，运行剪映 adapter、gateway 与 Worker 集成测试。
- [ ] 3.3 更新设备接入、MCP 配置、权限和回滚文档，说明仅代理 tools/list/tools/call、首期 stdio 范围及旧协议行为；按文档核对示例配置，并运行 `openspec validate aggregate-device-mcp-servers --strict`、`pnpm test` 与 `pnpm build`。
