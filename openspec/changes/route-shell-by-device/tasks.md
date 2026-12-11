# Tasks

## 1. Shell 目标元数据与 Hub 路由

- [x] 1.1 按 `Shell execution requires an unambiguous Router target` 在 `dshEnv` 中读取并验证 `DSH_EXECUTION_DEVICE_ID`，保持它只作为路由元数据且不进入远程子进程环境；添加测试确认有效 ID 可解析、无效值被拒绝、子进程收不到该字段。
- [x] 1.2 按 `Shell work runs on the execution host` 为 Hub 增加按设备 ID 精确解析 shell peer 的能力，并校验认证连接、协议就绪、shell host role 和 bubblewrap readiness；添加至少两台 shell peer 的路由测试，证明命令目标不受连接顺序影响。
- [x] 1.3 按 `Shell execution requires an unambiguous Router target` 保留唯一合格设备时的无目标兼容行为，并在多台合格设备但未传目标、指定设备离线或不合格时失败关闭；添加覆盖这些分支且断言未向其他 peer 派发命令的测试。

## 2. 授权与审计设备身份

- [x] 2.1 按 `Scoped grants govern execution` 确保授权只使用 Hub 解析出的认证设备 ID；添加测试证明另一设备的 grant 不能授权当前目标设备。
- [x] 2.2 按 `Every execution is audited` 让执行决策、完成记录与实际 RPC 使用同一设备 ID；添加测试覆盖成功、拒绝和路由错误，并确认审计不泄露凭据。

## 3. Router 接入与文档

- [x] 3.1 在 Superagent Router 所属项目将合格设备清单提供给 Router；接受请求并创建 Ticket 时按意图选择唯一目标，将其 ID 持久绑定到 Ticket 的 Worker Session，并确保 Worker shell 请求通过受信任运行时写入 `dshEnv.DSH_EXECUTION_DEVICE_ID`；添加 Router/Worker 测试覆盖选择、绑定和传递。
- [x] 3.2 更新本仓库 README 与协议说明，记录目标字段、设备资格条件、单设备兼容和多设备无目标时的失败行为；按文档示例检查字段名与实现一致。
- [ ] 3.3 完成双设备端到端验证，分别让 Router 选择 WSL 与 Windows，并确认 hostname/命令结果来自所选设备；再验证目标离线时明确失败且另一设备没有收到命令。
