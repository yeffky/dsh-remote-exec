## MODIFIED Requirements

### Requirement: Shell work runs on the execution host

The plugin SHALL continue to execute shell commands through `ctx.shell` on a connected execution host, and SHALL expose capability summaries through the same authenticated Hub connection without moving control-plane execution to the host.

#### Scenario: A command runs on the execution host

- **WHEN** an agent runs a shell command and an execution host is connected
- **THEN** the command executes on that host
- **AND** its standard output, standard error, and exit status reach the agent loop
- **AND** the hostname reported by the command is the execution host's, not the agent loop's
- **AND** capability metadata is available through the Hub without exposing the host filesystem to the agent loop

#### Scenario: No host is connected

- **WHEN** an agent runs a shell command and no execution host is connected
- **THEN** the command fails with an error naming the missing host
- **AND** the agent loop does not fall back to running the command locally

### Requirement: Host disconnection is fail-closed

The plugin SHALL fail in-flight Shell work and capability invocations when the execution host disconnects. It SHALL not fall back to a different local or cloud executor without a new assignment and an explicit provider decision.

#### Scenario: A host drops mid-command

- **WHEN** the execution host disconnects while a command is running
- **THEN** the pending result settles with an error naming the disconnection
- **AND** no new command starts until a host reconnects

#### Scenario: A host reconnects

- **WHEN** an execution host reconnects after a disconnection
- **THEN** later commands run on that host
- **AND** failed commands from the earlier connection are not retried automatically

#### Scenario: A host drops during capability discovery

- **WHEN** the execution host disconnects while Hub is fetching a capability manifest
- **THEN** the manifest request settles with an environment-disconnected error
- **AND** the capability is not reported as ready
- **AND** no provider operation starts on a fallback host automatically

## ADDED Requirements

### Requirement: The daemon reports a versioned environment summary

协议 v5 daemon SHALL 在 `ready` 中发送限长 environment summary、snapshot ID、digest、health 和 expiry；能力声明变化时 SHALL 发送新 snapshot。Hub 默认只接受协议 v5；旧协议兼容只有在 Hub 明确配置 `shell-only` mode 时才启用。

#### Scenario: A legacy daemon connects with default policy

- **WHEN** a daemon does not support the capability-reporting protocol version
- **THEN** the Hub rejects the connection
- **AND** it is not selected for Shell or typed environment work

#### Scenario: An operator explicitly enables Shell-only compatibility

- **WHEN** the Hub compatibility mode is `shell-only` and a legacy daemon authenticates
- **THEN** the daemon may use only the existing Shell RPC contract
- **AND** the Hub does not expose it as a typed capability provider

### Requirement: Typed environment operations use the authenticated device connection

The Hub SHALL send a typed operation only to the authenticated provider that advertised the referenced capability snapshot. The request SHALL contain invocation ID, task ID, step ID, optional project ID, provider ID, capability ID/version, operation ID/version, snapshot ID, authorization context including revision, operation limits, expiry, an idempotency key and structured JSON/reference input.

#### Scenario: A registered operation is dispatched

- **WHEN** a Worker invokes a registered operation on an online provider with a current snapshot
- **THEN** the Hub sends the typed request over the authenticated daemon connection
- **AND** the provider returns progress and a structured result or artifact reference
- **AND** the request is auditable by task, step, capability and provider

#### Scenario: A provider receives an unknown or stale invocation

- **WHEN** provider, snapshot, capability version, operation version, authorization revision or expiry no longer matches
- **THEN** Hub or daemon rejects the request before starting the operation
- **AND** no automatic fallback or idempotency-unsafe retry occurs
