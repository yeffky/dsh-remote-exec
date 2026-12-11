# Design

## Context

See proposal.md for motivation and specs/remote-execution/spec.md plus specs/execution-policy/spec.md for the behavior contract.

The current DSH seam is `ctx.shell`, backed by one `RemoteShellExecutor`. `RemoteHub.peer()` returns the first connected shell peer whose protocol and bubblewrap sandbox are ready. `listDevices()` already reports authenticated device IDs, roles, platforms, sandbox status, and typed capability summaries. `RemoteShellExecutor` selects a peer before authorization and passes that peer's ID into the authorization and audit context. The request's `dshEnv` is already treated as cloud-side metadata: `buildRemoteEnvironment()` removes `DSH_*` keys before constructing the child process environment.

## Goals / Non-Goals

**Goals:**

- Let the Superagent Router choose a target shell device when it accepts a request into a Ticket, then bind that target to the Ticket's Worker Session.
- Let Worker `ctx.shell` calls carry the Ticket's target as managed routing metadata; the Router remains focused on intent, task routing, and coordination.
- Keep device authorization, RPC destination, and audit identity consistent.
- Preserve current behavior when exactly one shell device is eligible; fail closed when a multi-device call lacks a target or its selected device becomes unavailable.

**Non-Goals:**

- Replace `ctx.subprocess` or route setup and session-restoration probes away from the agent loop.
- Route typed environment operations differently; they already carry an explicit `deviceId`.
- Introspect arbitrary packages or files on execution hosts, implement remote filesystem access, or make the Router ask the user to choose during normal multi-device routing.

## Decisions

1. **Choose at Ticket routing and carry the target as request-scoped DSH metadata.** The Superagent Router selects a device when it accepts a request and creates a Ticket, using the original request intent and eligible device inventory. The Ticket keeps that device ID for its Worker Session; each Worker `ctx.shell` call carries the ID as `dshEnv.DSH_EXECUTION_DEVICE_ID`. This fits the existing DSH request metadata path without treating the ID as a command argument or child environment variable. The remote executor reads the field before authorization; the existing `DSH_*` environment filter keeps it out of the remote process.

   Alternative considered: make the Router execute the Ticket's shell work itself. The Super-agent design assigns concrete work to Workers so the global Router remains responsive; a Ticket-level target preserves that division while keeping one `ctx.shell` contract.

2. **Make Hub resolution exact and eligibility-aware.** Add a target-aware peer lookup. A supplied ID must match one authenticated, connected, protocol-ready peer with `hostRole: shell` and an available bubblewrap sandbox. Without an ID, lookup may return a peer only when exactly one eligible shell peer exists; with multiple eligible peers it returns an ambiguity error. Typed-only and mobile peers are never shell fallbacks.

   Alternative considered: retain first-connected selection. Connection order is incidental and cannot express task intent, so it may run a command on the wrong machine.

3. **Resolve the peer before authorization and keep that identity immutable.** The resolved peer's authenticated `deviceId` is passed to the execution policy, the RPC is sent only over that peer's connection, and audit entries use the same ID. The caller-provided routing ID is a selection hint, not an authorization credential; the Hub's authenticated peer identity remains authoritative.

   Alternative considered: authorize first and select a peer afterward. That risks applying one device's grant to a command sent to another device.

4. **Do not substitute another host on failure.** If the selected device is offline, loses readiness, lacks the shell role, or is not sandbox-ready, the call fails before command execution with a target-specific error. A disconnection after dispatch settles the in-flight call as failed; the command is not retried on another host.

5. **Let the Router choose a Ticket's execution device.** At Ticket creation, the Router uses the request intent and device inventory, including stable ID, name, platform, host role, sandbox readiness, and advertised capability summaries. The chosen ID stays with that Ticket across its Worker turns and shell calls. The Hub enforces the chosen destination but does not reinterpret intent. Router selection is a Ticket-level dispatch decision, not a new decision for every shell command.

## Risks / Trade-offs

- [Device inventory may not describe a required toolchain] → Do not infer unreported package availability. Add operator-maintained routing labels or advertised environment facts if intent requires more detail than platform and role.
- [The selected device may disconnect between selection and RPC] → Resolve and call the same peer object, fail that request, and never retry on another device.
- [An older Router may omit the target while several hosts are connected] → Reject the request as ambiguous; keep implicit routing only for exactly one eligible shell peer.
- [A caller can name a device it is not authorized to use] → Treat `deviceId` only as routing metadata and evaluate grants against the authenticated peer's actual ID before any RPC.

## Migration Plan

1. Deploy the plugin's target-aware routing and policy binding while only one eligible shell device is enabled; verify legacy calls still use that single host.
2. Update the Superagent Router to inspect device inventory at Ticket acceptance, choose one target when multiple eligible hosts exist, persist it with the Ticket, and ensure its Worker shell calls set `dshEnv.DSH_EXECUTION_DEVICE_ID`.
3. Enable additional shell devices and verify selected-host execution, target-specific authorization, audit identity, and no-fallback failure behavior.
4. To roll back the Router integration, disable additional shell devices before reverting to an older plugin version; otherwise first-connected routing could execute on an unintended host.
