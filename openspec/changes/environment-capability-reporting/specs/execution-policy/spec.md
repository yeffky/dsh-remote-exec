## MODIFIED Requirements

### Requirement: Scoped grants govern execution

The plugin SHALL preserve existing device-, repository- and capability-scoped Shell grants. Generic environment grants SHALL use a separate scope model with authenticated device ID, provider ID, capability ID, and exactly one of project ID or task ID (or an explicitly documented user-wide scope). A grant without a matching scope, version policy, approval mode, or lifetime SHALL not authorize execution. Hub SHALL make and audit the authorization decision before sending an invocation; daemon SHALL validate the versioned decision context, revision, expiry and local hard limits before execution.

#### Scenario: A generic task matches a task-scoped capability grant

- **WHEN** an environment invocation names a device, task, provider and capability matching an active task-scoped grant with mode `always`
- **THEN** the invocation may execute without per-step approval
- **AND** the grant does not authorize another task, provider or capability

#### Scenario: A project-scoped capability grant is used

- **WHEN** an invocation names a project and its device, provider and capability match an active project grant
- **THEN** the invocation follows that grant's approval mode
- **AND** it does not authorize an invocation explicitly scoped to a different project or task

#### Scenario: A matching always grant authorizes execution

- **WHEN** an active legacy grant matches the authenticated device, repository and requested Shell capabilities with mode `always`
- **THEN** the command may execute without per-command approval

#### Scenario: A legacy repository grant is used by a Shell command

- **WHEN** a Shell request matches an existing repository grant and its requested capabilities
- **THEN** the command keeps the existing grant behavior
- **AND** no generic task scope is inferred from the command directory

#### Scenario: No resource-scoped grant matches

- **WHEN** no active grant matches the generic task's device, resource, provider and capabilities
- **THEN** the invocation requires the configured approval path or is denied by policy
- **AND** the daemon is not contacted before the decision is recorded

#### Scenario: The policy changes while approval is pending

- **WHEN** a user approval returns after the authorization revision has changed
- **THEN** Hub rejects the stale approval result
- **AND** the invocation is not sent until a new decision is made under the current revision

#### Scenario: No grant matches

- **WHEN** no active legacy grant matches a Shell request
- **THEN** the command requires user approval

#### Scenario: Overlapping grants disagree

- **WHEN** multiple active legacy grants match with different modes
- **THEN** the strictest matching mode governs the command

### Requirement: Every execution is audited

The plugin SHALL audit typed environment invocations in addition to Shell commands, including task/step ID, provider, capability snapshot, operation, authorization revision, approval outcome, result reference and duration. Logs SHALL not record secrets, raw MCP arguments, or host absolute paths.

#### Scenario: An operator reviews a provider invocation

- **WHEN** a typed operation completes or is refused
- **THEN** the audit record identifies the device, provider, capability version, task, decision, result state and failure reason
- **AND** the record does not contain device tokens, MCP credentials or unredacted host paths

#### Scenario: An operator reads the audit log

- **WHEN** an operator reads the audit log after a Shell command
- **THEN** the entry carries the ticket, the command, the directory, the resolved policy, the approval outcome, the exit status and the duration

#### Scenario: Audit content avoids secrets

- **WHEN** a Shell command's text or output would contain a credential
- **THEN** the audit entry records a redacted form
