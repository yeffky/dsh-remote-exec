# Design

## Context

See proposal.md for the motivation. Typed environment grants currently require a project or task scope; operation preapproval is only available on task-scoped grants. The Hub already receives the authenticated device identity, operation ID, operation version, and current task before dispatch. The live Superagent profile imports an absolute bundle path, and its shared runtime does not provide `web-push`; a top-level require of that optional dependency prevents the Hub module from loading even when UnifiedPush is disabled.

## Goals / Non-Goals

**Goals:**

- Let an operator persist separate device-scoped grants for eligible devices; each authorizes only explicitly named typed operations across tasks and sessions.
- Keep existing project/task grant behavior and the Hub's capability, manifest, revision, input, limits, and audit checks.

**Non-Goals:**

- Do not grant Shell access, change device routing, or alter the Jianying adapter's local path and draft validation.
- Do not introduce an approval UI or modify Superagent core.

## Decisions

- Represent the new resource scope with optional `scope: "device"`. A device grant has no project/task scope and requires `mode: "always"` plus a non-empty, unique operation ID/version list. Legacy project/task grants remain unchanged.
- Configure one grant per device. The router may select among devices with matching grants, while each grant remains bound to its exact authenticated device ID; there is no platform-wide wildcard.
- Match a device grant only when the authenticated device, provider, capability, operation ID, and operation version all match. This makes an omitted or future operation fall back to the ordinary policy rather than inheriting the device grant.
- Resolve all matching grants by the existing strictest-mode rule. A matching task/project `ask`, `delegate`, or `never` grant remains authoritative.
- Keep operation-level `user` approval metadata in the adapter. The Hub skips that second prompt only when the exact device operation grant matched; operation declarations and local confirmation remain enforced.
- Carry the scope through plugin configuration, authorization snapshots, and the durable authorization JSON. This uses the existing `execution_discover` / `execution_manifest` / `execution_invoke` seam; it adds no daemon protocol fields.
- Load `web-push` only when a registered push reminder is sent. This keeps the absolute-path cloud bundle loadable when the optional delivery feature is disabled, without changing how configured reminders are sent.
- Update the Worker integration guide with the two exact operation IDs and a sample policy. The deployer must supply the real device ID and expiry; no device identity is inferred from a sample.

## Risks / Trade-offs

- [A device grant can persist longer than a task grant] → Require explicit operation/version pairs, a finite expiry, revocation support, and preserve stricter task/project grants.
- [A future provider version may add a similarly named operation] → Operation version is part of the exact match; a changed version requires a policy update.
- [A sample device ID could authorize the wrong host if copied] → Use a placeholder and state that it must be replaced with the registered device ID.
- [UnifiedPush is enabled without its optional package installed] → The reminder failure is reported through the existing failure callback; Hub startup and typed capability invocation remain available.

## Migration Plan

1. Deploy the Hub/plugin code to the bundle path referenced by the active Superagent profile while keeping the device operation grant absent; behavior remains at the current approval policy.
2. Add a device-scoped grant for the registered Jianying device, `dsh.jianying.local` / `media.edit.jianying`, and only `assets.list@1` plus `draft.create-preview@1` to the authorization file. `dsh.jianying.local` is the capability provider ID advertised by the Windows Agent. `jianying-draft-mcp` names its local adapter and executable, not the Hub provider ID.
3. Restart/reload the service so it validates and loads the policy. Roll back by restoring the backed-up bundle and authorization file.
