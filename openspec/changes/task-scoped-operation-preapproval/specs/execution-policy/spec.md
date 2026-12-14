# Spec Delta

## ADDED Requirements

### Requirement: Task grants can preapprove named typed operations

插件 SHALL 支持 `always` 模式的 task-scoped environment grant 为一个或多个 operation ID/version 声明逐次用户审批预授权。该预授权 SHALL 同时匹配已认证设备、provider、capability、taskId、operation ID 和 operation version。项目级 grant SHALL NOT 声明 operation 预授权。

#### Scenario: 精确匹配的 operation 使用任务预授权

- **WHEN** 当前任务存在有效的 `always` grant，且其中列有当前 operation ID/version
- **THEN** Hub 按该 grant 授权 operation
- **AND** 不再请求该 operation 的第二次 `user` 审批
- **AND** 普通 capability 授权和所有 invocation 检查仍生效。

#### Scenario: 未列入 grant 的 operation 仍需原审批

- **WHEN** operation 不在有效 task grant 的预授权列表中
- **THEN** Hub 按 manifest approval 和普通 environment grant 的原有规则处理。

#### Scenario: operation 版本变化

- **WHEN** 当前 manifest 的 operation version 与预授权版本不同
- **THEN** 预授权不匹配
- **AND** Hub 按当前 operation 的原审批规则处理。

#### Scenario: 更严格的匹配 grant 存在

- **WHEN** 同一调用还匹配 `ask`、`delegate` 或 `never` 等更严格 grant
- **THEN** operation 预授权不得降低该调用的有效限制。

#### Scenario: 预授权 grant 已撤销或过期

- **WHEN** 调用时 grant 已撤销或过期
- **THEN** 该 grant 不得跳过用户审批
- **AND** Hub 按剩余有效 grant 重新决策。

#### Scenario: 配置无效

- **WHEN** operation 预授权为空、重复、超过限制、格式无效，或被配置在非 `always`/非 task grant 上
- **THEN** Hub 拒绝该 grant 配置。

#### Scenario: 旧授权配置不含预授权字段

- **WHEN** Hub 读取原有的 environment grant
- **THEN** Hub 保持原有 approval 行为。

#### Scenario: Operation 仍要求本地确认

- **WHEN** operation 的 approval 类型为 `local`
- **THEN** 云端 task grant 不得替代执行设备本地确认。
