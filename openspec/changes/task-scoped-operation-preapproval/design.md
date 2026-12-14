# 设计

## 信任边界

Hub 根据已经认证的设备身份和 Worker 提供的 task context 解析 environment grant。新的预授权只匹配 taskId、deviceId、provider、capability、operation ID 和 operation version。Worker 仍不能提供任意权限决定，也不能跳过 Hub 的 capability grant。

## 决策顺序

1. 检查在线且协议就绪的设备和当前 capability snapshot。
2. 按当前策略解析 device/provider/capability/task grant，保留最严格模式。
3. 只有 `always` 的 task grant 明确包含当前 operation ID 和版本时，才跳过 manifest `user` 引起的第二次人工审批。
4. 检查 operation manifest、请求版本与限制，并继续执行输入校验、授权 revision 校验及审计。
5. `local` operation 仍由执行端要求本机确认。

## 故障行为

无匹配 grant、operation 未列入预授权、版本变化、grant 过期或撤销时，按原有审批或拒绝规则处理。更严格的匹配 grant 继续优先。无效 grant 配置在启动或策略更新时被拒绝。

## DSH Seam

最高层复用 RemoteHub 的 typed capability invocation seam。策略函数只返回当前调用的授权结果，Hub 在 dispatch 前完成剩余检查。无需新增路由、Superagent 服务或 Windows Agent 消息。

## 持久化

授权 JSON 为 grant 增加可选的 operation ID/version 数组。旧文件未包含该字段时按原语义加载。授权快照和更新接口复制嵌套数组，避免调用方修改内部策略。
