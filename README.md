# dsh-remote-exec

Run a DeepSeek Harness agent's shell work on the machine that holds the real
execution environment, while the agent loop stays in the cloud.

> **Status: basic Shell RPC was verified on a live Superagent deployment (2026-11-06); Ticket workspace coding was exercised in a live deployment on 2026-11-15, producing [camera-agent PR #11](https://github.com/yeffky/camera-agent/pull/11). Typed capability discovery and invocation have passing daemon integration coverage. The Windows typed Agent and Android delivery App are under implementation. Android background reminders are migrating from the Xiaomi prototype to UnifiedPush and self-hosted ntfy.** See the OpenSpec task list for acceptance status.

## Why

An agent that runs in the cloud normally has to bring the working environment
with it: clone the repository, install the toolchain, copy the credentials. That
fails for the environments people actually work in — uncommitted changes, private
SDKs, internal services, vendor toolchains pinned to one machine.

This plugin inverts the trade: the agent loop keeps the model, the policy, the
tickets and the session state; the execution host keeps the environment and runs
the commands.

## What it replaces

| DSH seam | This plugin | Stays local |
| --- | --- | --- |
| `ctx.shell` | remote (execution host) | |
| `ctx.subprocess` | | yes — setup and session restore depend on it |

Replacing `ctx.subprocess` instead breaks two control-plane paths; the measured
difference is in [`docs/001-architecture.md`](docs/001-architecture.md).

## Install and configure

```sh
pnpm install
pnpm build
```

Two profile entries are needed. The first owns the connection; the second swaps
the shell implementation:

```yaml
- id: remote-exec-hub
  name: dsh-remote-exec/hub
  config:
    port: 7777
    host: 0.0.0.0        # 0.0.0.0 only inside a container that maps the port
    devices:
      - id: personal-wsl
        name: Personal WSL
        token: <at least 32 random characters; unique to this device>
    compatibilityMode: reject # optional: shell-only accepts protocol v4 devices for Shell only
    authorization:
      grants: []
      environmentGrants: []
    authorizationFile: /var/lib/dsh-remote-exec/authorization.json
    auditDirectory: /var/lib/dsh-remote-exec/audit
    auditRetentionDays: 30
    network:
      allowedDomains: [github.com, registry.npmjs.org]

- id: bash-remote
  name: dsh-remote-exec
  config:
    cwd: /work
    requireWorkspaceContext: true # set for a dedicated Superagent profile
    timeoutMs: 5000
    maxTimeoutMs: 5000
    auditDirectory: /var/lib/dsh-remote-exec/audit
    auditRetentionDays: 30
```

The local shell implementation must be disabled, because a context holds only one
`ctx.shell`:

```yaml
- id: bash-sandbox
  disabled: true
```

## Start the execution host

```sh
node lib/daemon.js \
  --endpoint wss://<agent-loop-host>:7777 \
  --device-id personal-wsl \
  --token <same device-specific secret> \
  --work-root /opt/state/superagent/work
```

Terminate TLS at the public ingress, preserve the Authorization header, and
proxy WebSocket traffic to the Hub's private listener. Use plain ws:// only on
loopback or a trusted, isolated network; the device bearer token must not cross
an untrusted network without TLS. The daemon connects out, so the execution host
needs no inbound port and works behind NAT. Configure a stable `--device-id` and
a unique token of at least 32
characters on both sides. The Hub binds the token to that ID, rejects duplicate
online connections, and exposes only authenticated devices that completed the
versioned readiness handshake. Restarting the daemon preserves its ID.

### Shell device routing

When multiple shell devices are connected, the Superagent Router chooses one
eligible device when it accepts a request into a Ticket, using the request intent
and available device inventory. The Ticket keeps that target for its Worker turns;
the Worker runtime attaches its authenticated device ID as request metadata:

```ts
await ctx.shell({ command: 'hostname', dshEnv: { DSH_EXECUTION_DEVICE_ID: ticket.execution.deviceId } })
```

A shell device is eligible only when it is authenticated and online, has completed
the current protocol handshake, reports the `shell` role, and reports an available
`bubblewrap` sandbox. A single eligible device remains the implicit target for
older callers. With multiple eligible devices, a missing target is rejected as
ambiguous. A named device that is offline or ineligible is rejected; the Hub never
substitutes another device. The routing field is cloud-side metadata and is
stripped before the remote child process environment is constructed.

The Hub sends an empty WebSocket ping to each active peer every 15 seconds. If
the peer misses a pong for one heartbeat interval, the Hub terminates the stale
socket and removes the peer through the normal close path. A clean client close
removes the peer immediately; a half-open network connection can take about
15–30 seconds to expire. This heartbeat detects dead sockets and does not
replace a healthy connection that is actively using the same device ID.

The capability-aware handshake is protocol version 5. Existing protocol v5
devices without `hostRole` remain Shell hosts. A device credential may declare
`hostRole: "typed"` or `hostRole: "mobile"`; the Hub checks the reported role
against that credential. Typed-only hosts omit `sandbox` and `workRoot`, cannot
be selected for Shell execution, and cannot receive Shell RPC methods. A daemon also reports a
bounded, digest-verified environment summary and snapshot ID. Hub accepts the
summary only after validating its size and secret-free fields; an invalid
summary closes the connection. Update the Hub and daemon together when enabling
typed capability providers. Existing Shell RPC remains the execution path for
commands and GitHub workspaces.
The default `compatibilityMode: reject` refuses protocol v4 daemons. Set
`compatibilityMode: shell-only` only for a staged migration; those devices can
run the existing Shell RPC and never appear as typed capability providers.

## Typed environment operations

The Hub service exposes `listDevices()`, `listCapabilities(deviceId?)`,
`capabilitySnapshot(deviceId, snapshotId?)`, `getCapabilityManifest(...)`, and
`invokeEnvironment(...)`. A Worker integration can use the summary for routing,
recall one capability manifest, then invoke a named operation on the exact device
and snapshot. Invocations carry task/step context, versions, limits, expiry and an
idempotency key. Progress and the terminal result return asynchronously over the
same authenticated connection. Cancellation is sent to the same daemon and is
honored only when the operation declares itself cancellable. The daemon keeps up
to 256 recent idempotency results in memory; a daemon restart clears that cache,
so this is not a durable exactly-once guarantee.

Generic grants are separate from Shell repository grants. Each
`environmentGrants` entry names a device, provider, capability, and exactly one
of `projectId` or `taskId`, plus a mode and expiry. `always` allows that scope;
`delegate` uses DSH Auto Review when available and otherwise asks the user;
`ask` requests one-time user approval; `never` denies. A missing grant defaults
to `ask`. Operation manifests can require user approval for each invocation or
local device approval. A local approval operation is refused unless its local
provider adapter supplies that check. None of these grants changes daemon
sandbox, network, credential, filesystem, or device limits.

An `always` task grant may also include `preapprovedOperations`, a list of exact
operation ID/version pairs. This skips the extra per-operation user prompt only
for those operations in that task. The grant still needs to match the authenticated
device, provider, and capability, and all normal invocation and local approval
checks remain active. Project grants cannot use this field. For example:

```json
{
  "id": "jianying-task-grant",
  "deviceId": "windows-main",
  "provider": "dsh.jianying.local",
  "capability": "media.edit.jianying",
  "taskId": "<task-id>",
  "mode": "always",
  "preapprovedOperations": [
    { "id": "assets.list", "version": "1" },
    { "id": "draft.create-preview", "version": "1" }
  ],
  "expiresAt": "<expiry-time>"
}
```

The bundled `dsh-remote-exec.local/environment.info/system.describe` operation is
a read-only protocol example that reports platform and sandbox state. Existing
Shell remains on `ctx.shell` and `shellExec`/`workspaceExec`; no arbitrary command
or raw MCP method is accepted by `environment.invoke`. The Hub supports typed-only
host roles and a configurable durable artifact delivery API. The Windows Agent
and Android App source are in this repository. The Windows Jianying MCP operation
map still needs the actual MCP server and tool names from the target PC. Android
background reminders use UnifiedPush and require the Hub's Web Push configuration
plus an installed distributor; see the platform setup guides.

To enable private artifact storage, configure `delivery.directory`; the Hub then
serves authenticated mobile inbox, claim, state, and artifact endpoints under
`/api/v1`. `RemoteExecHub.createDelivery()` creates a delivery only for an
explicitly selected mobile device with a current `always` environment grant.
Claims recheck the authorization revision and return a short-lived grant bound to
that device and artifact. Downloads require both the device bearer credential and
the one-use `X-DSH-Artifact-Grant` header. Keep the configured directory on a
private persistent volume and terminate TLS at the public ingress.
Set `delivery.createEnabled: false` to stop new records during rollback while
leaving saved deliveries readable and cancellable. UnifiedPush reminders are separately
gated by `delivery.unifiedPush.enabled` and do not change delivery state.
For self-hosted ntfy reminders, configure the Web Push sender and encrypted
registration store explicitly:

```yaml
delivery:
  directory: /var/lib/dsh-remote-exec/deliveries
  unifiedPush:
    enabled: true
    serverUrl: https://ntfy.example.com
    subject: mailto:admin@example.com
    vapidPublicKey: <public-key>
    vapidPrivateKey: <private-key>
    atRestKey: <base64-encoded-32-byte-key>
    allowedPrivateAddresses: []
```

Keep the VAPID private key and at-rest key outside the repository. Configure the
matching VAPID public key in the Android `unifiedpush` flavor. Private push-server
addresses must be listed as exact IP addresses.

An external daemon can reuse `CapabilityRegistry` and its `LocalCapabilityProvider`
types from `dsh-remote-exec/providers`, and the canonical wire types from
`dsh-remote-exec/protocol`. The registry accepts only operations with a declared
manifest and local handler; an operation marked `approval: 'local'` also needs an
explicit local authorization callback. External daemons still own their process,
MCP and desktop-session lifecycle and must follow protocol v5 over the authenticated
WebSocket.

Set `auditDirectory` on the Hub entry to retain typed invocation decisions and
outcomes. Records include task/step, provider/capability/operation versions,
snapshot, authorization revision, decision, status and duration. They exclude
operation input and output; path-like and credential-like failure text is
redacted. This option shares the JSONL journal format with Shell records.

The Hub keeps the authorization document with an optimistic-concurrency
revision. A grant names one device, one `owner/name` repository, supported
capabilities (`workspace-read`, `workspace-write`, `process`, `network`, or
`device`), a decision mode, and an expiry. Legacy grants without a mode retain
their former `always` behavior. Overlapping grants use the strictest matching
mode; without a matching grant, execution requires user approval. An `always`
grant runs silently. `delegate`
uses DSH Auto Review when the current session has that preset; otherwise it
escalates to user approval. `ask` always requests user approval. A physical
`device` capability is refused until a device-local confirmation provider
exists. Rules can be replaced through the Host Remote API without changing
daemon sandbox limits. A policy or sandbox refusal returns a Shell result with
exit code `126`; daemon disconnection and request timeouts remain execution
infrastructure failures.
Set `authorizationFile` in the Hub entry to a private JSON path when rules must
survive a Hub restart. Updates use a temporary file with mode `0600` before an
atomic rename and persist the monotonic revision with the rules, so stale Client
forms still conflict after a Hub restart. Older files without a revision load
as revision zero; leave the path empty only for ephemeral development deployments.

The daemon writes command activity to its service log. On a systemd host, follow
it with `journalctl -u dsh-remote-exec.service -f`. Entries distinguish commands
received by the daemon, Bash processes that actually started, and their exit
status and duration. Workspace preparation commands are logged as well. Common
inline credential forms are redacted, and credential-shaped environment variable
names are rejected before a Shell RPC is sent. Do not pass secrets through remote
command text or environment variables; a scoped credential provider is not yet
available.

The Shell plugin can also retain cloud-side authorization decisions and command
outcomes as daily JSONL files. Set `auditDirectory` to enable the archive;
`auditRetentionDays` defaults to 30 and accepts 1 through 3650 days. The directory
uses mode `0700` and files use mode `0600` on POSIX hosts. Expired daily files are
removed when the plugin starts. A decision record must be written before the
daemon receives the execution request; an archive write failure therefore stops
that command. Decision and outcome records share an execution ID and include
the resolved policy mode, grant or approval reference, exit status, timeout
state, and cancellation state. Outcome write failures are reported to the Host
service log.

The default daemon mode is `bubblewrap`. It requires Linux/WSL support for user,
mount, PID, IPC, UTS, and network namespaces. Commands see `/usr` and `/etc` as
read-only, receive a private minimal `/dev`, cannot access the host home or SSH
directories, have a private writable `/tmp`, have no direct network interface,
and receive only an allowlisted environment. The ticket work root is the only
writable host mount. Set `--work-root` to a dedicated directory; `/`, `/home`,
and `/root` are rejected as work roots. The daemon probes
the configured backend before reporting readiness; if bubblewrap cannot enforce
the setup, shell requests fail before Bash starts. `--sandbox-mode off` is an
explicit unsafe compatibility mode: it is reported as unconfined and is never
selected for remote Shell execution.

The cloud Shell reports `workspace-write` while no device is online so DSH can
compose permission presets consistently. Each request still requires an
authenticated, protocol-ready daemon that reports Bubblewrap available; without
one, execution fails and never falls back to the cloud host.

Use `--read-only-path <absolute-path>` to expose an additional host directory
read-only, except the filesystem root and protected process, device, temporary,
home, and runtime directories. Use `--deny-read <absolute-path>` to hide a
sensitive file or directory, and `--deny-write <absolute-path>` to mount a
named path inside the configured work root read-only. Deny-write paths must exist,
must not be symlinks, and must
be disjoint from deny-read paths. Repeat flags to configure multiple paths.
Equivalent environment settings are `SANDBOX_READ_ONLY_PATHS`,
`SANDBOX_DENY_READ_PATHS`, and `SANDBOX_DENY_WRITE_PATHS` (comma separated).
`--sandbox-path` sets the sandbox PATH; its default contains only standard
system tool directories. Environment entries passed to Shell are discarded
unless explicitly named by `--env-allow` / `SANDBOX_ENV_ALLOWLIST`; credential-
shaped variable names are always rejected.

There is no direct network interface inside bubblewrap. To allow HTTPS egress,
configure matching host and cloud domain allowlists. A loopback-only proxy inside
the sandbox asks the daemon's local broker to open the target; the daemon enforces
its own domain list and the cloud checks its list plus the active Shell request's
network authorization. Only port 443 is accepted. Private or reserved target
addresses are refused by default; `--network-allow-private` is a separate local
operator setting for explicitly trusted internal domains. Requests without the
network capability cannot access the broker even if a command sets proxy
environment variables itself.

The cloud Hub configuration uses `network.allowedDomains`, with exact names or
`*.example.com` subdomain patterns. The daemon uses repeatable
`--network-allow-domain <domain>` flags or `SANDBOX_NETWORK_ALLOW_DOMAINS` (comma
separated). Both lists must allow a target. A Shell request must also pass the
execution policy for the `network` capability. Network-enabled `--prepare`
commands use the same approved request scope; a normal workspace command does
not implicitly grant network access to preparation. Pre-provision Ticket
checkouts when network access has not been requested. Real Git credentials still
require the separate ticket-scoped credential proxy and are not provided by this
HTTPS tunnel.

For a shell plugin dedicated to Superagent, set `requireWorkspaceContext: true`.
The plugin reads the repository from Superagent's existing GitHub Source binding
and gets the Ticket id from DSH's managed `DSH_SESSION_ID` (`worker-<ticket-id>`).
The model does not need to repeat the repository or Ticket id. Explicit
`DSH_SUPERAGENT_GITHUB_REPOSITORY` and `DSH_SUPERAGENT_TICKET` values still take
precedence. `workspaceRepository` is only a fallback for standalone deployments
without Superagent's `orchestrator` service. Leave it empty and
`requireWorkspaceContext` false for general-purpose remote Shell sessions.

For a Superagent Executor, each remote Ticket directory is keyed by its Ticket id.
The shell plugin forwards the configured repository and Ticket metadata. Before
each command, the daemon verifies that the pre-provisioned checkout's `origin`
matches that repository. A missing checkout, failed preparation, or repository
mismatch returns a failed Shell result with exit code `1`; it never runs the
user's command in an empty directory or the plugin's checkout. Ticket checkouts
remain in `--work-root` until an operator removes them.
GitHub HTTPS origins must not embed user information or tokens; such origins are
rejected because Git stores them in `.git/config`, where authorized commands could
read them. Use a credential proxy for authenticated Git operations.
Preparation details stay in the execution-host service log with common inline
credential forms redacted; the Shell result points the operator to that log.
`--prepare` can perform local setup, but network checkout is unavailable while
the default sandbox denies network access. Do not put a personal access token in
`--prepare` or its environment.

## Documentation

The specification lives in `openspec/`. Read in this order:

- [`docs/000-provenance.md`](docs/000-provenance.md) — where the design comes from
- [`docs/001-architecture.md`](docs/001-architecture.md) — seam choice, trust boundary, failure semantics
- [`docs/004-tiered-execution-migration.zh.md`](docs/004-tiered-execution-migration.zh.md) — device credentials and sandbox migration status
- [`docs/011-platform-daemon-adaptation-requirements.zh.md`](docs/011-platform-daemon-adaptation-requirements.zh.md) — Linux/WSL, Windows, macOS, Android and iOS daemon adaptation research and requirements
- [`docs/012-windows-daemon-adaptation-design.zh.md`](docs/012-windows-daemon-adaptation-design.zh.md) — Windows user-session daemon, MCP bridge, desktop health and security design
- [`docs/013-android-daemon-adaptation-design.zh.md`](docs/013-android-daemon-adaptation-design.zh.md) — Android App host, artifact delivery, lifecycle and local confirmation design
- [`docs/015-android-app-setup.zh.md`](docs/015-android-app-setup.zh.md) — Android App build, pairing, delivery and UnifiedPush setup
- [`docs/010-capability-protocol.zh.md`](docs/010-capability-protocol.zh.md) — versioned execution-environment capability summaries
- `openspec/specs/remote-execution/spec.md` — what remote execution must do
- `openspec/specs/credential-proxy/spec.md` — how credentials stay off the host
- `openspec/specs/execution-sandbox/spec.md` — what a command may read, write, reach
- `openspec/specs/execution-policy/spec.md` — who approves what, and what is audited
- `openspec/changes/remote-shell/` — the first change
- `openspec/changes/credential-proxy/` — the second change
- `openspec/changes/tiered-execution-authorization/` — scoped authorization, device UI, and sandbox work in progress

## Known limitations

- **Network egress is HTTPS-only and domain-scoped.** The cloud and daemon lists
  must both allow a target; the shell itself has no direct network interface.
  Private address access additionally requires `--network-allow-private`.
- **Credential mediation is not implemented.** The HTTPS tunnel does not inspect
  TLS or attach credentials. Authenticated Git operations and private repository
  preparation therefore fail closed; host Git credentials are not mounted into
  the sandbox.
- **The client settings page still needs browser verification.** The Host and
  Client typecheck and package bundles pass; the page's loading, conflict, and
  responsive behavior has not been exercised in a browser.
- **The audit archive is local to the Host.** It is not replicated or exported;
  operators must include `auditDirectory` in their Host backup and access policy.
- **Android delivery actions require local confirmation.** The Android App source
  is not yet qualified on a physical handset; mobile devices do not expose Shell.
- **Filesystem work is not remote.** `ctx.fs` still points at the agent loop's
  machine, so an Executor cannot see the files on the execution host.
- **One execution host.** `hub.peer()` takes the first connected, identified,
  bubblewrap-ready device.
- **No terminal.** `spawnTerminal` is unimplemented.

## Windows Agent desktop app

The Windows Agent desktop app is in [`desktop/`](desktop/README.md). It runs as
the current Windows user and controls this machine's typed Agent, reviewed MCP
providers, and optional loopback-only SSH tunnels. It does not manage Hub
authorization grants and does not replace the existing CLI Agent.

On a Windows development machine:

```powershell
cd desktop
pnpm install
pnpm start
```

To create a Windows NSIS installer:

```powershell
cd desktop
pnpm package:win
```

The installer is written to `desktop/dist/`. See the desktop guide for setup,
configuration storage, and current implementation limits.

The Hub plugin, Windows Agent desktop app, and Android app are separate
deployment units. Updating the Hub plugin does not update either client; build
and deploy each client through its own platform workflow.

## License

MIT
