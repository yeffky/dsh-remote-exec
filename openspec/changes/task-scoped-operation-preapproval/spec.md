## Problem Statement

剪映任务调用已声明的 typed capability 时，Hub 会先检查设备、provider、capability 和任务授权。即使任务有 `always` 授权，manifest 标记为 `user` 的每个 operation 仍会再触发一次用户审批。Superagent 后台任务无法完成这类交互审批，因此已授权的任务也会停在审批环节。

## Solution

允许 `always` 模式的 task-scoped environment grant 为明确列出的 operation ID 和版本预先授权，跳过该 operation 的第二次逐次用户确认。每次调用仍须通过有效的设备、provider、capability、任务、能力快照、版本、操作限制、授权期限和审计检查。未列出的 operation 继续按其 manifest 审批要求处理。

## User Stories

1. As a Superagent operator, I want a task-scoped grant to authorize a named remote operation, so that background work can proceed without an interactive prompt.
2. As a Superagent operator, I want each preapproval to include an operation version, so that a changed operation requires a fresh decision.
3. As a Superagent operator, I want preapprovals bound to the authenticated device, provider, capability, and task, so that another device or task cannot reuse them.
4. As a Superagent operator, I want existing grants without operation preapprovals to keep their current behavior, so that this change does not silently widen old permissions.
5. As a Superagent operator, I want operations omitted from the preapproval list to retain their declared approval behavior, so that authorization remains explicit per operation.
6. As a Superagent operator, I want overlapping `ask` or `never` grants to keep the strictest result, so that a convenience grant cannot override a more restrictive rule.
7. As a Superagent operator, I want invalid, duplicate, empty, or project-scoped operation preapprovals rejected, so that only well-formed task authorizations are accepted.
8. As an execution device owner, I want local approval requirements to remain enforced on the device, so that a cloud grant cannot simulate physical confirmation.
9. As an execution device owner, I want the existing media-root, input-schema, and operation-limit checks to remain active, so that approval removal does not grant wider file access.
10. As an auditor, I want the invocation to record the matching grant and normal result, so that unattended execution remains reviewable.
11. As an operator, I want expired and revoked grants to stop authorizing operations, so that preapproval remains temporary and reversible.
12. As an operator, I want existing authorization files and configurations to load without migration, so that deployments can upgrade without rewriting old grants.

## Implementation Decisions

- Extend typed environment grants with an optional list of preapproved operation IDs and versions.
- Accept that list only on non-empty, `always`, task-scoped grants. Limit the list to 64 unique ID/version pairs.
- Evaluate preapproval using the same active grant set as capability authorization. A matching task preapproval may win a tie between equally permissive grants. A more restrictive matching grant continues to govern.
- Bypass the second `user` approval only when the active selected grant explicitly matches the operation ID and version. The ordinary environment grant must still authorize the invocation.
- Keep `local` approval on the execution device and keep capability snapshot, operation manifest, limits, input validation, revision checks, and audit behavior.
- Extend the Hub decision function and plugin configuration parser. Persisted grants without the new optional field retain their existing semantics.
- Keep the change within dsh-remote-exec. Do not modify Superagent's approval provider or automatically change production grants.

## Testing Decisions

- A good test exercises observable Hub behavior. A matching task grant should dispatch the exact operation without calling the user approval provider. An unlisted operation, changed version, expired grant, or stricter overlapping grant should not receive that bypass. Local approval should remain independent.
- Use the existing RemoteHub capability invocation seam and fake authenticated peer in the capability authorization integration tests. Cover parser and grant validation through the existing policy validation seam.
- Existing capability authorization integration cases are the prior art for grant precedence, persistence, and daemon invocation behavior.
- This spec records the test plan. No new tests are included in this implementation pass.

## Out of Scope

- Removing device authentication, environment grants, Shell authorization, local approval, or the daemon sandbox.
- Automatically preapproving every operation, every device, a whole project, or future tasks.
- Changing the Superagent core approval flow or retrying a previously failed video task.
- Deploying the updated plugin or writing a production authorization grant.

## Further Notes

The current Jianying manifest exposes `assets.list` version `1` and `draft.create-preview` version `1`, both marked `user`. A deployment can explicitly list either operation in a task-scoped grant. The independent `Stream ended without finish_reason` model error requires separate investigation. This spec is published as GitHub issue #6 with the `ready-for-agent` label.
