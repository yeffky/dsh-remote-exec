# Superagent Feishu MCP approvals

This integration patch adds a read-only MCP approval inbox to the existing loopback-only Superagent panel. The panel shows request scope, status, expiry, and a redacted lifecycle timeline. It never makes approval decisions. Approve and deny remain Feishu card actions handled by `dsh-remote-exec`'s configured bot-only WebSocket consumer.

Apply and build in the Superagent source checkout:

```sh
git apply --check /path/to/dsh-remote-exec/integrations/superagent-feishu-approval/superagent-feishu-approval.patch
git apply /path/to/dsh-remote-exec/integrations/superagent-feishu-approval/superagent-feishu-approval.patch
pnpm typecheck
pnpm build
```

For troubleshooting card actions, apply `callback-diagnostics.patch` after the main integration patch. It adds a redacted latest-callback result and reason to the approval response and panel. It omits card tokens, action nonces, and operator IDs.

The runtime reads `remoteExecHub.listMcpApprovals()`. Deploy the matching dsh-remote-exec Hub and Shell plugin build. Configure `feishuApprovalCli`, `feishuApprovalChatId`, `feishuApprovalApprovers`, and `feishuApprovalTtlMs` only on the main `dsh-remote-exec-shell` plugin. Do not set them in the worker preset, which would start duplicate event consumers.

See [`docs/015-feishu-mcp-approval.md`](../../docs/015-feishu-mcp-approval.md) for Feishu permissions, event subscription, operation, and rollback details.
