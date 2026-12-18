# Feishu MCP tool approvals

Dynamic MCP tools and typed device capability operations configured for user review are approved through an interactive Feishu card. The card is delivered to a configured group and its buttons are handled by the existing bot-only `lark-cli` WebSocket connection. The approval applies to one exact invocation, and a rejected, expired, stale, or undeliverable request is never sent to a device.

## Feishu app setup

1. In Feishu Open Platform, open the bot app used by Superagent.
2. Under **Permissions & Scopes**, enable `im:message` for sending and updating interactive messages, and `im:message:readonly` for reading the clicked card content.
3. Under **Events & Callbacks**, select the existing long-connection/WebSocket delivery mode and subscribe to `card.action.trigger`. Do not configure a public callback URL.
4. Publish the app version containing the new permissions and event subscription.
5. Add the bot to the approval group. Configure the group's `chat_id` and each approver's Feishu `open_id` in the main `dsh-remote-exec-shell` plugin configuration.
6. Point `feishuApprovalCli` to the bot-only `lark-cli` profile. The CLI must run with bot identity only, not a user identity.

The active configuration fields are:

```yaml
feishuApprovalCli: /opt/lark-bot
feishuApprovalChatId: oc_example
feishuApprovalApprovers:
  - ou_example
feishuApprovalTtlMs: 300000
```

Leave these fields unset to keep MCP approvals fail-closed. Do not add DSH credentials, MCP credentials, or environment secrets to the card or configuration's display fields.

## Request flow

1. The Hub creates a bounded approval request bound to invocation ID, device, task, target provider or MCP Server, capability operation or tool, catalog/snapshot version, schema/operation fingerprint, argument hash, and authorization revision.
2. The bot posts a Card 2.0 interactive message containing the device, task, target, operation, redacted argument-key summary, expiry, and one-time scope. Button values carry a random request nonce but no executable arguments or credentials.
3. The bot-only consumer receives `card.action.trigger` over its outbound WebSocket. It checks the event type and ID, timestamp, configured chat, allowlisted operator, request nonce, expiry, and bound invocation before making a terminal state transition.
4. The card is replaced with a terminal status. The Hub rechecks its authorization revision, catalog version, schema hash, and invocation fingerprint before calling the same device.
5. The local Superagent panel exposes a read-only approval history. Approve and deny actions remain on the Feishu card.

The approval store is process-local. A restart interrupts outstanding approvals and they fail closed. The WebSocket reconnects with backoff, and a later invocation creates a fresh approval request.

## Verification

- Confirm the `feishu` source and its bot-only CLI are healthy.
- Verify the `card.action.trigger` event appears as enabled in the app's event configuration.
- Trigger a dynamic MCP tool or typed device operation configured for `ask`. For Jianying, verify `dsh.jianying.local / media.edit.jianying / assets.inspect` produces a Feishu card before any device call.
- Test approval, rejection, expired card, a non-allowlisted user, and repeated clicks. Only the valid approval should allow the original operation on its exact device.
- Check the **MCP approvals** page for state and timeline. It does not expose arguments, credentials, or device paths.

If no card appears, check that the event subscription is in long-connection mode, the bot CLI is using the expected bot app, the app version is published, the bot is in the configured group, and the approver open_id matches the Feishu account that clicked.

## Deployment rollback

If the event consumer or approval UI prevents Superagent from becoming healthy, restore the saved `cordis.patch.yml` and Superagent `lib/` backup from the deployment backup directory, then restart the `superagent` profile. The previous versioned dsh-remote-exec plugin directory remains in place and can be selected by restoring its original path in `cordis.patch.yml`. Pending approvals are not migrated and fail closed during rollback.
